const BASE = "http://127.0.0.1:8765";
const enginePort = new URL(BASE).port;
const isEngineUrl = url => url.port === enginePort && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
const app = document.getElementById("app");
const offline = document.getElementById("offline");
const chats = document.getElementById("chats");
const chatList = document.getElementById("chat-list");
const chatHistory = document.getElementById("chat-history");
const newChat = document.getElementById("new-chat");
const transcript = document.getElementById("chat-transcript");
const chatStatus = document.getElementById("chat-status");
const emptyChat = document.getElementById("empty-chat");
const message = document.getElementById("message");
const send = document.getElementById("send-message");
const stop = document.getElementById("stop-task");
const activity = document.getElementById("activity");
const progress = document.getElementById("task-progress");
const steps = document.getElementById("task-steps");
const taskStatus = document.getElementById("task-status");
const deny = document.getElementById("deny-action");
const allow = document.getElementById("allow-action");
const retry = document.getElementById("retry-task");
const settingsPanel = document.getElementById("settings-panel");
const settingsButton = document.getElementById("open-settings");
const settingsBack = document.getElementById("close-settings");
const composerOptions = document.getElementById("composer-options");
const referenceTab = document.getElementById("reference-tab");
const attachmentInput = document.getElementById("attachment");
const chooseAttachment = document.getElementById("choose-attachment");
const attachmentName = document.getElementById("attachment-name");
const removeAttachment = document.getElementById("remove-attachment");
const privateMessage = document.getElementById("private-message");
const editMessage = document.getElementById("edit-message");
const suggestionButtons = document.querySelectorAll("[data-suggestion]");
const chatKey = "browser-agent-chat";
let sessionId = sessionStorage.getItem(chatKey) || "";
let historyRequest = 0;
let busy = false;
let online = false;
let configured = false;
let taskPath;
let lastMessage = "";
let lastScope;
let lastAttachment;
let lastPrivate = false;
let hasLocalTurns = false;
let approvalVersion = 0;
let liveEnding = null;
let activeApproval;
let stopRequested = false;

function setBusy(active) {
  busy = active;
  for (const button of chatList.querySelectorAll("button")) button.disabled = active;
  newChat.disabled = active;
  settingsButton.disabled = active;
  privateMessage.disabled = active;
  referenceTab.disabled = attachmentInput.disabled = chooseAttachment.disabled = removeAttachment.disabled = active;
  editMessage.disabled = active;
  for (const button of suggestionButtons) button.disabled = active || !configured;
  stop.hidden = !active;
  stop.disabled = !taskPath;
  send.hidden = active;
  updateComposer();
}

function updateComposer() {
  send.disabled = busy || !configured || !message.value.trim();
  editMessage.hidden = busy || !lastMessage || Boolean(message.value.trim());
  const options = ["Options"];
  if (referenceTab.value) options.push("Reference tab");
  if (attachmentInput.files?.length) options.push("File");
  if (privateMessage.checked) options.push("Not saved");
  document.getElementById("options-label").textContent = options.join(" · ");
  message.style.height = "auto";
  message.style.height = `${Math.min(144, message.scrollHeight)}px`;
}

function updateAttachment() {
  const file = attachmentInput.files?.[0];
  attachmentName.textContent = file?.name || "";
  attachmentName.title = attachmentName.textContent;
  chooseAttachment.textContent = file ? "Replace file" : "Attach text file";
  attachmentName.hidden = removeAttachment.hidden = !file;
  updateComposer();
}

async function readAttachment() {
  const file = attachmentInput.files?.[0];
  if (!file) return null;
  if (!/\.(txt|md|csv|json)$/i.test(file.name) || file.size > 48000) {
    throw new Error("Choose a small TXT, Markdown, CSV or JSON file.");
  }
  const text = await file.text();
  if (text.length > 12000 || text.includes("\0")) {
    throw new Error("Choose a plain text file with at most 12,000 characters.");
  }
  return text || null;
}

async function loadReferenceOptions() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const previous = referenceTab.value;
    referenceTab.replaceChildren(new Option("No reference tab", ""), ...tabs.filter(tab => tab.id != null && !tab.active)
      .map(tab => new Option(tab.title?.slice(0, 72) || `Tab ${tab.index + 1}`, String(tab.id))));
    if ([...referenceTab.options].some(option => option.value === previous)) referenceTab.value = previous;
  } catch {
    referenceTab.replaceChildren(new Option("No reference tab", ""));
  }
  updateComposer();
}

function resetActivity() {
  liveEnding = null;
  delete activity.dataset.kind;
  activity.hidden = progress.hidden = taskStatus.hidden = allow.hidden = deny.hidden = retry.hidden = true;
  progress.open = false;
  steps.replaceChildren();
}

function nearBottom() {
  return chats.scrollHeight - chats.clientHeight - chats.scrollTop < 60;
}

function showTaskStatus(text, { kind = "working", focus = false } = {}) {
  const follow = focus || nearBottom();
  activity.dataset.kind = kind;
  taskStatus.textContent = text;
  activity.hidden = taskStatus.hidden = false;
  if (follow) chats.scrollTop = chats.scrollHeight;
}

function relativeDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const days = Math.floor((Date.now() - date.getTime()) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
}

async function readChat(path) {
  try {
    return await post(path, {});
  } catch (error) {
    if ([404, 405].includes(error.status)) {
      throw new Error("Restart Browser Agent to load chat history.");
    }
    throw new Error("Could not load chat history. Reopen History to retry.");
  }
}

async function refreshChats({ follow = false, listOnly = false } = {}) {
  const request = ++historyRequest;
  if (chatHistory.open) chatList.setAttribute("aria-busy", "true");
  try {
    const sessions = await readChat("/api/chats");
    if (request !== historyRequest) return;
    if (sessionId && !sessions.some(session => session.id === sessionId)) {
      sessionId = "";
      sessionStorage.setItem(chatKey, "");
    }
    const turns = !listOnly && sessionId ? await readChat(`/api/chats/${sessionId}`) : [];
    if (request !== historyRequest) return;
    chatList.replaceChildren();
    const heading = document.createElement("h2");
    heading.textContent = "Recent chats";
    chatList.append(heading);
    if (busy && sessions.length) {
      const note = document.createElement("p");
      note.textContent = "Finish or stop the task to switch chats.";
      chatList.append(note);
    }
    if (!sessions.length) {
      const empty = document.createElement("p");
      empty.textContent = "No saved chats yet";
      chatList.append(empty);
    }
    for (const session of sessions) {
      const button = document.createElement("button");
      button.type = "button";
      const title = document.createElement("span");
      title.className = "history-title";
      title.textContent = session.title;
      button.append(title);
      const date = relativeDate(session.updated_at);
      if (date) {
        const caption = document.createElement("span");
        caption.className = "history-date";
        caption.textContent = date;
        button.append(caption);
      }
      button.title = session.title;
      button.disabled = busy;
      if (session.id === sessionId) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => selectChat(session.id));
      chatList.append(button);
    }
    if (listOnly) {
      chatStatus.hidden = true;
      return;
    }
    const scrollTop = chats.scrollTop;
    transcript.replaceChildren();
    for (const [index, turn] of turns.entries()) {
      appendMessage("user", turn.prompt);
      if (turn.status === "done") appendMessage("assistant", turn.reply);
      if (index === turns.length - 1 && liveEnding === turn.status) continue;
      if (turn.status === "error") appendMessage("notice", "Task failed.");
      if (turn.status === "stopped") appendMessage("notice", "Task stopped.");
    }
    if (!busy && turns.length) {
      lastMessage = turns.at(-1).prompt;
      updateComposer();
    }
    emptyChat.hidden = transcript.childElementCount > 0 || busy;
    chats.scrollTop = follow ? chats.scrollHeight : scrollTop;
    chatStatus.hidden = true;
  } catch (error) {
    if (request !== historyRequest) return;
    if (chatHistory.open) {
      const notice = document.createElement("p");
      notice.textContent = error.message;
      const retryButton = document.createElement("button");
      retryButton.type = "button";
      retryButton.textContent = "Retry history";
      retryButton.addEventListener("click", () => void refreshChats({ listOnly: true }));
      chatList.replaceChildren(notice, retryButton);
      chatStatus.hidden = true;
      return;
    }
    chatStatus.textContent = error.message;
    chatStatus.hidden = false;
  } finally {
    if (request === historyRequest) chatList.setAttribute("aria-busy", "false");
  }
}

function appendMessage(role, text) {
  const formatted = role === "assistant" && typeof renderMarkdown === "function";
  const message = document.createElement(formatted ? "div" : "p");
  message.className = `chat-message ${role}`;
  if (role !== "notice") message.setAttribute("aria-label", role === "user" ? "You" : "Browser Agent");
  if (formatted) {
    message.classList.add("markdown-output");
    renderMarkdown(message, text);
  } else message.textContent = text;
  transcript.append(message);
  emptyChat.hidden = true;
}

function selectChat(id) {
  chatHistory.open = false;
  sessionId = id;
  sessionStorage.setItem(chatKey, id);
  transcript.replaceChildren();
  emptyChat.hidden = Boolean(id);
  resetActivity();
  lastMessage = "";
  lastScope = null;
  lastAttachment = null;
  lastPrivate = hasLocalTurns = privateMessage.checked = false;
  editMessage.hidden = true;
  message.value = "";
  referenceTab.value = attachmentInput.value = "";
  updateAttachment();
  message.focus();
  void refreshChats({ follow: true });
}

chatHistory.addEventListener("toggle", () => {
  if (chatHistory.open) void refreshChats({ listOnly: true });
});
document.addEventListener("pointerdown", event => {
  if (chatHistory.open && !chatHistory.contains(event.target)) chatHistory.open = false;
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && chatHistory.open) {
    chatHistory.open = false;
    chatHistory.querySelector("summary").focus();
  }
});
newChat.addEventListener("click", () => selectChat(""));

async function check() {
  const settings = await fetch(BASE + "/api/settings", { cache: "no-store" })
    .then(response => response.ok ? response.json() : null)
    .catch(() => null);
  const ok = Boolean(settings);
  configured = Boolean(settings?.setup_done);
  document.getElementById("connecting").hidden = true;
  offline.hidden = ok;
  document.body.classList.toggle("chat-ready", ok);
  if (!ok) {
    if (online) closeSettings();
  } else {
    document.documentElement.dataset.theme = settings.theme === "light" ? "light" : "dark";
    const modelContext = document.getElementById("model-context");
    modelContext.textContent = settings.model ? `Model · ${settings.model}` : "";
    modelContext.title = modelContext.textContent;
    if (!online) {
      void refreshChats({ follow: true });
      if (!settings.setup_done) openSettings(true);
    }
  }
  online = ok;
  updateComposer();
  for (const button of suggestionButtons) button.disabled = busy || !configured;
}

function openSettings(setup = false) {
  chatHistory.open = false;
  document.body.classList.add("settings-open");
  settingsPanel.hidden = false;
  settingsBack.hidden = setup;
  app.src = BASE + (setup ? "/?view=panel" : "/?view=settings&from=panel");
}

function closeSettings() {
  document.body.classList.remove("settings-open");
  settingsPanel.hidden = true;
  app.removeAttribute("src");
  updateComposer();
}

window.addEventListener("message", (event) => {
  if (event.origin !== BASE || event.source !== app.contentWindow) return;
  if (event.data?.type === "browser-agent:panel-layout" && event.data.height > 0 && !settingsPanel.hidden) {
    closeSettings();
    settingsButton.focus();
    void check();
  }
});

settingsButton.addEventListener("click", () => openSettings(!configured));
settingsBack.addEventListener("click", () => {
  closeSettings();
  settingsButton.focus();
});
document.getElementById("composer").addEventListener("submit", event => {
  event.preventDefault();
  const text = message.value.trim();
  if (text && !busy) void startTask(text);
});
message.addEventListener("input", updateComposer);
message.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (message.value.trim() && !busy) message.form.requestSubmit();
  }
});
stop.addEventListener("click", () => {
  if (!taskPath || stop.disabled) return;
  stop.disabled = true;
  stopRequested = true;
  void post(taskPath + "/stop", {}).catch(error => {
    if (taskPath) stop.disabled = stopRequested = false;
    showTaskStatus(error.message);
  });
});
retry.addEventListener("click", () => { if (lastMessage && !busy) void startTask(lastMessage, lastScope, lastPrivate, lastAttachment); });
editMessage.addEventListener("click", () => {
  message.value = lastMessage;
  updateComposer();
  message.focus();
});
privateMessage.addEventListener("change", updateComposer);
composerOptions.addEventListener("toggle", () => { if (composerOptions.open) void loadReferenceOptions(); });
referenceTab.addEventListener("change", updateComposer);
chooseAttachment.addEventListener("click", () => attachmentInput.click());
attachmentInput.addEventListener("change", updateAttachment);
removeAttachment.addEventListener("click", () => {
  attachmentInput.value = "";
  updateAttachment();
  chooseAttachment.focus();
});
for (const button of suggestionButtons) {
  button.addEventListener("click", () => void startTask(button.dataset.suggestion, "read"));
}
deny.addEventListener("click", () => approve(false));
allow.addEventListener("click", () => approve(true));
async function approve(approved) {
  if (!taskPath || allow.hidden) return;
  const version = ++approvalVersion;
  const approvalId = activeApproval;
  const description = taskStatus.textContent;
  allow.hidden = deny.hidden = true;
  showTaskStatus("Working…");
  try {
    await post(taskPath + "/approve", { approved, approval_id: approvalId });
  } catch (error) {
    if (!taskPath || version !== approvalVersion) return;
    showTaskStatus(error.status === 409 ? error.message : `${description}\n${error.message}`, { kind: "approval" });
    allow.hidden = deny.hidden = error.status === 409;
  }
}

document.getElementById("retry").addEventListener("click", check);
check();
setInterval(check, 3000);

async function post(path, body, signal) {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.detail || "Browser Agent request failed"), { status: response.status });
  return data;
}

async function startTask(text, scope = null, privateTurn = privateMessage.checked, retryAttachment = undefined) {
  if (busy) return;
  if (!configured) return openSettings(true);
  chatHistory.open = false;
  lastMessage = text;
  lastScope = scope;
  lastPrivate = privateTurn;
  lastAttachment = retryAttachment;
  editMessage.hidden = false;
  stopRequested = false;
  resetActivity();
  showTaskStatus("Working…");
  setBusy(true);
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id == null) throw new Error("No active tab found. Select a web page and try again.");
    const referenceId = referenceTab.value ? Number(referenceTab.value) : null;
    const reference = referenceId != null ? await chrome.tabs.get(referenceId).catch(() => null) : null;
    if (referenceId != null && (!reference || reference.id === activeTab.id || reference.windowId !== activeTab.windowId)) {
      throw new Error("Choose a different reference tab in this window, or select No reference tab.");
    }
    const attachment = retryAttachment === undefined ? await readAttachment() : retryAttachment;
    lastAttachment = attachment;
    const task = await post("/api/tasks", {
      task: text, current_tab: true, session_id: sessionId || null,
      browser_scope: scope, private: privateTurn,
      ...(reference ? { reference_tab: true } : {}),
      ...(attachment ? { attachment } : {}),
    });
    sessionId = task.session_id || "";
    sessionStorage.setItem(chatKey, sessionId);
    taskPath = `/api/tasks/${task.task_id}`;
    stop.disabled = false;
    if (message.value.trim() === text) message.value = "";
    attachmentInput.value = "";
    privateMessage.checked = false;
    composerOptions.open = false;
    updateAttachment();
    historyRequest++;
    appendMessage("user", text);
    hasLocalTurns ||= privateTurn;
    connectTask(task.task_id, activeTab.id, reference?.id);
    chats.scrollTop = chats.scrollHeight;
  } catch (error) {
    setBusy(false);
    showTaskStatus(error.message, { kind: "error" });
    retry.hidden = false;
  }
}

function connectTask(taskId, tabId, referenceId) {
  const path = `/api/tasks/${taskId}`;
  const events = new EventSource(BASE + path + "/events");
  const target = { tabId };
  let attached = false, ended = false;
  let reconnectTimer;
  const handledActions = new Set();
  const timeline = new Map();

  async function cleanup() {
    if (ended) return;
    ended = true;
    clearTimeout(reconnectTimer);
    events.close();
    chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.debugger.onDetach.removeListener(onDetach);
    window.removeEventListener("pagehide", disconnect);
    if (attached) await chrome.debugger.detach(target).catch(() => {});
    taskPath = null;
    setBusy(false);
    void refreshChats({ follow: nearBottom(), listOnly: hasLocalTurns });
  }

  function disconnect(text = "The browser connection closed.") {
    if (ended) return;
    fetch(BASE + path + "/browser", {
      method: "POST", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ closed: true }),
    }).catch(() => {});
    approvalVersion++;
    allow.hidden = deny.hidden = true;
    liveEnding = "error";
    showTaskStatus(typeof text === "string" ? text : "The browser connection closed.", { kind: "error" });
    retry.hidden = false;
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

  const assertRunning = () => {
    if (ended || stopRequested) throw new Error("Task stopped.");
  };
  const command = (method, params, source = target) => {
    assertRunning();
    return chrome.debugger.sendCommand(source, method, params);
  };

  async function readOrAct(action, args, source = target) {
    for (let attempt = 0; attempt < 8 && (await chrome.tabs.get(source.tabId)).status === "loading"; attempt++) {
      assertRunning();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const { frameTree } = await command("Page.getFrameTree", {}, source);
    const url = new URL(frameTree.frame.url);
    if (action === "read" && url.href === "about:blank") {
      return { ok: false, error: "The tab is blank. Open a web page before asking about its contents." };
    }
    if (isEngineUrl(url) || (url.href !== "about:blank" && !["http:", "https:"].includes(url.protocol))) {
      return { ok: false, error: "This page cannot be controlled." };
    }
    const { executionContextId } = await command("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "browser-agent-task",
    }, source);
    const result = await command("Runtime.evaluate", {
      contextId: executionContextId, returnByValue: true, awaitPromise: true,
      expression: `(${pageAction})(${JSON.stringify(action)},${JSON.stringify({ ...args, enginePort })})`,
    }, source);
    if (result.exceptionDetails || !result.result?.value) {
      return { ok: false, code: "stale_reference", error: "The page changed. Read its current state before retrying." };
    }
    return result.result.value;
  }

  async function observeNavigation(navigation, requested) {
    if (navigation.errorText || navigation.isDownload) {
      return { ok: false, code: "navigation_failed", error: "The destination did not load as a web page." };
    }
    for (let attempt = 0; attempt < 24; attempt++) {
      const { frameTree } = await command("Page.getFrameTree");
      const frame = frameTree.frame;
      const loaded = await chrome.tabs.get(target.tabId);
      if (loaded.status === "complete" && (!navigation.loaderId || frame.loaderId === navigation.loaderId)) {
        const landed = new URL(frame.url);
        if (frame.unreachableUrl || !["http:", "https:"].includes(landed.protocol) || isEngineUrl(landed)) break;
        return { ok: true, status: "verified_navigation", url: landed.origin + landed.pathname,
          redirected: landed.origin + landed.pathname !== requested.origin + requested.pathname };
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return { ok: false, code: "navigation_unconfirmed", error: "Could not verify that the destination finished loading. Read the current page before retrying." };
  }

  async function execute(action, args) {
    assertRunning();
    if (action === "open") return { ok: true };
    if (action === "read_reference") {
      if (referenceId == null) return { ok: false, error: "Choose a reference tab in Options first." };
      const source = { tabId: referenceId };
      await chrome.debugger.attach(source, "1.3");
      try { return await readOrAct("read", {}, source); }
      finally { await chrome.debugger.detach(source).catch(() => {}); }
    }
    if (action === "open_tab") return { ok: false, error: "Open the tab yourself, then send your message from that tab." };
    if (action === "back") {
      const history = await command("Page.getNavigationHistory");
      const previous = history.entries[history.currentIndex - 1];
      if (!previous || !["http:", "https:"].includes(new URL(previous.url).protocol)) {
        return { ok: false, error: "There is no earlier web page in the task tab." };
      }
      await command("Page.navigateToHistoryEntry", { entryId: previous.id });
      for (let attempt = 0; attempt < 24; attempt++) {
        const current = await command("Page.getNavigationHistory");
        if (current.entries[current.currentIndex]?.id === previous.id) {
          return observeNavigation({}, new URL(previous.url));
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return { ok: false, error: "Could not verify that the previous page loaded." };
    }
    if (action === "navigate") {
      const url = new URL(args.url);
      if (url.username || url.password || isEngineUrl(url) || !["http:", "https:"].includes(url.protocol)) {
        return { ok: false, error: "Only HTTP and HTTPS URLs are supported." };
      }
      const navigation = await command("Page.navigate", { url: url.href });
      return observeNavigation(navigation, url);
    }
    if (["read", "inspect_control", "interact"].includes(action)) return readOrAct(action, args);
    return { ok: false, error: "The requested browser operation is unavailable." };
  }

  async function deliverBrowserResult(requestId, result) {
    const reply = { request_id: requestId, result };
    for (let attempt = 0; attempt < 4 && !ended; attempt++) {
      try {
        await post(path + "/browser", reply, AbortSignal.timeout(2500));
        return;
      } catch (error) {
        if (error.status === 409) return;
        const transient = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
        if (!transient || attempt === 3) break;
        await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
    if (!ended) disconnect("Could not send the browser action result. Check the page before retrying.");
  }

  events.onmessage = async ({ data }) => {
    const event = JSON.parse(data);
    if (ended) return;
    if (["done", "error", "stopped"].includes(event.type)) {
      approvalVersion++;
      allow.hidden = deny.hidden = true;
      if (event.type === "done") {
        const follow = nearBottom();
        appendMessage("assistant", event.result ?? event.text);
        taskStatus.hidden = true;
        activity.hidden = progress.hidden;
        if (follow) chats.scrollTop = chats.scrollHeight;
      } else {
        liveEnding = event.type;
        retry.hidden = event.type !== "error" || event.retry === false;
        showTaskStatus(event.text, { kind: event.type === "error" ? "error" : "working" });
      }
      return cleanup();
    }
    if (event.type === "step") {
      if (allow.hidden) approvalVersion++;
      const step = document.createElement("li");
      step.textContent = event.text;
      steps.append(step);
      progress.hidden = false;
      document.getElementById("activity-summary").textContent = `Browser activity · ${steps.childElementCount} steps`;
      if (allow.hidden && !stopRequested) showTaskStatus(event.text);
    }
    if (event.type === "action_update") {
      const entry = timeline.get(event.action_id) || document.createElement("li");
      const label = document.createElement("span");
      label.textContent = event.label;
      const status = document.createElement("span");
      status.className = "action-status";
      status.textContent = ({
        running: "In progress", observed: "Observed", verified_value: "Value verified",
        verified_navigation: "Page verified", dispatched: "Dispatched", failed: "Needs attention",
        interrupted: "Interrupted",
      })[event.status] || "Observed";
      entry.replaceChildren(label, status);
      if (!timeline.has(event.action_id)) steps.append(entry);
      timeline.set(event.action_id, entry);
      progress.hidden = false;
      document.getElementById("activity-summary").textContent = `Browser activity · ${steps.childElementCount} steps`;
      if (allow.hidden && !stopRequested) showTaskStatus(`${event.label} · ${status.textContent}`);
    }
    if (event.type === "approval_needed") {
      approvalVersion++;
      activeApproval = event.approval_id;
      allow.hidden = deny.hidden = false;
      showTaskStatus(event.text, { kind: "approval", focus: true });
    }
    if (ended || stopRequested || event.type !== "browser_action" || handledActions.has(event.request_id)) return;
    handledActions.add(event.request_id);
    let result;
    try {
      if (["back", "navigate", "read", "inspect_control", "interact"].includes(event.action) && !attached) {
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
    await deliverBrowserResult(event.request_id, result);
  };
  events.onopen = () => {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  };
  events.onerror = () => {
    if (events.readyState === EventSource.CLOSED) {
      disconnect("Lost connection to Browser Agent.");
    } else {
      reconnectTimer ??= setTimeout(() => disconnect("Lost connection to Browser Agent."), 8000);
    }
  };
}
