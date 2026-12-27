const PARAMS = new URLSearchParams(location.search);
const VIEW = (v => ['bar', 'panel', 'setup', 'settings'].includes(v) ? v : 'panel')(PARAMS.get('view'));
const IN_PANEL = VIEW === 'panel' || PARAMS.get('from') === 'panel';
const CARD_BUTTONS = ['#deny', '#allow', '#retry', '#dismiss'];

let settings = null;
let taskId = null, es = null, running = false, lastTask = '', approvalsUnsupported = false, bootFailed = false;
let rec = null, micStarting = false, transcribing = false;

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
const clearCurrent = () => $('#steps .current')?.classList.remove('current');
const errorText = t => String(t ?? '').trim() || 'Something went wrong';

function openSheet() {
  show('#sheet');
  $('#bar').classList.add('expanded');
}

function showCard(kind, title, text, ids) {
  $('#card').dataset.kind = kind;
  $('#card-title').textContent = title;
  $('#card-text').textContent = kind === 'error' ? errorText(text) : text;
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
  try {
    ({ task_id: taskId } = await startBrowserTask(task));
  } catch (err) {
    running = false;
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

function showVoiceState(state = '') {
  const recording = state === 'Listening';
  const mic = $('#mic');
  show('#prompt', !state);
  show('#voice-feedback', !!state);
  show('#voice-waveform', recording);
  $('#voice-status').textContent = state;
  mic.classList.toggle('recording', recording);
  mic.classList.toggle('busy', state === 'Transcribing');
  mic.disabled = state === 'Transcribing';
  mic.title = recording ? 'Stop recording' : 'Speak';
  mic.setAttribute('aria-label', mic.title);
}

function drawWaveform(recording, analyser) {
  const canvas = $('#voice-waveform');
  const painter = canvas.getContext('2d');
  if (!painter) return;
  const samples = new Uint8Array(analyser.fftSize);
  const bars = 30;
  const step = canvas.width / bars;
  const samplesPerBar = Math.floor(samples.length / bars);
  painter.fillStyle = getComputedStyle(canvas).getPropertyValue('--ice').trim();
  function draw() {
    analyser.getByteTimeDomainData(samples);
    painter.clearRect(0, 0, canvas.width, canvas.height);
    for (let bar = 0; bar < bars; bar++) {
      let peak = 0;
      for (let i = bar * samplesPerBar; i < (bar + 1) * samplesPerBar; i++) {
        peak = Math.max(peak, Math.abs(samples[i] - 128));
      }
      const height = Math.min(canvas.height, 2 + peak * 0.6);
      painter.fillRect(bar * step, (canvas.height - height) / 2, Math.max(1, step - 4), height);
    }
    recording.frame = requestAnimationFrame(draw);
  }
  draw();
}

async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let ctx;
  try {
    ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    node.onaudioprocess = e => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(analyser);
    source.connect(node);
    node.connect(ctx.destination);
    rec = { stream, ctx, chunks };
    showVoiceState('Listening');
    drawWaveform(rec, analyser);
  } catch (error) {
    if (rec) cancelAnimationFrame(rec.frame);
    rec = null;
    stream.getTracks().forEach(track => track.stop());
    ctx?.close().catch(() => {});
    showVoiceState();
    throw error;
  }
}

function stopRecording(cancel = false) {
  const { stream, ctx, chunks, frame } = rec;
  rec = null;
  cancelAnimationFrame(frame);
  stream.getTracks().forEach(track => track.stop());
  ctx.close().catch(() => {});
  if (!cancel) return wav(chunks, ctx.sampleRate);
}

function wav(chunks, rate) {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const view = new DataView(new ArrayBuffer(44 + length * 2));
  const text = (offset, s) => [...s].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, length * 2, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (const s of chunk) {
      view.setInt16(offset, Math.max(-1, Math.min(1, s)) * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([view], { type: 'audio/wav' });
}

async function transcribe(blob) {
  transcribing = true;
  showVoiceState('Transcribing');
  try {
    const body = new FormData();
    body.append('audio', blob, 'voice.wav');
    const res = await api('/api/voice/transcribe', { method: 'POST', body });
    const text = (res?.text || '').trim();
    if (!text) throw new Error('No speech was recognized. Try speaking again.');
    $('#prompt').value = text;
    if (!running) run(text);
  } catch (err) {
    showCard('error', 'Microphone problem', err.message, ['#dismiss']);
  } finally {
    transcribing = false;
    showVoiceState();
  }
}

on('#mic', 'click', async () => {
  if (micStarting || transcribing) return;
  if (rec) return transcribe(stopRecording());
  if (running) return;
  micStarting = true;
  try {
    if (!navigator.mediaDevices) throw new Error('Microphone is not available here.');
    await startRecording();
  } catch (err) {
    const framed = window.parent !== window;
    if (framed) window.parent.postMessage({ type: 'browser-agent:mic-denied' }, '*');
    showCard('error', 'Microphone problem', framed ? 'A tab opened to allow the microphone. Try the mic again afterwards.' : err.message, ['#dismiss']);
  } finally {
    micStarting = false;
  }
});

on('#prompt', 'keydown', e => {
  const text = e.target.value.trim();
  if (e.key === 'Enter' && !e.isComposing && text && !running) run(text);
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || $('#task').hidden) return;
  if (rec) {
    stopRecording(true);
    showVoiceState();
    $('#prompt').focus({ preventScroll: true });
  } else if (running) stop();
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
on('#gear', 'click', () => window.pywebview ? bridge('open_settings') : (location.search = IN_PANEL ? '?view=settings&from=panel' : '?view=settings'));
on('#open-setup', 'click', () => window.pywebview ? bridge('open_setup') : (location.search = '?view=setup'));

async function recheck() {
  if (running) return;
  let s;
  try { s = await api('/api/settings'); } catch { return; }
  if (bootFailed) return location.reload();
  settings = s;
  if (settings.setup_done && !$('#needs-setup').hidden) showTask();
}

function fitBar() {
  bridge('resize', Math.ceil($('#task').getBoundingClientRect().height));
}

document.addEventListener('DOMContentLoaded', async () => {
  document.body.classList.add(`view-${VIEW}`);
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
  if (VIEW === 'setup' || VIEW === 'settings') return Setup.start(VIEW);
  if (settings.setup_done) return showTask();
  if (VIEW === 'panel') return Setup.start('setup', showTask);
  show('#task');
  show('#needs-setup');
  show('#bar', false);
  bridge('open_setup');
});
