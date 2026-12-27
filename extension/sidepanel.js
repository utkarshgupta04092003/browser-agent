const BASE = "http://127.0.0.1:8765";
const app = document.getElementById("app");
const offline = document.getElementById("offline");

async function check() {
  const ok = await fetch(BASE + "/api/health", { cache: "no-store" })
    .then((response) => response.ok)
    .catch(() => false);
  app.hidden = !ok;
  document.getElementById("task-target").hidden = !ok;
  offline.hidden = ok;
  if (!ok) app.removeAttribute("src");
  else if (!app.getAttribute("src")) app.src = BASE + "/?view=panel";
}

window.addEventListener("message", (event) => {
  if (event.origin !== BASE || event.source !== app.contentWindow) return;
  if (["browser-agent:mic-denied", "browser-agent:mic-settings"].includes(event.data?.type)) {
    chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") });
  } else if (event.data?.type === "browser-agent:start" && event.ports[0]) {
    startTask(event.data.task, event.ports[0]);
  }
});

document.getElementById("retry").addEventListener("click", check);
check();
setInterval(check, 3000);

async function post(path, body) {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.detail || "Browser Agent request failed"), { status: response.status });
  return data;
}

function pageAction(action, args) {
  if (location.pathname.startsWith("/sorry/") || document.querySelector(
    'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #challenge-form'
  )) return { verification: true };
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  if (action === "read") {
    const controls = [...document.querySelectorAll(
      'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"],[role="textbox"],[contenteditable="true"]'
    )].filter(el => visible(el) && !el.disabled && el.type !== "password").slice(0, 100);
    globalThis.taskControls = controls;
    return {
      ok: true, url: location.href, title: document.title,
      text: (document.body?.innerText || "").trim().slice(0, 5000),
      controls: controls.map((el, index) => ({
        ref: index + 1,
        role: el.getAttribute("role") || el.localName,
        name: (el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.innerText ||
          el.placeholder || el.title || el.getAttribute("name") || "").trim().slice(0, 120),
      })),
    };
  }
  if (action === "check") return { ok: true };
  const el = globalThis.taskControls?.[args.ref - 1];
  if (!el?.isConnected || !visible(el) || el.disabled || el.type === "password") {
    return { ok: false, error: "Read the page again to get a current control reference." };
  }
  el.scrollIntoView({ block: "nearest" });
  if (args.action_type === "click") {
    if (el instanceof HTMLAnchorElement && el.target && el.target.toLowerCase() !== "_self") {
      const url = new URL(el.href);
      if (!["http:", "https:"].includes(url.protocol)) return { ok: false, error: "Only web links are supported." };
      location.assign(url.href);
    } else el.click();
  } else if (args.action_type === "enter" && el.form) {
    el.form.requestSubmit();
  } else if (args.action_type === "type" && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
    el.focus();
    if (el.isContentEditable) el.textContent = args.text;
    else Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, args.text);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: args.text, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (args.action_type === "select" && el instanceof HTMLSelectElement) {
    const option = [...el.options].find(item => item.value === args.text || item.text === args.text);
    if (!option) return { ok: false, error: "The option was not found." };
    el.value = option.value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else return { ok: false, error: "This action is unavailable for that control." };
  return { ok: true };
}

async function startTask(text, port) {
  try {
    let tabId;
    if (document.getElementById("use-current-tab").checked) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id == null) throw new Error("No active tab found. Select a web page and try again.");
      tabId = tab.id;
    }
    const task = await post("/api/tasks", { task: text, current_tab: tabId != null });
    connectTask(task.task_id, tabId);
    port.postMessage(task);
  } catch (error) {
    port.postMessage({ error: error.message, status: error.status });
  } finally {
    port.close();
  }
}

function connectTask(taskId, tabId) {
  const path = `/api/tasks/${taskId}`;
  const events = new EventSource(BASE + path + "/events");
  let target = tabId == null ? null : { tabId };
  let attached = false, ended = false;
  const handledActions = new Set();

  async function cleanup() {
    if (ended) return;
    ended = true;
    events.close();
    chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.debugger.onDetach.removeListener(onDetach);
    window.removeEventListener("pagehide", disconnect);
    if (attached) await chrome.debugger.detach(target).catch(() => {});
  }

  function disconnect() {
    if (ended) return;
    fetch(BASE + path + "/browser", {
      method: "POST", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ closed: true }),
    }).catch(() => {});
    void cleanup();
  }
  function onRemoved(tabId) {
    if (tabId === target?.tabId) disconnect();
  }
  function onDetach(source) {
    if (source.tabId === target?.tabId) disconnect();
  }
  chrome.tabs.onRemoved.addListener(onRemoved);
  chrome.debugger.onDetach.addListener(onDetach);
  window.addEventListener("pagehide", disconnect);

  const command = (method, params) => chrome.debugger.sendCommand(target, method, params);

  async function readOrAct(action, args) {
    for (let attempt = 0; attempt < 6 && (await chrome.tabs.get(target.tabId)).status === "loading"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const { frameTree } = await command("Page.getFrameTree");
    const url = new URL(frameTree.frame.url);
    if (url.href !== "about:blank" && !["http:", "https:"].includes(url.protocol)) {
      return { ok: false, error: "This page cannot be controlled." };
    }
    const { executionContextId } = await command("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "browser-agent-task",
    });
    const result = await command("Runtime.evaluate", {
      contextId: executionContextId, returnByValue: true,
      expression: `(${pageAction})(${JSON.stringify(action)},${JSON.stringify(args)})`,
    });
    if (result.exceptionDetails) return { ok: false, error: "The control changed. Read the page again." };
    return result.result.value;
  }

  async function execute(action, args) {
    if (action === "open" || action === "navigate") {
      const url = new URL(args.url);
      if (url.username || url.password || (!["http:", "https:"].includes(url.protocol) && !(action === "open" && url.href === "about:blank"))) {
        return { ok: false, error: "Only HTTP and HTTPS URLs are supported." };
      }
      if (action === "open" && !target) {
        const window = await chrome.windows.create({ url: url.href, focused: true });
        target = { tabId: window.tabs[0].id };
        return { ok: true };
      }
      if (action === "open" && tabId != null) {
        if (url.href !== "about:blank") await chrome.tabs.update(tabId, { url: url.href });
        return { ok: true };
      }
      const navigation = await command("Page.navigate", { url: url.href });
      return navigation.errorText ? { ok: false, error: navigation.errorText } : { ok: true };
    }
    if (action === "screenshot") {
      const state = await readOrAct("check", {});
      if (!state.ok) return state;
      const image = await command("Page.captureScreenshot", { format: "jpeg", quality: 65 });
      return { ok: true, image: image.data };
    }
    return readOrAct(action, args);
  }

  events.onmessage = async ({ data }) => {
    const event = JSON.parse(data);
    if (["done", "error", "stopped"].includes(event.type)) return cleanup();
    if (ended || event.type !== "browser_action" || handledActions.has(event.request_id)) return;
    handledActions.add(event.request_id);
    let result;
    try {
      if (event.action !== "open" && !attached) {
        await chrome.debugger.attach(target, "1.3");
        attached = true;
        if (ended) {
          await chrome.debugger.detach(target).catch(() => {});
          return;
        }
      }
      result = await execute(event.action, event.args);
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (!ended) await post(path + "/browser", { request_id: event.request_id, result }).catch(() => {});
  };
  events.onerror = () => {
    if (events.readyState === EventSource.CLOSED) void cleanup();
  };
}
