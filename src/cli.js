#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspect, loadBundle, pack, restore, saveBundle } from './bundle.js';
import { readProject } from './git.js';
import { launch } from './server.js';
import { deliver, getDataDirectory, getTestCommand, listInbox, machineName, saveTestCommand } from './storage.js';

const help = `Handoff · Pick up unfinished Git work

  handoff
  handoff ui [folder] [--no-open] [--port PORT]
  handoff pack FILE [--repo FOLDER] [--include PATH]… [--note TEXT] [--test-command TEXT]
  handoff inspect FILE [--json]
  handoff restore FILE NEW_FOLDER
  handoff send FILE SSH_HOST
  handoff inbox
  handoff test -- COMMAND [ARGUMENTS…]

Paths passed to --include are relative to the Git root. Use handoff test to
remember a command for the next handoff. The receiving machine can copy it.
`;

function count(positionals, minimum, maximum = minimum) {
  if (positionals.length < minimum || positionals.length > maximum) {
    throw new Error('Unexpected arguments. See handoff --help.');
  }
}

function shellQuote(arg) {
  return /^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

const terminal = (value) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '');

async function runTest(args) {
  if (args[0] !== '--' || !args[1]) throw new Error('Use handoff test -- COMMAND [ARGUMENTS…].');
  const command = args.slice(1);
  const project = await readProject(process.cwd());
  await saveTestCommand(getDataDirectory(), project.root, command.map(shellQuote).join(' '));
  const [program, ...arguments_] = command;
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(program, arguments_, { cwd: project.root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}

function showManifest(manifest) {
  console.log(terminal(manifest.project + ' · ' + (manifest.branch || 'Detached HEAD') + ' · ' + manifest.base.slice(0, 12)));
  console.log(terminal('From ' + manifest.sender + ' · ' + manifest.createdAt + ' · ' + manifest.bytes + ' bytes'));
  for (const { path, staged, unstaged } of manifest.changes) {
    console.log('  ' + (staged || ' ') + (unstaged || ' ') + '  ' + JSON.stringify(path));
  }
  for (const { path } of manifest.newFiles) console.log('  ??  ' + JSON.stringify(path));
  if (manifest.note) console.log('\n' + terminal(manifest.note));
  if (manifest.testCommand) console.log('\nTest command\n  ' + terminal(manifest.testCommand));
}

async function openUI(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { 'no-open': { type: 'boolean' }, port: { type: 'string' } },
  });
  count(positionals, 0, 1);
  const port = Number(values.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Choose a port between 0 and 65535.');
  const { server, url } = await launch({
    directory: path.resolve(positionals[0] || process.cwd()), dataDirectory: getDataDirectory(), port,
  });
  console.log('Handoff is open at ' + url);
  if (!values['no-open']) {
    const browser = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
      stdio: 'ignore',
    });
    browser.on('error', () => {});
    browser.unref();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}

async function main(args) {
  const [command, ...rest] = args;
  if (command === 'test') return runTest(rest);
  if (command === '--help' || command === '-h' || rest.includes('--help')) return console.log(help);
  if (command === '--version') {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return console.log(pkg.version);
  }
  if (!command || command === 'ui' || command.startsWith('-')) {
    return openUI(command === 'ui' ? rest : args);
  }
  if (command === 'pack') {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true, options: {
        repo: { type: 'string' }, include: { type: 'string', multiple: true },
        note: { type: 'string' }, 'test-command': { type: 'string' },
      },
    });
    count(positionals, 1);
    const project = await readProject(path.resolve(values.repo || process.cwd()));
    const bytes = await pack({
      directory: project.root, expected: project, include: values.include, note: values.note,
      testCommand: values['test-command'] ?? await getTestCommand(getDataDirectory(), project.root),
      sender: await machineName(),
    });
    const output = path.resolve(positionals[0]);
    await saveBundle(output, bytes);
    console.log(output);
    return;
  }
  if (command === 'inspect') {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true, options: { json: { type: 'boolean' } },
    });
    count(positionals, 1);
    const manifest = await inspect(await loadBundle(positionals[0]));
    if (values.json) console.log(JSON.stringify(manifest, null, 2));
    else showManifest(manifest);
    return;
  }
  if (command === 'restore') {
    count(rest, 2);
    const result = await restore(await loadBundle(rest[0]), rest[1]);
    console.log('Restored ' + result.destination);
    if (result.testCommand) console.log('Test command\n  ' + terminal(result.testCommand));
    return;
  }
  if (command === 'send') {
    count(rest, 2);
    const bytes = await loadBundle(rest[0]);
    await inspect(bytes);
    const id = await deliver(bytes, rest[1]);
    console.log('Sent ' + id + ' to ' + rest[1]);
    return;
  }
  if (command === 'inbox') {
    count(rest, 0);
    const items = await listInbox(getDataDirectory());
    if (!items.length) console.log('Inbox is empty.');
    for (const item of items) {
      console.log(terminal(item.id + '  ' + (item.invalid ? 'Unreadable file' :
        item.project + ' · ' + (item.branch || 'Detached HEAD') + ' · ' + item.sender)));
    }
    return;
  }
  throw new Error('Unknown command. See handoff --help.');
}

main(process.argv.slice(2)).catch((error) => {
  console.error('handoff: ' + error.message);
  process.exitCode = 1;
});
