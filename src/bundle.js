import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename,
  rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commitPattern, decode, git, gitText, patchPaths, readPatches,
  readProject, readUntracked, safePath } from './git.js';
import { MAX_BYTES } from './process.js';

const magic = Buffer.from('GIT-HANDOFF-1\n');
const prefixLength = magic.length + 4;
const checksumLength = 32;
const manifestLimit = 1024 * 1024;
const statuses = new Set([null, 'A', 'D', 'M', 'T']);
const digest = (data) => createHash('sha256').update(data).digest();

export function field(value, name, limit, required = false) {
  if (typeof value !== 'string' || value.includes('\0') ||
    value.length > limit || (required && !value.trim())) {
    throw new Error('Invalid ' + name + '.');
  }
  return value;
}

function size(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_BYTES) {
    throw new Error('Invalid handoff section size.');
  }
  return value;
}

function validate(manifest) {
  field(manifest.project, 'project name', 255, true);
  field(manifest.sender, 'sender name', 255, true);
  field(manifest.note, 'note', 4000);
  field(manifest.testCommand, 'test command', 1200);
  if (manifest.branch !== null) field(manifest.branch, 'branch', 1024, true);
  if (!commitPattern.test(manifest.base) || typeof manifest.base !== 'string' ||
    typeof manifest.createdAt !== 'string' || Number.isNaN(Date.parse(manifest.createdAt))) {
    throw new Error('Invalid handoff revision or date.');
  }
  for (const key of ['history', 'staged', 'unstaged']) size(manifest.lengths[key]);
  if (!manifest.lengths.history) throw new Error('The handoff is missing Git history.');
  for (const [key, rows] of [['changes', manifest.changes], ['newFiles', manifest.newFiles]]) {
    if (!Array.isArray(rows)) throw new Error('Invalid handoff file list.');
    const paths = new Set();
    for (const row of rows) {
      safePath(row.path);
      if (paths.has(row.path)) throw new Error('The handoff lists a path more than once.');
      paths.add(row.path);
      if (key === 'changes') {
        if (!statuses.has(row.staged) || !statuses.has(row.unstaged) || (!row.staged && !row.unstaged)) {
          throw new Error('Invalid Git change status.');
        }
      } else {
        size(row.size);
        if (typeof row.executable !== 'boolean') throw new Error('Invalid file mode.');
      }
    }
  }
}

function serialize(manifest, parts) {
  validate(manifest);
  const json = Buffer.from(JSON.stringify(manifest));
  const prefix = Buffer.alloc(prefixLength);
  magic.copy(prefix);
  prefix.writeUInt32BE(json.length, magic.length);
  const total = prefix.length + json.length + parts.reduce((sum, part) => sum + part.length, 0) + checksumLength;
  if (json.length > manifestLimit || total > MAX_BYTES) {
    throw new Error('This handoff exceeds the 128 MiB limit or has too many changed files.');
  }
  const contents = Buffer.concat([prefix, json, ...parts], total - checksumLength);
  return Buffer.concat([contents, digest(contents)], total);
}

export function parseBundle(bytes) {
  if (bytes.length > MAX_BYTES || bytes.length < prefixLength + checksumLength ||
    !bytes.subarray(0, magic.length).equals(magic)) {
    throw new Error('Choose a valid Handoff file under 128 MiB.');
  }
  const dataEnd = bytes.length - checksumLength;
  if (!digest(bytes.subarray(0, dataEnd)).equals(bytes.subarray(dataEnd))) {
    throw new Error('The Handoff file is incomplete or damaged.');
  }
  const manifestLength = bytes.readUInt32BE(magic.length);
  let offset = prefixLength + manifestLength;
  if (manifestLength > manifestLimit || offset > dataEnd) throw new Error('Invalid handoff metadata.');
  let manifest;
  try {
    manifest = JSON.parse(decode(bytes.subarray(prefixLength, offset)));
    validate(manifest);
  } catch (error) {
    throw new Error('Invalid handoff metadata.', { cause: error });
  }
  const take = (length) => {
    const start = offset;
    offset += length;
    if (offset > dataEnd) throw new Error('The Handoff file is incomplete.');
    return bytes.subarray(start, offset);
  };
  const history = take(manifest.lengths.history);
  const staged = take(manifest.lengths.staged);
  const unstaged = take(manifest.lengths.unstaged);
  const newFiles = manifest.newFiles.map((file) => ({ ...file, data: take(file.size) }));
  if (offset !== dataEnd) throw new Error('The Handoff file contains unexpected data.');
  return { manifest, history, staged, unstaged, newFiles };
}

export async function readBundleLabel(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Invalid handoff file.');
    const prefix = Buffer.alloc(prefixLength);
    const { bytesRead } = await handle.read(prefix, 0, prefixLength, 0);
    if (bytesRead !== prefixLength || !prefix.subarray(0, magic.length).equals(magic)) {
      throw new Error('Invalid handoff header.');
    }
    const length = prefix.readUInt32BE(magic.length);
    if (length > manifestLimit || length + prefixLength + checksumLength > info.size) {
      throw new Error('Invalid handoff metadata.');
    }
    const json = Buffer.alloc(length);
    const result = await handle.read(json, 0, length, prefixLength);
    if (result.bytesRead !== length) throw new Error('Incomplete handoff metadata.');
    const manifest = JSON.parse(decode(json));
    validate(manifest);
    return { project: manifest.project, branch: manifest.branch, sender: manifest.sender,
      createdAt: manifest.createdAt };
  } finally {
    await handle.close();
  }
}

const sorted = (values) => JSON.stringify([...values].sort());
const isIntent = ({ staged, unstaged }) => staged === null && unstaged === 'A';

async function verifyPatchLists(root, { manifest, staged, unstaged }) {
  const [stagedPaths, unstagedPaths] = await Promise.all([
    patchPaths(root, staged),
    patchPaths(root, unstaged),
  ]);
  if (sorted(stagedPaths) !== sorted(manifest.changes.filter((file) => file.staged).map((file) => file.path)) ||
    sorted(unstagedPaths) !== sorted(manifest.changes.filter((file) => file.unstaged).map((file) => file.path))) {
    throw new Error('The Git patches do not match the listed files.');
  }
}

export async function inspect(bytes, cwd = os.tmpdir()) {
  const bundle = parseBundle(bytes);
  await verifyPatchLists(cwd, bundle);
  return { ...bundle.manifest, bytes: bytes.length };
}

export async function pack({ directory, expected, include = [], note = '', testCommand = '', sender = os.hostname() }) {
  const project = await readProject(directory);
  if (expected && (project.root !== expected.root || project.base !== expected.base ||
    project.branch !== expected.branch || JSON.stringify(project.changes) !== JSON.stringify(expected.changes))) {
    throw new Error('The project changed. Review the current files and prepare the handoff again.');
  }
  if (!Array.isArray(include) || new Set(include).size !== include.length ||
    include.some((file) => !project.untracked.includes(file))) {
    throw new Error('Every selected new file must be untracked in this project.');
  }
  if (await gitText(project.root, ['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new Error('This is a shallow clone. Use a checkout with complete Git history to prepare a handoff.');
  }
  const [staged, unstaged] = await readPatches(project.root, project.base);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'git-handoff-'));
  try {
    const historyPath = path.join(scratch, 'history.bundle');
    await git(project.root, ['bundle', 'create', historyPath, 'HEAD']);
    const historySize = (await stat(historyPath)).size;
    let remaining = MAX_BYTES - historySize - staged.length - unstaged.length;
    if (remaining <= 0) throw new Error('This handoff exceeds the 128 MiB limit.');
    const files = [];
    for (const file of include) {
      const snapshot = await readUntracked(project.root, file, remaining);
      remaining -= snapshot.data.length;
      files.push({ path: file, ...snapshot });
    }
    const [actualHead, after, [stagedAfter, unstagedAfter]] = await Promise.all([
      gitText(scratch, ['bundle', 'list-heads', historyPath], { isolated: true }),
      readProject(project.root),
      readPatches(project.root, project.base),
    ]);
    if (actualHead !== project.base + ' HEAD' || JSON.stringify(project) !== JSON.stringify(after) ||
      !staged.equals(stagedAfter) || !unstaged.equals(unstagedAfter)) {
      throw new Error('Files changed while preparing the handoff. Try again when edits have stopped.');
    }
    const manifest = {
      project: project.project,
      branch: project.branch,
      base: project.base,
      sender,
      note,
      testCommand,
      createdAt: new Date().toISOString(),
      changes: project.changes,
      newFiles: files.map(({ path, data, executable }) => ({ path, executable, size: data.length })),
      lengths: { history: historySize, staged: staged.length, unstaged: unstaged.length },
    };
    await verifyPatchLists(scratch, { manifest, staged, unstaged });
    const history = await readFile(historyPath);
    return serialize(manifest, [history, staged, unstaged, ...files.map(({ data }) => data)]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function loadBundle(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Choose a regular Handoff file under 128 MiB.');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function saveBundle(file, data) {
  const temporary = path.join(path.dirname(file), '.handoff-' + randomUUID() + '.partial');
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    await link(temporary, file);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function writeNewFile(directory, file) {
  const parts = safePath(file.path);
  let parent = directory;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    try {
      await mkdir(parent);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!(await lstat(parent)).isDirectory()) throw new Error('A file parent is not a directory: ' + file.path);
  }
  const target = path.join(parent, parts.at(-1));
  await writeFile(target, file.data, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
  if (file.executable) await chmod(target, 0o755);
}

async function publishCheckout(checkout, destination) {
  // Reserve the name only after the complete checkout passes verification.
  await mkdir(destination, { mode: 0o700 });
  const reservation = await lstat(destination);
  try {
    await rename(checkout, destination);
  } catch (error) {
    const current = await lstat(destination).catch(() => null);
    if (current?.dev === reservation.dev && current.ino === reservation.ino) {
      await rmdir(destination).catch(() => {});
    }
    throw error;
  }
}

export async function restore(bytes, requestedPath) {
  field(requestedPath, 'destination', 4096, true);
  const inputPath = path.resolve(requestedPath);
  const parent = await realpath(path.dirname(inputPath));
  const destination = path.join(parent, path.basename(inputPath));
  try {
    await lstat(destination);
    throw new Error('The destination already exists. Choose a new folder name.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const bundle = parseBundle(bytes);
  const { manifest } = bundle;
  await verifyPatchLists(parent, bundle);
  const scratch = await mkdtemp(path.join(parent, '.handoff-restore-'));
  const isolated = { isolated: true };
  try {
    const historyPath = path.join(scratch, 'history.bundle');
    const checkout = path.join(scratch, 'project');
    await writeFile(historyPath, bundle.history, { flag: 'wx', mode: 0o600 });
    const head = await gitText(scratch, ['bundle', 'list-heads', historyPath], isolated);
    if (head !== manifest.base + ' HEAD') throw new Error('The Git history does not match the reviewed commit.');
    await git(scratch, ['clone', '--quiet', '--no-checkout', '--no-recurse-submodules',
      '--template=', '--', historyPath, checkout], isolated);
    await git(checkout, ['fsck', '--connectivity-only', '--no-dangling', '--no-reflogs'], isolated);
    // The temporary bundle is a transport, so drop its generated remote before publishing.
    await git(checkout, ['remote', 'remove', 'origin'], isolated);
    await git(checkout, ['switch', '--quiet', '--detach', manifest.base], isolated);
    if (manifest.branch !== null) {
      await git(checkout, ['check-ref-format', 'refs/heads/' + manifest.branch], isolated);
      if (manifest.branch.startsWith('-')) throw new Error('Invalid branch name.');
      await git(checkout, ['switch', '--quiet', '-C', manifest.branch, manifest.base], isolated);
    }
    if (bundle.staged.length) {
      await git(checkout, ['apply', '--binary', '--whitespace=nowarn', '--index', '-'],
        { ...isolated, input: bundle.staged });
    }
    if (bundle.unstaged.length) {
      await git(checkout, ['apply', '--binary', '--whitespace=nowarn', '-'],
        { ...isolated, input: bundle.unstaged });
    }
    for (const change of manifest.changes.filter(isIntent)) {
      await git(checkout, ['add', '--intent-to-add', '--', change.path], isolated);
    }
    for (const file of bundle.newFiles) await writeNewFile(checkout, file);
    const result = await readProject(checkout, isolated);
    const statusesIn = (files) => sorted(files.map(({ path, staged, unstaged }) => JSON.stringify([path, staged, unstaged])));
    if (result.base !== manifest.base || result.branch !== manifest.branch ||
      statusesIn(result.changes) !== statusesIn(manifest.changes) ||
      sorted(result.untracked) !== sorted(manifest.newFiles.map((file) => file.path))) {
      throw new Error('The restored Git status does not match the handoff.');
    }
    await chmod(checkout, 0o700);
    await publishCheckout(checkout, destination);
    return { destination, project: manifest.project, branch: manifest.branch, testCommand: manifest.testCommand };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
