import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/process.js';

export async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'handoff-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function repo(root) {
  const directory = path.join(root, 'field-notes');
  await mkdir(directory);
  const git = (...args) => run('git', ['-c', 'user.name=Handoff Test',
    '-c', 'user.email=handoff@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + os.devNull, ...args], { cwd: directory });
  const write = (name, value) => writeFile(path.join(directory, name), value);
  await git('init', '--quiet', '-b', 'feature/draft-title', '--template=');
  await write('.gitignore', 'private.env\n');
  await write('index.txt', 'title: Draft\nstatus: open\n');
  await write('delete.txt', 'old draft\n');
  await write('icon.bin', Buffer.from([0, 255, 17, 14, 0, 8]));
  await write('script.sh', '#!/bin/sh\nexit 0\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Initial draft');
  await write('local-commit.txt', 'A commit that was never pushed.\n');
  await git('add', 'local-commit.txt');
  await git('commit', '--quiet', '-m', 'Local commit');
  await write('index.txt', 'title: Retain this title\nstatus: open\n');
  await write('icon.bin', Buffer.from([0, 254, 17, 14, 0, 8]));
  await git('add', 'index.txt', 'icon.bin');
  await write('index.txt', 'title: Retain this title\nstatus: review\n');
  await write('icon.bin', Buffer.from([0, 0, 17, 14, 0, 8]));
  await rm(path.join(directory, 'delete.txt'));
  await chmod(path.join(directory, 'script.sh'), 0o755);
  await write('intent.txt', 'This file is marked intent-to-add.\n');
  await git('add', '-N', '--', 'intent.txt');
  await mkdir(path.join(directory, 'notes'));
  await write('notes/next step.md', '# Verify reload\n');
  await write('omitted.txt', 'unselected\n');
  await write('private.env', 'EXAMPLE=fixture\n');
  return { directory, git };
}
