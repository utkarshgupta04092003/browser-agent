const PARAMS = new URLSearchParams(location.search);
const VIEW = (v => ['bar', 'panel', 'setup', 'settings'].includes(v) ? v : 'panel')(PARAMS.get('view'));
const IN_PANEL = VIEW === 'panel' || PARAMS.get('from') === 'panel';
const EMBEDDED = IN_PANEL && window.parent !== window;
const EXTENSION_ORIGIN = 'chrome-extension://dllmopmkballhdpnoblgigffjgbhehma';
const CARD_BUTTONS = ['#deny', '#allow', '#retry', '#dismiss'];
const themeChannel = new BroadcastChannel('browser-agent-theme');

let settings = null;
let taskId = null, es = null, running = false, lastTask = '', approvalsUnsupported = false, bootFailed = false;

function $(sel) {
  return document.querySelector(sel);
}

async function api(path, { method = 'GET', body } = {}) {
  const json = body !== undefined && !(body instanceof FormData);
  const res = await fetch(path, {
    method,
    headers: json ? { 'Content-Type': 'application/json' } : undefined,
    body: json ? JSON.stringify(body) : body,
  });
  const raw = await res.text();
  if (!res.ok) {
    let data = null;
    try { data = JSON.parse(raw); } catch {}
    const detail = typeof data?.detail === 'string' ? data.detail : '';
    throw Object.assign(new Error(data?.error || detail || res.statusText), { status: res.status });
  }
  return raw ? JSON.parse(raw) : null;
}

function bridge(name, ...args) {
  try { return window.pywebview?.api?.[name]?.(...args); } catch {}
}

const show = (sel, visible = true) => { $(sel).hidden = !visible; };
const on = (sel, type, fn) => $(sel).addEventListener(type, fn);
const applyTheme = theme => {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  sendPanelLayout();
};
themeChannel.onmessage = event => applyTheme(event.data);
const clearCurrent = () => $('#steps .current')?.classList.remove('current');
const errorText = t => String(t ?? '').trim() || 'Something went wrong';

function openSheet() {
  show('#sheet');
  $('#bar').classList.add('expanded');
}

function showCard(kind, title, text, ids) {
  $('#card').dataset.kind = kind;
  $('#card-title').textContent = title;
  const content = $('#card-text');
  const formatted = kind === 'result' && typeof renderMarkdown === 'function';
  content.classList.toggle('markdown-output', formatted);
  if (formatted) renderMarkdown(content, text);
  else content.textContent = kind === 'error' ? errorText(text) : text;
  for (const id of CARD_BUTTONS) show(id, ids.includes(id));
  show('#card');
  openSheet();
  const sheet = $('#sheet');
  const cardTop = $('#card').getBoundingClientRect().top - sheet.getBoundingClientRect().top;
  sheet.scrollTop += cardTop;
}

function showTask() {
  show('#task');
  show('#bar');
  show('#needs-setup', false);
  if (EMBEDDED) {
    document.body.classList.add('embedded-composer');
    show('#send-prompt');
    sendPanelLayout();
  }
  $('#prompt').focus({ preventScroll: true });
}

function reset() {
  show('#sheet', false);
  show('#card', false);
  $('#steps').replaceChildren();
  $('#prompt').value = '';
  $('#bar').classList.remove('expanded');
  $('#prompt').focus({ preventScroll: true });
}

window.addEventListener('message', event => {
  if (VIEW !== 'panel' || window.parent === window || event.source !== window.parent ||
      event.origin !== EXTENSION_ORIGIN ||
      event.data?.type !== 'browser-agent:reset-chat' || running) return;
  lastTask = '';
  reset();
});

const TERMINAL = {
  done: ev => ['result', 'Done', ev.result ?? ev.text ?? '', ['#dismiss']],
  error: ev => ['error', ev.title || 'Something went wrong', ev.text, ev.retry === false ? ['#dismiss'] : ['#retry', '#dismiss']],
  stopped: ev => ['result', 'Stopped', ev.text || 'You stopped the task.', ['#dismiss']],
};

function handleEvent(ev) {
  if (ev.type === 'step') {
    if ($('#card').dataset.kind === 'approval') show('#card', false);
    const li = document.createElement('li');
    li.textContent = ev.text;
    clearCurrent();
    li.classList.add('current');
    $('#steps').append(li);
    const sheet = $('#sheet');
    sheet.scrollTop = sheet.scrollHeight;
  } else if (ev.type === 'approval_needed') {
    if (!approvalsUnsupported) showCard('approval', 'Allow this step?', ev.text, ['#allow', '#deny']);
  } else if (TERMINAL[ev.type]) {
    endRun();
    if (EMBEDDED && ev.type === 'done') return reset();
    if (ev.type === 'done') $('#prompt').value = '';
    showCard(...TERMINAL[ev.type](ev));
  }
}

async function startBrowserTask(task) {
  if (VIEW !== 'panel' || window.parent === window) {
    return api('/api/tasks', { method: 'POST', body: { task } });
  }
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error('Chrome extension did not respond. Reload the extension and try again.'));
    }, 5000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      channel.port1.close();
      if (data.error) reject(Object.assign(new Error(data.error), { status: data.status }));
      else resolve(data);
    };
    window.parent.postMessage({ type: 'browser-agent:start', task }, '*', [channel.port2]);
  });
}

async function run(task) {
  lastTask = task;
  taskId = null;
  running = true;
  $('#send-prompt').disabled = true;
  try {
    ({ task_id: taskId } = await startBrowserTask(task));
  } catch (err) {
    running = false;
    $('#send-prompt').disabled = false;
    if (err.status === 409) showCard('error', 'Already working', 'Another task is running. Stop it or wait.', ['#dismiss']);
    else showCard('error', 'Something went wrong', err.message, ['#retry', '#dismiss']);
    return;
  }
  openSheet();
  show('#running');
  $('#prompt').disabled = true;
  subscribe();
}

function subscribe(attempt = 0) {
  $('#steps').replaceChildren();
  show('#card', false);
  es = new EventSource(`/api/tasks/${taskId}/events`);
  es.onopen = () => { attempt = 0; };
  es.onmessage = e => handleEvent(JSON.parse(e.data));
  es.onerror = () => {
    es.close();
    if (!running) return;
    if (attempt < 3) return setTimeout(() => running && subscribe(attempt + 1), 1000 * (attempt + 1));
    endRun();
    showCard('error', 'Lost connection to the engine', 'Check that Browser Agent is still running.', ['#retry', '#dismiss']);
  };
}

function endRun() {
  es?.close();
  running = false;
  show('#running', false);
  $('#prompt').disabled = false;
  $('#send-prompt').disabled = false;
  clearCurrent();
}

function stop() {
  if (taskId) api(`/api/tasks/${taskId}/stop`, { method: 'POST' }).catch(() => {});
}

async function approve(approved) {
  show('#card', false);
  try {
    await api(`/api/tasks/${taskId}/approve`, { method: 'POST', body: { approved } });
  } catch (err) {
    if (err.status !== 501) return showCard('error', 'Something went wrong', err.message, ['#dismiss']);
    approvalsUnsupported = true;
    if (!approved) stop();
  }
}

on('#prompt', 'keydown', e => {
  const text = e.target.value.trim();
  if (e.key === 'Enter' && !e.isComposing && text && !running) run(text);
});
on('#send-prompt', 'click', () => {
  const text = $('#prompt').value.trim();
  if (text && !running) run(text);
});
on('#command', 'mousedown', event => {
  if (VIEW !== 'bar' || event.button !== 0 || event.target.closest('input, button, a, textarea')) return;
  event.preventDefault();
  bridge('drag_bar');
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || $('#task').hidden) return;
  if (running) stop();
  else if (!$('#sheet').hidden) reset();
  else bridge('hide');
});

on('#stop', 'click', stop);
on('#allow', 'click', () => approve(true));
on('#deny', 'click', () => approve(false));
on('#retry', 'click', () => bootFailed ? location.reload() : run(lastTask));
on('#dismiss', 'click', () => {
  reset();
  if (VIEW === 'bar') bridge('hide');
});
on('#gear', 'click', () => {
  if (IN_PANEL) location.search = '?view=settings&from=panel';
  else if (window.pywebview) bridge('open_settings');
  else location.search = '?view=settings';
});
on('#open-setup', 'click', () => window.pywebview ? bridge('open_setup') : (location.search = '?view=setup'));

async function recheck() {
  if (running) return;
  let s;
  try { s = await api('/api/settings'); } catch { return; }
  if (bootFailed) return location.reload();
  settings = s;
  applyTheme(settings.theme);
  if (settings.setup_done && !$('#needs-setup').hidden) showTask();
}

function fitBar() {
  bridge('resize', Math.ceil($('#task').getBoundingClientRect().height));
}

function sendPanelLayout() {
  if (!EMBEDDED) return;
  const compact = document.body.classList.contains('embedded-composer');
  window.parent.postMessage({
    type: 'browser-agent:panel-layout',
    height: compact ? $('#task').getBoundingClientRect().height : null,
    theme: document.documentElement.dataset.theme,
  }, EXTENSION_ORIGIN);
}

document.addEventListener('DOMContentLoaded', async () => {
  document.body.classList.add(`view-${VIEW}`);
  if (EMBEDDED) {
    new ResizeObserver(sendPanelLayout).observe($('#task'));
    sendPanelLayout();
  }
  if (VIEW === 'bar') {
    addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', () => document.hidden || recheck());
    new ResizeObserver(fitBar).observe($('#task'));
    addEventListener('pywebviewready', fitBar);
  }
  try {
    settings = await api('/api/settings');
  } catch {
    bootFailed = true;
    show('#task');
    show('#bar');
    return showCard('error', "Can't reach Browser Agent", 'Start the engine, then try again.', ['#retry']);
  }
  applyTheme(settings.theme);
  if (VIEW === 'setup' || VIEW === 'settings') return Setup.start(VIEW);
  if (settings.setup_done) return showTask();
  if (VIEW === 'panel') return Setup.start('setup', showTask);
  show('#task');
  show('#needs-setup');
  show('#bar', false);
  bridge('open_setup');
});
