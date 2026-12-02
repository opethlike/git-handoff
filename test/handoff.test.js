import assert from 'node:assert/strict';
import { lstat, readFile, mkdir, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { inspect, loadBundle, pack, restore, saveBundle } from '../src/bundle.js';
import { git, readProject } from '../src/git.js';
import { run } from '../src/process.js';
import { checkTarget } from '../src/storage.js';
import { repo, workspace } from './fixture.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('recreates unpushed history, partial staging, binary edits, modes and selected files', async (t) => {
  const root = await workspace(t);
  const source = await repo(root);
  const initial = await readProject(source.directory);
  const bytes = await pack({
    directory: source.directory, expected: initial, include: ['notes/next step.md'],
    testCommand: 'node --test', note: 'Verify reload.', sender: 'Test laptop',
  });
  assert.deepEqual(await readProject(source.directory), initial);
  const manifest = await inspect(bytes);
  assert.equal(manifest.branch, 'feature/draft-title');
  assert.deepEqual(manifest.changes.find((file) => file.path === 'index.txt'),
    { path: 'index.txt', staged: 'M', unstaged: 'M' });
  assert.deepEqual(manifest.newFiles.map((file) => file.path), ['notes/next step.md']);

  const destination = path.join(root, 'resumed work');
  assert.equal((await restore(bytes, destination)).testCommand, 'node --test');
  assert.deepEqual(await git(destination, ['log', '--format=%H']), await source.git('log', '--format=%H'));
  for (const args of [['diff', '--binary'], ['diff', '--cached', '--binary']]) {
    assert.deepEqual(await git(destination, args), await source.git(...args));
  }
  assert.deepEqual(await readFile(path.join(destination, 'icon.bin')), Buffer.from([0, 0, 17, 14, 0, 8]));
  assert.equal(await readFile(path.join(destination, 'notes/next step.md'), 'utf8'), '# Verify reload\n');
  assert.ok((await lstat(path.join(destination, 'script.sh'))).mode & 0o100);
  for (const omitted of ['omitted.txt', 'private.env', 'delete.txt']) {
    await assert.rejects(lstat(path.join(destination, omitted)), { code: 'ENOENT' });
  }
});

test('rejects corrupt files, stale reviews, unsafe selections and existing destinations', async (t) => {
  const root = await workspace(t);
  const { directory } = await repo(root);
  const snapshot = await readProject(directory);
  await writeFile(path.join(directory, 'delete.txt'), 'changed while reviewing\n');
  await assert.rejects(pack({ directory, expected: snapshot }), /project changed/i);
  await assert.rejects(pack({ directory, include: ['../private.env'] }), /untracked/);
  await symlink(path.join(directory, 'private.env'), path.join(directory, 'secret-link'));
  await assert.rejects(pack({ directory, include: ['secret-link'] }), { code: 'ELOOP' });
  const bytes = await pack({ directory });
  const corrupted = Buffer.from(bytes);
  corrupted[corrupted.length - 33] ^= 1;
  await assert.rejects(inspect(corrupted), /damaged/);
  const existing = path.join(root, 'existing');
  await mkdir(existing);
  await writeFile(path.join(existing, 'keep.txt'), 'keep this');
  await assert.rejects(restore(bytes, existing), /already exists/);
  assert.equal(await readFile(path.join(existing, 'keep.txt'), 'utf8'), 'keep this');
});

test('preserves detached HEAD and protects a concurrent restore and export', async (t) => {
  const root = await workspace(t);
  const source = await repo(root);
  await source.git('switch', '--detach');
  const bytes = await pack({ directory: source.directory });
  const destination = path.join(root, 'one-checkout');
  const results = await Promise.allSettled([restore(bytes, destination), restore(bytes, destination)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await readProject(destination)).branch, null);
  const file = path.join(root, 'draft.handoff');
  await saveBundle(file, bytes);
  await assert.rejects(saveBundle(file, Buffer.from('different bytes')), { code: 'EEXIST' });
  assert.deepEqual(await loadBundle(file), bytes);
});

test('rejects shallow history before creating a bundle with missing parents', async (t) => {
  const root = await workspace(t);
  const { directory } = await repo(root);
  const shallow = path.join(root, 'shallow');
  await run('git', ['clone', '--depth', '1', pathToFileURL(directory).href, shallow]);
  await assert.rejects(pack({ directory: shallow }), /shallow clone/);
});

test('CLI records a test, exports a file and restores it using the normal entry points', async (t) => {
  const root = await workspace(t);
  const { directory } = await repo(root);
  const env = { ...process.env, HANDOFF_DATA_DIR: path.join(root, 'handoff-data') };
  const command = (...args) => run(process.execPath, [cli, ...args], { cwd: directory, env });
  await command('test', '--', process.execPath, '-e', 'process.stdout.write("fixture ok")');
  const file = path.join(root, 'draft.handoff');
  await command('pack', file, '--include', 'notes/next step.md');
  const manifest = JSON.parse(await command('inspect', file, '--json'));
  assert.match(manifest.testCommand, /fixture ok/);
  const destination = path.join(root, 'received');
  assert.match((await command('restore', file, destination)).toString(), /Restored/);
  assert.equal((await readProject(destination)).base, manifest.base);
  assert.throws(() => checkTarget('-oProxyCommand=whatever'), /SSH alias/);
});
