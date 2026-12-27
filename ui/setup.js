const Setup = (() => {
  const STEPS = ['ai', 'model', 'browser', 'mode', 'prefs', 'done'];
  const SETTINGS_STEPS = ['model', 'browser', 'mode', 'prefs'];
  const KIND_LABELS = { cloud: 'Cloud', local: 'On this PC', custom: 'Custom server' };
  let mode, onDone, providers = [], browsers = [], browser = null, way = null, step = 0;
  let tested = false, connDirty = false, saving = false, browsersLoaded = false;
  let modelsSeq = 0, connSeq = 0, debounce, keyUpdate = Promise.resolve(), modelUpdate = Promise.resolve();
  let modelContext = null;
  const MANUAL_MODEL = '__browser_agent_manual_model__';

  const kind = p => p.local ? 'local' : p.needs_base_url ? 'custom' : 'cloud';
  const provider = () => providers.find(p => p.id === $('#provider').value);
  const baseUrl = () => $('#base-url-row').hidden ? null : $('#base-url').value;
  const modelName = () => ($('#model').value === MANUAL_MODEL ? $('#manual-model').value : $('#model').value).trim();
  const conn = () => ({ provider: $('#provider').value, model: modelName(), base_url: baseUrl() });
  const put = async body => settings = await api('/api/settings', { method: 'PUT', body });
  const prefsBody = () => ({ shortcut: $('#shortcut').dataset.shortcut || 'ctrl+shift+space', language: $('#language').value, stt_provider: $('#stt-provider').value });
  const profilesOf = b => ['chrome', 'brave', 'edge'].includes(b?.id) ? b.profiles || [] : [];

  function status(sel, text = '', cls = '') {
    const el = $(sel);
    el.textContent = cls === 'err' ? errorText(text) : text;
    el.className = cls ? `status ${cls}` : 'status';
  }

  function option(value, label = value) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    return o;
  }

  function fill(select, items, preferred) {
    select.replaceChildren(...items.map(([value, label]) => option(value, label)));
    const values = items.map(([value]) => value);
    const pick = preferred.find(v => values.includes(v));
    if (pick !== undefined) select.value = pick;
  }

  function updateButtons() {
    if (mode === 'settings') return void ($('#save').disabled = saving || (connDirty && !tested));
    const s = STEPS[step];
    $('#back').disabled = saving;
    $('#next').disabled = saving || (s === 'ai' && !way) || (s === 'model' && !tested) || (s === 'browser' && !browser);
  }

  function connChanged() {
    connSeq++;
    tested = false;
    connDirty = true;
    status('#test-status');
    updateButtons();
  }

  function fillProviders() {
    const sel = $('#provider');
    const options = list => list.map(p => option(p.id, p.label));
    if (mode === 'settings') {
      sel.replaceChildren(...Object.entries(KIND_LABELS).map(([k, label]) => {
        const group = document.createElement('optgroup');
        group.label = label;
        group.append(...options(providers.filter(p => kind(p) === k)));
        return group;
      }).filter(group => group.children.length));
    } else {
      sel.replaceChildren(...options(providers.filter(p => kind(p) === way)));
    }
    if ([...sel.options].some(o => o.value === settings.provider)) sel.value = settings.provider;
    onProviderChange();
  }

  function onProviderChange() {
    const p = provider();
    connChanged();
    if (!p) return $('#model').replaceChildren();
    $('#base-url-row').hidden = !(p.needs_base_url || p.local);
    $('#base-url').value = p.id === settings.provider && settings.base_url ? settings.base_url : p.default_base_url || '';
    $('#key-row').hidden = !p.needs_key;
    $('#manual-model-row').hidden = true;
    $('#manual-model').value = '';
    showKey(false);
    $('#key').value = '';
    $('#key').placeholder = settings.keys?.[p.id] ? 'Saved - leave blank to keep' : 'Paste your key';
    loadModels();
  }

  function loadModels() {
    modelUpdate = fetchModels();
    return modelUpdate;
  }

  async function fetchModels() {
    const p = provider(), url = baseUrl(), seq = ++modelsSeq;
    if (!p) return;
    const context = JSON.stringify([p.id, url || '']);
    const savedContext = JSON.stringify([settings.provider, url === null ? '' : settings.base_url || (p.id === settings.provider ? p.default_base_url || '' : '')]);
    const previousModel = context === modelContext ? $('#model').value : '';
    if (context !== modelContext) {
      $('#manual-model').value = '';
      $('#manual-model-row').hidden = true;
    }
    modelContext = context;
    const retainedModel = previousModel === MANUAL_MODEL ? '' : previousModel || (context === savedContext ? settings.model : '');
    if (!previousModel) $('#model').replaceChildren();
    if (!previousModel && retainedModel) fill($('#model'), [[retainedModel, retainedModel]], [retainedModel]);
    if (p.needs_key && !settings.keys?.[p.id]) {
      const options = p.default_model ? [[p.default_model, p.default_model]] : [];
      if (p.id === 'custom') options.push([MANUAL_MODEL, 'Enter model name']);
      fill($('#model'), options, [previousModel, retainedModel, p.default_model]);
      $('#manual-model-row').hidden = $('#model').value !== MANUAL_MODEL;
      return;
    }
    let res;
    try {
      res = await api(`/api/models?provider=${encodeURIComponent(p.id)}` + (url === null ? '' : `&base_url=${encodeURIComponent(url)}`));
    } catch (e) {
      res = { error: e.message };
    }
    if (seq !== modelsSeq) return;
    let models = res?.models || [];
    if (res?.error || !models.length) {
      status('#test-status', res?.error || 'No models found', 'err');
      const retained = retainedModel || p.default_model;
      if (retained) models = [retained];
    }
    if (retainedModel && !models.includes(retainedModel)) models.unshift(retainedModel);
    const options = models.map(m => [m, m]);
    if (p.id === 'custom') options.push([MANUAL_MODEL, 'Enter model name']);
    fill($('#model'), options, [previousModel === MANUAL_MODEL ? MANUAL_MODEL : retainedModel, p.default_model]);
    $('#manual-model-row').hidden = $('#model').value !== MANUAL_MODEL;
    if (previousModel && $('#model').value !== previousModel) connChanged();
    if (res?.error) status('#test-status', res.error, 'err');
  }

  async function test() {
    const btn = $('#test');
    btn.disabled = true;
    status('#test-status', 'Testing...');
    clearTimeout(debounce);
    try { await keyUpdate; await loadModels(); await modelUpdate; } catch (error) {
      btn.disabled = false;
      status('#test-status', error.message, 'err');
      return;
    }
    const seq = connSeq, key = $('#key').value;
    if (!modelName()) {
      btn.disabled = false;
      tested = false;
      if (!$('#test-status').classList.contains('err')) status('#test-status', 'Select a model before testing.', 'err');
      updateButtons();
      return;
    }
    btn.disabled = true;
    status('#test-status', 'Testing...');
    let ok = false, message;
    try {
      const res = await api('/api/providers/test', { method: 'POST', body: { ...conn(), ...(key ? { key } : {}) } });
      ok = !!res?.ok;
      message = res?.error || 'Connection failed';
    } catch (e) {
      message = e.message;
    }
    btn.disabled = false;
    if (seq !== connSeq) return;
    tested = ok;
    status('#test-status', ok ? 'Connected' : message, ok ? 'ok' : 'err');
    updateButtons();
  }

  async function saveKey() {
    const key = $('#key').value.trim(), id = $('#provider').value;
    if (!key) { $('#key').value = ''; return; }
    await api(`/api/keys/${encodeURIComponent(id)}`, { method: 'PUT', body: { key } });
    settings.keys = { ...settings.keys, [id]: true };
    showKey(false);
    $('#key').value = '';
    $('#key').placeholder = 'Saved - leave blank to keep';
  }

  async function loadBrowsers(refresh) {
    const btn = $('#detect');
    btn.disabled = true;
    status('#browser-status', 'Detecting...');
    try {
      browsers = await api('/api/browsers' + (refresh ? '?refresh=1' : '')) || [];
      renderBrowsers();
    } catch (e) {
      status('#browser-status', e.message, 'err');
    }
    btn.disabled = false;
  }

  function renderBrowsers() {
    $('#browsers').replaceChildren(...browsers.map(b => {
      const btn = document.createElement('button'), name = document.createElement('strong'), note = document.createElement('small');
      btn.type = 'button';
      btn.className = b.supported ? 'option' : 'option disabled';
      btn.dataset.id = b.id;
      btn.disabled = !b.supported;
      btn.onclick = () => selectBrowser(b);
      name.textContent = b.name + (['opera', 'vivaldi'].includes(b.id) ? ' (untested)' : '');
      note.textContent = b.supported ? b.path : 'Not supported';
      btn.append(name, note);
      return btn;
    }));
    const supported = browsers.filter(b => b.supported);
    const message = !browsers.length ? 'No browsers found' : !supported.length ? 'No supported browser found' : '';
    status('#browser-status', message, message && 'err');
    selectBrowser(supported.find(b => b.id === settings.browser_id) || supported[0] || null);
  }

  function selectBrowser(b) {
    browser = b;
    [...$('#browsers').children].forEach((el, i) => el.classList.toggle('selected', browsers[i] === b));
    const profiles = profilesOf(b);
    $('#profile-row').hidden = !profiles.length;
    fill($('#profile'), [['', 'Fresh session'], ...profiles.map(p => [p.id, p.name])], [b?.id === settings.browser_id ? settings.profile || '' : '']);
    updateBrowserNote();
    updateButtons();
  }

  function updateBrowserNote() {
    const selected = $('#profile').value;
    status('#browser-note', !browser ? '' : selected ? `Close ${browser.name} before running a task` : 'Fresh session - no saved logins');
  }

  function browserBody() {
    if (!browser) return { browser_id: settings.browser_id, profile: settings.profile };
    return { browser_id: browser.id, profile: profilesOf(browser).length ? $('#profile').value : null };
  }

  async function run(fn) {
    saving = true;
    status('#foot-status');
    updateButtons();
    try {
      await fn();
      return true;
    } catch (e) {
      status('#foot-status', e.message, 'err');
      return false;
    } finally {
      saving = false;
      updateButtons();
    }
  }

  const saves = {
    model: async () => { await saveKey(); await put(conn()); },
    browser: () => put(browserBody()),
    mode: () => put({ headless: $('#headless').checked }),
    prefs: async () => {
      await saveSttKey();
      await put(prefsBody());
    },
  };

  function selectWay(k) {
    if (k !== way) {
      way = k;
      fillProviders();
    }
    document.querySelectorAll('.way').forEach(b => b.classList.toggle('selected', b.dataset.kind === k));
  }

  function show(i) {
    step = i;
    const s = STEPS[i];
    document.querySelectorAll('#setup .step').forEach(el => el.hidden = el.dataset.step !== s);
    $('#pips').querySelectorAll('i').forEach((pip, j) => pip.classList.toggle('on', j <= i));
    $('#back').hidden = s === 'ai' || s === 'done';
    $('#next').textContent = s === 'done' ? 'Start' : 'Continue';
    status('#foot-status');
    updateButtons();
    if (s === 'browser' && !browsersLoaded) {
      browsersLoaded = true;
      loadBrowsers(false);
    }
  }

  async function finish() {
    if (!await run(() => put({ setup_done: true }))) return;
    if (onDone) {
      $('#setup').hidden = true;
      onDone();
    } else if (window.pywebview?.api?.finish_setup) {
      try { await window.pywebview.api.finish_setup(); }
      catch (error) { status('#foot-status', error.message || 'Could not open the bar', 'err'); }
    } else if (VIEW === 'setup') {
      status('#foot-status', 'Desktop connection is not ready. Try again.', 'err');
    }
    else location.search = '?view=panel';
  }

  async function next() {
    const s = STEPS[step];
    if (s === 'done') return finish();
    if (await run(saves[s] || (() => {}))) show(step + 1);
  }

  function updateSttKey() {
    const providerId = $('#stt-provider').value;
    $('#stt-key').value = '';
    $('#stt-key-row').hidden = !['openai', 'gemini'].includes(providerId) || !!settings.keys?.[providerId];
  }

  async function saveSttKey() {
    const providerId = $('#stt-provider').value;
    if (!['openai', 'gemini'].includes(providerId)) return;
    const key = $('#stt-key').value.trim();
    if (settings.keys?.[providerId]) return;
    if (!key) throw new Error('Enter an API key for the speech-to-text provider.');
    await api(`/api/keys/${providerId}`, { method: 'PUT', body: { key } });
    settings.keys = { ...settings.keys, [providerId]: true };
    updateSttKey();
  }

  async function saveAll() {
    const saved = await run(async () => {
      await saveKey();
      await saveSttKey();
      await put({
        ...conn(),
        ...browserBody(),
        headless: $('#headless').checked,
        ...prefsBody(),
      });
      connDirty = false;
    });
    if (!saved) return;
    if (IN_PANEL) return void (location.search = '?view=panel');
    status('#foot-status', 'Saved', 'ok');
  }

  function showKey(visible) {
    $('#key').type = visible ? 'text' : 'password';
    const toggle = $('#toggle-key');
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.title = visible ? 'Hide API key' : 'Show API key';
  }

  function displayShortcut(shortcut) {
    const input = $('#shortcut');
    input.dataset.shortcut = shortcut;
    input.value = shortcut.split('+').map(part => ({
      ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', windows: 'Win', space: 'Space'
    })[part] || part.toUpperCase()).join(' + ');
  }

  function captureShortcut(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      displayShortcut($('#shortcut').dataset.shortcut);
      $('#shortcut').blur();
      return;
    }
    const modifiers = [];
    if (event.ctrlKey) modifiers.push('ctrl');
    if (event.shiftKey) modifiers.push('shift');
    if (event.altKey) modifiers.push('alt');
    if (event.metaKey) modifiers.push('windows');
    let key = '';
    if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3).toLowerCase();
    else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
    else if (/^F([1-9]|1[0-2])$/.test(event.code)) key = event.code.toLowerCase();
    else if (event.code === 'Space') key = 'space';
    if (!modifiers.length || !key) return;
    displayShortcut([...modifiers, key].join('+'));
    $('#shortcut').blur();
  }

  function bind() {
    document.querySelectorAll('.way').forEach(b => b.onclick = () => { selectWay(b.dataset.kind); show(1); });
    $('#reset-microphone').onclick = async () => {
      const button = $('#reset-microphone');
      button.disabled = true;
      status('#microphone-status', 'Resetting permission...');
      try {
        if (IN_PANEL) {
          window.parent.postMessage({ type: 'browser-agent:mic-settings' }, '*');
          status('#microphone-status', 'Use the microphone tab to update access.');
        } else if (window.pywebview?.api?.reset_microphone_permission) {
          await window.pywebview.api.reset_microphone_permission();
          status('#microphone-status', 'Permission reset. Try the microphone again.');
        } else {
          throw new Error('Desktop connection is not ready.');
        }
      } catch (error) {
        status('#microphone-status', error.message || 'Could not reset microphone permission.', 'err');
      } finally {
        button.disabled = false;
      }
    };
    $('#microphone-settings').hidden = IN_PANEL;
    $('#microphone-settings').onclick = async () => {
      try {
        if (!window.pywebview?.api?.open_microphone_settings) throw new Error('Desktop connection is not ready.');
        await window.pywebview.api.open_microphone_settings();
      } catch (error) {
        status('#microphone-status', error.message, 'err');
      }
    };
    $('#shortcut').onkeydown = captureShortcut;
    $('#stt-provider').onchange = updateSttKey;
    $('#provider').onchange = onProviderChange;
    $('#base-url').oninput = () => { connChanged(); clearTimeout(debounce); debounce = setTimeout(loadModels, 400); };
    $('#key').oninput = $('#manual-model').oninput = connChanged;
    $('#model').onchange = () => {
      $('#manual-model-row').hidden = $('#model').value !== MANUAL_MODEL;
      connChanged();
      if (!$('#manual-model-row').hidden) $('#manual-model').focus();
    };
    $('#toggle-key').onclick = () => showKey($('#key').type === 'password');
    $('#key-row').onfocusout = null;
    $('#key-row').addEventListener('focusout', async (event) => {
      if ($('#key-row').contains(event.relatedTarget)) return;
      showKey(false);
      if (!$('#key').value.trim() || event.relatedTarget === $('#provider')) { keyUpdate = Promise.resolve(); return; }
      keyUpdate = (async () => { await saveKey(); await loadModels(); })();
      try { await keyUpdate; } catch (e) { status('#test-status', e.message, 'err'); }
    });
    $('#test').onclick = test;
    $('#detect').onclick = () => loadBrowsers(true);
    $('#profile').onchange = updateBrowserNote;
    $('#back').onclick = () => show(step - 1);
    $('#next').onclick = next;
    $('#save').onclick = saveAll;
  }

  async function start(m, done) {
    mode = m;
    onDone = done;
    $('#setup').hidden = false;
    $('#task').hidden = true;
    bind();
    try {
      [settings, providers] = await Promise.all([api('/api/settings'), api('/api/providers')]);
    } catch (e) {
      return status('#foot-status', e.message, 'err');
    }
    $('#headless').checked = !!settings.headless;
    displayShortcut(settings.shortcut || 'ctrl+shift+space');
    $('#shortcut').closest('label').hidden = IN_PANEL;
    $('#stt-provider').value = settings.stt_provider || 'auto';
    updateSttKey();
    const language = $('#language');
    if (settings.language) {
      if (![...language.options].some(o => o.value === settings.language)) language.append(option(settings.language));
      language.value = settings.language;
    }
    if (mode !== 'settings') {
      const current = providers.find(p => p.id === settings.provider);
      if (current) selectWay(kind(current));
      return show(0);
    }
    document.querySelectorAll('#setup .step').forEach(el => el.hidden = !SETTINGS_STEPS.includes(el.dataset.step));
    $('#pips').hidden = $('#next').hidden = true;
    $('#back').hidden = !IN_PANEL;
    $('#back').onclick = () => { location.search = '?view=panel'; };
    $('#save').hidden = false;
    fillProviders();
    connDirty = false;
    updateButtons();
    loadBrowsers(false);
  }

  return { start };
})();
