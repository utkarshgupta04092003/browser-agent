const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('extension/sidepanel.js', 'utf8');

async function createPanel() {
  const calls = { tabsCreated: [], windowsCreated: [], attached: [], detached: [] };
  const eventSources = [];
  const urls = new Map();
  let activeTabId = 7;
  class Element {
    constructor() {
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.value = '';
      this.listeners = new Map();
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get childElementCount() { return this.children.length; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    querySelectorAll() { return []; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
  }
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const chrome = {
    tabs: {
      async query() { return [{ id: activeTabId, windowId: 1 }]; },
      async get(id) { return { id, windowId: 1, status: 'complete' }; },
      async create(options) {
        calls.tabsCreated.push(options);
        return { id: 22, windowId: options.windowId };
      },
      onRemoved: { addListener() {}, removeListener() {} },
    },
    windows: {
      async create(options) {
        calls.windowsCreated.push(options);
        return { tabs: [{ id: 33 }] };
      },
    },
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      async attach({ tabId }) { calls.attached.push(tabId); },
      async detach({ tabId }) { calls.detached.push(tabId); },
      async sendCommand({ tabId }, method, params) {
        if (method === 'Page.navigate') {
          urls.set(tabId, params.url);
          return { loaderId: 'navigation' };
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { loaderId: 'navigation', url: urls.get(tabId) } } };
        }
        throw new Error(`Unexpected debugger command ${method}`);
      },
    },
  };
  class EventSource {
    constructor(url) { this.url = url; this.readyState = 1; eventSources.push(this); }
    close() {}
  }
  const window = { addEventListener() {}, removeEventListener() {} };
  const document = Object.assign(new Element(), {
    getElementById: element,
    createElement: () => new Element(),
    body: new Element(),
    documentElement: new Element(),
  });
  const savedSessions = [];
  const context = {
    chrome,
    document,
    window,
    sessionStorage: { getItem: () => null, setItem() {} },
    URL,
    EventSource,
    setInterval() {},
    setTimeout,
    clearTimeout,
    AbortSignal,
    fetch: async (url, options = {}) => {
      if (url.endsWith('/api/settings')) {
        return { ok: true, async json() { return { setup_done: true, model: 'fixture' }; } };
      }
      if (url.endsWith('/api/tasks')) {
        const task_id = `task-${eventSources.length + 1}`;
        const session_id = JSON.parse(options.body).session_id || task_id;
        if (!savedSessions.some(chat => chat.id === session_id)) savedSessions.push({ id: session_id, title: 'Test' });
        return { ok: true, async json() { return { task_id, session_id }; } };
      }
      if (url.endsWith('/api/chats')) return { ok: true, async json() { return savedSessions; } };
      if (url.includes('/api/chats/')) return { ok: true, async json() { return []; } };
      return { ok: true, async json() { return { ok: true }; } };
    },
  };
  vm.runInNewContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  async function startTask() {
    const started = eventSources.length;
    element('message').value = 'Open the dashboard';
    element('composer').listeners.get('submit')({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(eventSources.length, started + 1);
    const events = eventSources[started];
    const send = event => events.onmessage({ data: JSON.stringify(event) });
    let requests = 0;
    const act = (action, args) => send({
      type: 'browser_action', request_id: `request-${++requests}`, action, args,
    });
    await act('open', { url: 'about:blank' });
    return { act, finish: () => send({ type: 'done', text: 'Done' }) };
  }
  return { calls, startTask, selectTab(id) { activeTabId = id; } };
}

(async () => {
  const panel = await createPanel();
  const initial = await panel.startTask();
  panel.selectTab(22);
  await initial.act('navigate', { url: 'https://example.com' });
  await initial.act('open_tab', { new_window: true });
  await initial.act('read_reference', {});
  assert.equal(panel.calls.tabsCreated.length, 0);
  assert.equal(panel.calls.windowsCreated.length, 0);
  assert.deepEqual(panel.calls.attached, [7]);
  await initial.finish();

  const followUp = await panel.startTask();
  await followUp.act('navigate', { url: 'https://example.com' });
  await followUp.finish();
  assert.deepEqual(panel.calls.attached, [7, 22]);
  assert.deepEqual(panel.calls.detached, [7, 22]);

  process.stdout.write('Extension stays on the selected tab per task and rejects additional tabs.\n');
})().catch(error => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
