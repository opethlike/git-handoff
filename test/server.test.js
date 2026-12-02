import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { launch } from '../src/server.js';
import { repo, workspace } from './fixture.js';

test('local server supports review, download, inbox import and verified restore', async (t) => {
  const root = await workspace(t);
  const { directory } = await repo(root);
  const { server, origin: url, url: browserUrl } = await launch({ directory, dataDirectory: path.join(root, '.handoff') });
  t.after(() => new Promise((done) => server.close(done)));
  const response = await fetch(url);
  assert.match(await response.text(), /Send a handoff/);
  const token = { 'x-handoff-token': new URL(browserUrl).hash.slice(1) };
  const get = (route) => fetch(url + route, { headers: token });
  assert.equal((await fetch(url + '/api/state')).status, 403);
  const state = await (await get('/api/state')).json();
  assert.equal(state.directory, directory);
  const headers = { origin: url, ...token, 'content-type': 'application/json' };
  const post = (route, data) => fetch(url + route, { method: 'POST', headers, body: JSON.stringify(data) });
  assert.equal((await fetch(url + '/api/project', {
    method: 'POST', headers: { ...headers, origin: 'https://example.invalid' }, body: '{}',
  })).status, 403);
  assert.equal((await fetch(url + '/api/project', {
    method: 'POST', headers: { ...headers, 'x-handoff-token': 'other' }, body: '{}',
  })).status, 403);
  const project = await (await post('/api/project', { directory })).json();
  const prepared = await (await post('/api/draft', {
    expected: project, note: 'Check the draft title.', include: ['notes/next step.md'],
  })).json();
  assert.ok(prepared.id, prepared.error);
  const download = await fetch(url + '/download/' + prepared.id);
  assert.equal(download.status, 200);
  const bytes = await download.arrayBuffer();
  const upload = await fetch(url + '/api/inbox', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: bytes,
  });
  assert.equal(upload.status, 201, await upload.clone().text());
  const received = await upload.json();
  const inbox = await (await get('/api/inbox')).json();
  assert.equal(inbox[0].project, 'field-notes');
  const details = await (await get('/api/inbox/' + received.id)).json();
  const destination = path.join(root, 'restored');
  assert.equal((await post('/api/restore', { id: received.id, destination, fingerprint: 'wrong' })).status, 400);
  const restore = await post('/api/restore', { id: received.id, destination, fingerprint: details.fingerprint });
  assert.equal(restore.status, 200, await restore.clone().text());
  assert.equal(await readFile(path.join(destination, 'notes/next step.md'), 'utf8'), '# Verify reload\n');
});
