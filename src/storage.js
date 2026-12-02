import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { field, inspect, readBundleLabel, saveBundle } from './bundle.js';
import { run } from './process.js';

const fileId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const deviceId = /^[0-9a-f]{64}$/;
const sshTarget = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const hash = (text) => createHash('sha256').update(text).digest('hex');

export const getDataDirectory = () => path.resolve(process.env.HANDOFF_DATA_DIR || path.join(os.homedir(), '.handoff'));

export async function machineName() {
  if (process.platform === 'darwin') {
    const name = await run('/usr/sbin/scutil', ['--get', 'ComputerName']).catch(() => null);
    if (name?.toString().trim()) return name.toString().trim();
  }
  return os.hostname();
}

export function checkTarget(target) {
  field(target, 'SSH host or alias', 255, true);
  if (!sshTarget.test(target)) throw new Error('Enter an SSH alias, hostname, or user@hostname.');
  return target;
}

export function inboxFile(directory, id) {
  if (typeof id !== 'string' || !fileId.test(id)) throw new Error('Invalid handoff ID.');
  return path.join(directory, 'inbox', id + '.handoff');
}

export async function addToInbox(directory, bytes) {
  const manifest = await inspect(bytes);
  const id = randomUUID();
  await mkdir(path.join(directory, 'inbox'), { recursive: true, mode: 0o700 });
  await saveBundle(inboxFile(directory, id), bytes);
  return { id, manifest };
}

export async function listInbox(directory) {
  const inbox = path.join(directory, 'inbox');
  const files = await readDirectory(inbox);
  const reports = await Promise.all(files
    .filter((name) => name.endsWith('.handoff') && fileId.test(name.slice(0, -8)))
    .map(async (name) => {
      const id = name.slice(0, -8);
      try {
        return { id, ...await readBundleLabel(inboxFile(directory, id)) };
      } catch {
        return { id, invalid: true };
      }
    }));
  return reports.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

function readDirectory(directory) {
  return readdir(directory).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function writeRecord(directory, name, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, name + '.json');
  const temporary = file + '.' + randomUUID() + '.partial';
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function addDevice(directory, { name, target }) {
  name = field(name, 'device name', 80, true).trim();
  target = checkTarget(target.trim());
  const id = hash(target);
  const device = { id, name, target };
  await writeRecord(path.join(directory, 'devices'), id, device);
  return device;
}

export async function readDevice(directory, id) {
  if (typeof id !== 'string' || !deviceId.test(id)) throw new Error('Choose a saved device.');
  const record = JSON.parse(await readFile(path.join(directory, 'devices', id + '.json'), 'utf8'));
  if (record.id !== id || hash(checkTarget(record.target)) !== id) throw new Error('Invalid device record.');
  return { id, name: field(record.name, 'device name', 80, true), target: record.target };
}

export async function listDevices(directory) {
  const entries = await readDirectory(path.join(directory, 'devices'));
  const devices = await Promise.all(entries
    .filter((name) => name.endsWith('.json') && deviceId.test(name.slice(0, -5)))
    .map((name) => readDevice(directory, name.slice(0, -5))));
  return devices.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveTestCommand(directory, root, command) {
  field(command, 'test command', 1200, true);
  await writeRecord(path.join(directory, 'commands'), hash(root), { command });
}

export async function getTestCommand(directory, root) {
  try {
    const record = JSON.parse(await readFile(path.join(directory, 'commands', hash(root) + '.json'), 'utf8'));
    return field(record.command, 'test command', 1200);
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export async function deliver(bytes, target) {
  checkTarget(target);
  const id = randomUUID();
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'git-handoff-send-'));
  const filename = id + '.handoff';
  const remotePartial = '.handoff/inbox/' + id + '.partial';
  const remoteFile = '.handoff/inbox/' + filename;
  try {
    await writeFile(path.join(scratch, filename), bytes, { flag: 'wx', mode: 0o600 });
    await run('sftp', ['-q', '-b', '-', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
      '-oConnectTimeout=8', target], {
      cwd: scratch,
      input: Buffer.from('-mkdir .handoff\n-mkdir .handoff/inbox\n' +
        'chmod 700 .handoff/inbox\nput ' + filename + ' ' + remotePartial +
        '\nchmod 600 ' + remotePartial + '\nrename ' + remotePartial + ' ' + remoteFile + '\n'),
    });
    return id;
  } catch (error) {
    throw new Error('Could not send to ' + target + '. Check SSH access or download the file.\n' +
      error.message, { cause: error });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
