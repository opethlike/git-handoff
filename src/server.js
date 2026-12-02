import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inspect, loadBundle, pack, restore } from './bundle.js';
import { readProject } from './git.js';
import { MAX_BYTES, run } from './process.js';
import { addDevice, addToInbox, deliver, getTestCommand, inboxFile, listDevices,
  listInbox, machineName, readDevice } from './storage.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function send(response, status, value, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
  });
  response.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

async function body(request, limit) {
  if (Number(request.headers['content-length']) > limit) throw new Error('This upload exceeds the size limit.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('This upload exceeds the size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function json(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Expected a JSON request.');
  return JSON.parse((await body(request, 2 * 1024 * 1024)).toString('utf8'));
}

function suggestedPath(manifest) {
  const label = manifest.project.replace(/[^\p{L}\p{N}._ -]+/gu, '-').slice(0, 100).trim();
  return path.join(os.homedir(), (label || 'project') + '-handoff');
}

export async function launch({ directory, dataDirectory, port = 0 }) {
  const machine = await machineName();
  const token = randomUUID();
  let draft;
  let lastRestored;
  let preparing = false;
  let origin;

  function prepared(id) {
    if (!draft || id !== draft.id) throw new Error('Prepare a new handoff to continue.');
    return draft;
  }

  async function handle(request, response) {
    if (request.headers.host !== new URL(origin).host || request.headers['sec-fetch-site'] === 'cross-site') {
      return send(response, 403, { error: 'This app is available from its local address.' });
    }
    const pathname = new URL(request.url, origin).pathname;
    const route = request.method + ' ' + pathname;
    if ((pathname.startsWith('/api/') && request.headers['x-handoff-token'] !== token) ||
      (request.method === 'POST' && request.headers.origin !== origin)) {
      return send(response, 403, { error: 'Open the Handoff link from your terminal.' });
    }

    if (request.method === 'GET' && assets.has(pathname)) {
      const [filename, type] = assets.get(pathname);
      const data = await readFile(new URL('ui/' + filename, import.meta.url));
      return send(response, 200, data, type);
    }
    if (route === 'GET /api/state') {
      return send(response, 200, { machine, directory, devices: await listDevices(dataDirectory) });
    }
    if (route === 'POST /api/project') {
      const { directory } = await json(request);
      if (typeof directory !== 'string' || !directory.trim()) throw new Error('Enter a Git project folder.');
      const project = await readProject(path.resolve(directory));
      const testCommand = await getTestCommand(dataDirectory, project.root);
      return send(response, 200, { ...project, testCommand });
    }
    if (route === 'POST /api/draft') {
      const { expected, include, note, testCommand } = await json(request);
      if (typeof expected?.root !== 'string') throw new Error('Inspect a project first.');
      if (preparing) throw new Error('A handoff is already being prepared.');
      preparing = true;
      try {
        const bytes = await pack({ directory: expected.root, expected, include, note, testCommand, sender: machine });
        const manifest = await inspect(bytes);
        draft = { id: randomUUID(), bytes, manifest };
        return send(response, 200, { id: draft.id, manifest });
      } finally {
        preparing = false;
      }
    }
    if (request.method === 'GET' && pathname.startsWith('/download/')) {
      const { bytes } = prepared(pathname.slice('/download/'.length));
      response.setHeader('Content-Disposition', 'attachment');
      return send(response, 200, bytes, 'application/octet-stream');
    }
    if (route === 'POST /api/devices') {
      await addDevice(dataDirectory, await json(request));
      return send(response, 200, { devices: await listDevices(dataDirectory) });
    }
    if (route === 'POST /api/send') {
      const { id, deviceId } = await json(request);
      const { bytes } = prepared(id);
      const device = await readDevice(dataDirectory, deviceId);
      const transferId = await deliver(bytes, device.target);
      return send(response, 200, { device: device.name, transferId });
    }
    if (route === 'GET /api/inbox') {
      return send(response, 200, await listInbox(dataDirectory));
    }
    if (route === 'POST /api/inbox') {
      const bytes = await body(request, MAX_BYTES);
      return send(response, 201, await addToInbox(dataDirectory, bytes));
    }
    if (request.method === 'GET' && pathname.startsWith('/api/inbox/')) {
      const id = pathname.slice('/api/inbox/'.length);
      const bytes = await loadBundle(inboxFile(dataDirectory, id));
      const manifest = await inspect(bytes);
      return send(response, 200, { manifest, fingerprint: bytes.subarray(-32).toString('hex'),
        destination: suggestedPath(manifest) });
    }
    if (route === 'POST /api/restore') {
      const { id, destination, fingerprint } = await json(request);
      const bytes = await loadBundle(inboxFile(dataDirectory, id));
      if (fingerprint !== bytes.subarray(-32).toString('hex')) {
        throw new Error('This handoff changed. Open it in the inbox and review it again.');
      }
      lastRestored = await restore(bytes, destination);
      return send(response, 200, lastRestored);
    }
    if (route === 'POST /api/open-folder') {
      const { destination } = await json(request);
      if (!lastRestored || destination !== lastRestored.destination) {
        throw new Error('The restored folder path is no longer available here.');
      }
      await run(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [destination], { timeout: 8000 });
      return send(response, 200, { opened: true });
    }
    return send(response, 404, { error: 'Page not found.' });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!response.headersSent) send(response, 400, { error: error.message });
      else response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return { server, origin, url: origin + '/#' + token };
}
