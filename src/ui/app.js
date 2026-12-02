const $ = (id) => document.getElementById(id);
const token = window.location.hash.slice(1);
let project;
let draft;
let devices = [];
let incoming;

const statusNames = { A: 'Added', D: 'Deleted', M: 'Edited', T: 'Type changed' };
const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const branchName = (branch) => branch || 'Detached HEAD';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(text = '', error = false) {
  $('notice').textContent = text;
  $('notice').dataset.error = error;
  $('notice').hidden = !text;
}

async function api(url, payload) {
  const options = { headers: { 'X-Handoff-Token': token } };
  if (payload !== undefined) {
    const file = payload instanceof File;
    options.method = 'POST';
    options.headers['Content-Type'] = file ? 'application/octet-stream' : 'application/json';
    options.body = file ? payload : JSON.stringify(payload);
  }
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}

function act(button, work, pendingText) {
  return async (event) => {
    event?.preventDefault();
    if (button?.disabled) return;
    notice();
    const original = pendingText ? [...button.childNodes] : [];
    if (button) button.disabled = true;
    if (pendingText) button.textContent = pendingText;
    try {
      await work();
    } catch (error) {
      notice(error.message, true);
    } finally {
      if (button) button.disabled = false;
      if (pendingText) button.replaceChildren(...original);
    }
  };
}

function showView(view) {
  const sending = view === 'send';
  $('send-view').hidden = !sending;
  $('inbox-view').hidden = sending;
  $(sending ? 'send-tab' : 'inbox-tab').setAttribute('aria-current', 'page');
  $(sending ? 'inbox-tab' : 'send-tab').removeAttribute('aria-current');
}

function changeLine(change) {
  const line = element('li', undefined, 'file');
  const states = [
    change.staged ? statusNames[change.staged] + ' · staged' : '',
    change.unstaged ? (change.unstaged === 'A' && !change.staged ? 'Intent to add' :
      statusNames[change.unstaged] + ' · unstaged') : '',
  ].filter(Boolean);
  line.append(element('span', change.path, 'path'), element('span', states.join(' / '), 'meta'));
  return line;
}

function fileChoice(file) {
  const row = element('li', undefined, 'file');
  const label = element('label');
  const input = element('input');
  input.type = 'checkbox';
  input.value = file;
  input.setAttribute('aria-label', 'Include ' + file);
  const check = element('span', undefined, 'check');
  check.setAttribute('aria-hidden', 'true');
  label.append(input, check, element('span', file, 'path'), element('span', 'Untracked', 'meta'));
  row.append(label);
  return row;
}

function renderProject() {
  $('project-content').hidden = !project;
  $('project-placeholder').hidden = !!project;
  $('prepare').disabled = !project;
  if (!project) return;
  $('project-name').textContent = project.project;
  $('project-revision').textContent = branchName(project.branch) + ' · ' + project.base.slice(0, 12);
  $('project-count').textContent = project.changes.length + ' tracked ' +
    (project.changes.length === 1 ? 'change' : 'changes');
  $('test-command').value = project.testCommand;
  $('project-files').replaceChildren(
    ...project.changes.map(changeLine), ...project.untracked.map(fileChoice),
  );
  $('project-clean').hidden = !!(project.changes.length || project.untracked.length);
}

async function inspectProject() {
  project = null;
  renderProject();
  project = await api('/api/project', { directory: $('project-directory').value });
  $('project-directory').value = project.root;
  renderProject();
}

function detail(list, label, value, className) {
  if (!value) return;
  const group = element('div', undefined, 'detail');
  group.append(element('dt', label, 'meta'), element('dd', value, className));
  list.append(group);
}

function showManifest(target, manifest) {
  const summary = element('div', undefined, 'manifest-summary');
  const revision = element('div', undefined, 'meta');
  revision.append(element('span', branchName(manifest.branch), 'branch'),
    document.createTextNode('  ·  ' + manifest.base.slice(0, 12)));
  revision.title = manifest.base;
  summary.append(element('h2', manifest.project), revision,
    element('div', 'From ' + manifest.sender + ' · ' + formatDate.format(new Date(manifest.createdAt)), 'meta'));
  const files = element('ul', undefined, 'files');
  files.setAttribute('aria-label', 'Files in handoff');
  files.append(...manifest.changes.map(changeLine), ...manifest.newFiles.map((file) => {
    const row = element('li', undefined, 'file');
    row.append(element('span', file.path, 'path'), element('span', 'Untracked', 'meta'));
    return row;
  }));
  if (!files.children.length) files.append(element('li', 'No uncommitted files included.', 'file meta'));
  const fields = element('dl');
  detail(fields, 'Included Git history', 'All commits reachable from ' + manifest.base.slice(0, 12) +
    ' · ' + new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(manifest.bytes / 1024) + ' KiB total');
  detail(fields, 'Note', manifest.note);
  detail(fields, 'Test command', manifest.testCommand, 'command');
  target.replaceChildren(summary, files, fields);
}

function updateDevice() {
  const device = devices.find(({ id }) => id === $('device').value);
  const label = device ? 'Send to ' + device.name : 'Send';
  $('device-picker').hidden = !devices.length;
  $('send-draft').hidden = !device;
  $('send-draft').textContent = label.length > 31 ? 'Send to selected device' : label;
  $('send-draft').title = label;
  $('device-target').textContent = device ? device.target : '';
  $('download').classList.toggle('primary', !device);
}

function renderDevices() {
  const selected = $('device').value;
  $('device').replaceChildren(...devices.map((device) => {
    const option = element('option', device.name);
    option.value = device.id;
    return option;
  }));
  if (devices.some((device) => device.id === selected)) $('device').value = selected;
  updateDevice();
}

function showDraft(show) {
  $('compose').hidden = show;
  $('review').hidden = !show;
}

async function prepareDraft() {
  if (!project) throw new Error('Inspect a project first.');
  const include = [...$('project-files').querySelectorAll('input:checked')].map((input) => input.value);
  draft = await api('/api/draft', {
    expected: { root: project.root, base: project.base, branch: project.branch, changes: project.changes },
    include,
    note: $('note').value,
    testCommand: $('test-command').value,
  });
  showManifest($('draft-details'), draft.manifest);
  $('download').href = '/download/' + draft.id;
  const name = draft.manifest.project.replace(/[^\p{L}\p{N}._-]+/gu, '-');
  $('download').download = (name || 'project') + '.handoff';
  renderDevices();
  showDraft(true);
}

async function refreshInbox() {
  const items = await api('/api/inbox');
  $('inbox-empty').hidden = !!items.length;
  $('inbox-items').replaceChildren(...items.map((item) => {
    const row = element('li', undefined, 'inbox-row');
    const button = element('button');
    button.type = 'button';
    const context = element('span');
    context.append(element('strong', item.invalid ? 'Unreadable handoff' : item.project),
      element('span', item.invalid ? item.id : branchName(item.branch) + ' · ' + item.sender, 'meta'));
    const arrow = element('span', '→', 'arrow');
    arrow.setAttribute('aria-hidden', 'true');
    button.append(context, arrow);
    button.addEventListener('click', act(button, () => receive(item.id)));
    row.append(button);
    return row;
  }));
}

function showIncoming(show) {
  $('inbox-list-view').hidden = show;
  $('receive').hidden = !show;
}

async function receive(id) {
  const result = await api('/api/inbox/' + id);
  incoming = { id, fingerprint: result.fingerprint };
  showManifest($('received-details'), result.manifest);
  $('restore-directory').value = result.destination;
  $('restore-form').hidden = false;
  $('receive-heading').textContent = 'New working folder';
  $('restored').hidden = true;
  showIncoming(true);
}

async function restoreIncoming() {
  const result = await api('/api/restore', { ...incoming, destination: $('restore-directory').value });
  $('restore-form').hidden = true;
  $('receive-heading').textContent = 'Working copy restored';
  const folder = element('p', result.destination, 'path restored-path');
  const actions = element('div', undefined, 'actions stack');
  const open = element('button', 'Open folder', 'button primary full');
  open.type = 'button';
  open.addEventListener('click', act(open, () => api('/api/open-folder', { destination: result.destination })));
  actions.append(open);
  if (result.testCommand) {
    const copy = element('button', 'Copy test command', 'button full');
    copy.type = 'button';
    copy.addEventListener('click', act(copy, async () => {
      await navigator.clipboard.writeText(result.testCommand);
      notice('Test command copied.');
    }));
    actions.append(copy);
  }
  $('restored').replaceChildren(folder, actions);
  $('restored').hidden = false;
}

const submit = (id) => $(id).querySelector('button[type=submit]');
$('project-form').addEventListener('submit', act(submit('project-form'), inspectProject));
$('project-directory').addEventListener('input', () => {
  $('prepare').disabled = !project || $('project-directory').value !== project.root;
});
$('prepare').addEventListener('click', act($('prepare'), prepareDraft, 'Preparing…'));
$('back-compose').addEventListener('click', () => { notice(); showDraft(false); });
$('device').addEventListener('change', updateDevice);
$('device-form').addEventListener('submit', act(submit('device-form'), async () => {
  const target = $('ssh-target').value.trim();
  ({ devices } = await api('/api/devices', { name: $('device-name').value, target }));
  $('device-details').open = false;
  $('device-form').reset();
  renderDevices();
  $('device').value = devices.find((device) => device.target === target).id;
  updateDevice();
}));
$('send-draft').addEventListener('click', act($('send-draft'), async () => {
  const result = await api('/api/send', { id: draft.id, deviceId: $('device').value });
  notice('Sent to ' + result.device + '. Open Inbox on that computer.');
}, 'Sending…'));
$('send-tab').addEventListener('click', () => { notice(); showView('send'); });
$('inbox-tab').addEventListener('click', act($('inbox-tab'), async () => {
  showView('inbox');
  await refreshInbox();
}));
$('refresh').addEventListener('click', act($('refresh'), refreshInbox));
$('choose-file').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', act($('choose-file'), async () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (!file) return;
  const result = await api('/api/inbox', file);
  await refreshInbox();
  await receive(result.id);
}, 'Importing…'));
$('back-inbox').addEventListener('click', () => {
  notice(); showIncoming(false);
  refreshInbox().catch((error) => notice(error.message, true));
});
$('restore-form').addEventListener('submit', act(submit('restore-form'), restoreIncoming, 'Restoring…'));

try {
  const state = await api('/api/state');
  ({ devices } = state);
  $('machine-name').textContent = state.machine;
  $('machine-name').title = state.machine;
  $('project-directory').value = state.directory;
  // Opening outside a repository is a normal first-use state.
  await inspectProject().catch(() => {});
} catch (error) {
  notice(error.message, true);
}
