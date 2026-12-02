import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { MAX_BYTES, run } from './process.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
Object.assign(gitEnv, { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
const isolatedEnv = { ...gitEnv, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };

export function git(cwd, args, { isolated = false, input } = {}) {
  const settings = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + devNull];
  if (isolated) {
    settings.push('-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always');
  }
  return run('git', ['--no-pager', '--literal-pathspecs', ...settings, ...args], {
    cwd,
    input,
    env: isolated ? isolatedEnv : gitEnv,
  });
}

export function decode(buffer) {
  try {
    return decoder.decode(buffer);
  } catch {
    throw new Error('Handoff requires UTF-8 file names and metadata.');
  }
}

export async function gitText(cwd, args, options) {
  return decode(await git(cwd, args, options)).replace(/\n$/, '');
}

export function safePath(value) {
  if (typeof value !== 'string' || !value || /[\0\\]/u.test(value)) {
    throw new Error('Invalid handoff file path.');
  }
  const parts = value.split('/');
  for (const part of parts) {
    const normalized = part.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase();
    if (!part || part === '.' || part === '..' || normalized === '.git') {
      throw new Error('Invalid handoff file path.');
    }
  }
  return parts;
}

export const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function readProject(directory, options) {
  const root = await realpath(await gitText(directory, ['rev-parse', '--show-toplevel'], options));
  const [base, head, status] = await Promise.all([
    gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}'], options),
    gitText(root, ['rev-parse', '--symbolic-full-name', 'HEAD'], options),
    gitText(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all',
      '--no-renames', '--ignore-submodules=none'], options),
  ]);
  const changes = [];
  const untracked = [];
  for (const entry of status.split('\0').filter(Boolean)) {
    if (entry.startsWith('? ')) {
      const file = entry.slice(2);
      safePath(file);
      untracked.push(file);
      continue;
    }
    if (entry.startsWith('u ')) {
      throw new Error('Resolve Git conflicts before preparing a handoff.');
    }
    const match = /^1 (\S{2}) (\S+) (?:\S+ ){5}([\s\S]+)$/.exec(entry);
    if (!match) throw new Error('Git returned an unsupported change record.');
    const [, flags, submodule, file] = match;
    if (submodule !== 'N...') throw new Error('Commit or set aside submodule changes first.');
    safePath(file);
    changes.push({
      path: file,
      staged: flags[0] === '.' ? null : flags[0],
      unstaged: flags[1] === '.' ? null : flags[1],
    });
  }
  return {
    root,
    project: path.basename(root),
    base,
    branch: head.startsWith('refs/heads/') ? head.slice(11) : null,
    changes,
    untracked,
  };
}

export function readPatches(root, base) {
  const flags = ['--binary', '--full-index', '--no-color', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
    '--ita-invisible-in-index'];
  return Promise.all([
    git(root, ['diff', ...flags, '--cached', base, '--']),
    git(root, ['diff', ...flags, '--']),
  ]);
}

export async function readUntracked(root, file, limit = MAX_BYTES) {
  const parts = safePath(file);
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    if (!(await lstat(directory)).isDirectory()) {
      throw new Error(`Parent of "${file}" must be a directory.`);
    }
  }
  const absolute = path.join(directory, parts.at(-1));
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(`"${file}" must be a regular file.`);
    if (before.size > limit) throw new Error('This handoff exceeds the 128 MiB limit.');
    const data = await handle.readFile();
    const after = await handle.stat();
    if (data.length !== before.size || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`"${file}" changed while it was being read. Prepare the handoff again.`);
    }
    return { data, executable: !!(before.mode & 0o100) };
  } finally {
    await handle.close();
  }
}

export async function patchPaths(cwd, patch) {
  if (!patch.length) return [];
  const output = decode(await git(cwd, ['apply', '--numstat', '-z', '-'], {
    isolated: true,
    input: patch,
  }));
  return output.split('\0').filter(Boolean).map((record) => {
    const match = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('The handoff contains an unsupported patch.');
    safePath(match[1]);
    return match[1];
  });
}
