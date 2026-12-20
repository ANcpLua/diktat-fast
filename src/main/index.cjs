'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, clipboard, safeStorage, shell, session, systemPreferences, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');

const { Store } = require('../core/storage.cjs');
const { Gemini, recordingEstimate } = require('../core/gemini.cjs');
const { Lexicon, applyLexicon } = require('../core/lexicon.cjs');
const { validGeminiKey } = require('../core/credentials.cjs');
const { DiagnosticLog, setupReport } = require('../core/diagnostics.cjs');
const { TrialGuard } = require('../guards/trial-guard.cjs');
const { LiveManager } = require('../live/manager.cjs');
const { MacInsertion, startsAtLogin } = require('../macos/integration.cjs');
const { TextDestination } = require('../macos/destination.cjs');
const { LocalBridge } = require('../bridge/server.cjs');
const { registerIpcHandlers } = require('./ipc.cjs');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const RENDERER_DIR = path.join(APP_ROOT, 'src', 'renderer');
const UI_HTML = path.join(RENDERER_DIR, 'app', 'index.html');
const HUD_HTML = path.join(RENDERER_DIR, 'hud', 'hud.html');
const uiURL = pathToFileURL(UI_HTML).href;
const hudURL = pathToFileURL(HUD_HTML).href;
const SHORTCUT = 'Alt+Space';

app.setName('Diktat Fast');
app.setPath(
  'userData',
  process.env.DIKTAT_USER_DATA ? path.resolve(process.env.DIKTAT_USER_DATA) : path.join(app.getPath('appData'), 'Diktat Fast'),
);

const loginArgs = () => (app.isPackaged ? [] : [APP_ROOT]);
const keyFile = () => path.join(app.getPath('userData'), 'gemini-key.enc');

let live, hud, targetTimer, destination;
let bridge, diagnostics, microphoneName = 'Saved microphone', connectionCheck, checkingConnection;
let win, tray, store, lexicon, api, guard, insertion;
let key = '', activeRecording = null, quitRequested = false, shortcutOK = false, pasteShortcutOK = false, loginEnabled = false;

const submitRequests = new Set();
const submittedRecordings = new Set();
const submitBlocked = new Set();
const busy = new Set();
const insertionTargets = new Map();
const controls = {
  phase: 'Ready',
  text: '',
  detail: 'Microphone off. Click Start when you are ready.',
  captureReady: false,
  paused: false,
  level: 0,
};

function fingerprint(...parts) {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(Buffer.isBuffer(part) ? part : JSON.stringify(part));
  return hash.digest('hex');
}

function notify() {
  if (win && !win.isDestroyed()) win.webContents.send('updated');
  publishControls();
}

function lastText() {
  const r = store.list().find(item => item.polished || item.edited || item.normalized || item.transcript);
  return r ? r.polished || r.edited || r.normalized || r.transcript : '';
}

function controlSnapshot() {
  const target = activeRecording ? insertionTargets.get(activeRecording) : destination?.recent;
  return {
    ...controls,
    recording: Boolean(activeRecording),
    autoInsert: store.settings.autoInsert,
    sendApp: insertion?.sendApp(target) || '',
    destinationReady: activeRecording ? insertionTargets.has(activeRecording) : destination?.ready(),
    canCopy: !activeRecording && !live.active && controls.phase === 'Ready' && Boolean(lastText()),
    language: store.settings.language === 'auto' ? 'DE + EN · Automatic' : store.settings.language === 'de' ? 'German' : 'English',
    liveMode: store.settings.liveMode,
  };
}

function bridgeStatus() {
  return {
    version: app.getVersion(),
    phase: controls.phase,
    recording: Boolean(activeRecording),
    paused: controls.paused,
    bridgeReady: Boolean(bridge?.ready),
    keyConnected: Boolean(key),
    microphonePermission: systemPreferences.getMediaAccessStatus('microphone'),
    microphone: microphoneName,
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    startAtLogin: loginEnabled,
    destinationReady: Boolean(controlSnapshot().destinationReady),
    cloudPaused: guard.snapshot().paused,
    coolingDown: Date.now() < guard.snapshot().pauseUntil,
    connectionCheck,
    submitPolicy: 'Separate user button per recording; bridge controls never submit.',
  };
}

async function checkConnection() {
  if (checkingConnection) return checkingConnection;
  if (connectionCheck && Date.now() - Date.parse(connectionCheck.checkedAt) < 60000) return connectionCheck;
  checkingConnection = (async () => {
    const checkedAt = new Date().toISOString();
    try {
      await api.verifyKey();
      connectionCheck = { state: 'ok', checkedAt, message: 'Gemini accepted the saved key. No audio was recorded or sent.' };
    } catch (error) {
      connectionCheck = {
        state: 'needs_attention',
        checkedAt,
        message: key
          ? 'Could not verify Gemini. Check internet access and Gemini Settings.'
          : 'No Gemini key is connected. Open Settings to restore it.',
        ...(Number.isInteger(error.status) ? { httpStatus: error.status } : {}),
      };
    }
    diagnostics.event('GEMINI_AUTH_CHECK', connectionCheck.state === 'ok' ? 'ok' : 'failed');
    return connectionCheck;
  })();
  try {
    return await checkingConnection;
  } finally {
    checkingConnection = null;
  }
}

function publishControls() {
  if (hud && !hud.isDestroyed()) hud.webContents.send('hud-update', controlSnapshot());
}

function updateControls(patch) {
  if (patch.phase && patch.phase !== controls.phase) {
    diagnostics?.event('PHASE_' + patch.phase.toUpperCase().replace(/[^A-Z]/g, '_'), 'info');
  }
  Object.assign(controls, patch);
  publishControls();
  if (tray) trayMenu();
  if (hud && !hud.isDestroyed() && store.settings.voiceControls && !hud.isVisible()) hud.showInactive();
}

function showHUD(text, phase = 'Listening') {
  if (phase === 'Saved draft') {
    updateControls({ text, phase: 'Ready', paused: false, captureReady: false, level: 0, detail: 'Saved. Review your words, then Copy. Microphone off.' });
  } else {
    updateControls({
      text,
      phase,
      detail:
        phase === 'Finishing'
          ? 'Saving your draft. Microphone stopping…'
          : phase === 'Connecting…'
            ? 'Connecting to Gemini…'
            : 'Speak naturally. Live words may change.',
    });
  }
}

function showControls() {
  store.saveSettings({ voiceControls: true });
  hud.showInactive();
  publishControls();
  notify();
}

function dispatchControl(command) {
  if (command === 'show') { showControls(); return; }
  if (command === 'hide') { store.saveSettings({ voiceControls: false }); hud.hide(); notify(); return; }
  if (command === 'open') { win.show(); win.focus(); return; }
  if (command === 'stop-send') {
    if (!activeRecording || controls.phase === 'Finishing' || !store.settings.autoInsert || !insertion?.sendApp(insertionTargets.get(activeRecording))) return;
    submitRequests.add(activeRecording);
    diagnostics.event('USER_CHOSE_SEND', 'info');
    command = 'stop';
  }
  if (command === 'insert') {
    if (controlSnapshot().canCopy && store.settings.autoInsert) insertLastSavedWords();
    return;
  }
  if (command === 'copy') {
    if (!controlSnapshot().canCopy) return;
    clipboard.writeText(lastText());
    updateControls({ detail: 'Copied. Paste with Command + V.' });
    return;
  }
  if (command === 'start' && !activeRecording && !live.active && controls.phase === 'Ready') {
    prepareTextField();
    updateControls({ phase: 'Starting', text: '', detail: 'Opening your microphone…', captureReady: false });
  } else if (command === 'pause' && activeRecording && controls.captureReady && !controls.paused) {
    updateControls({ phase: 'Pausing', detail: 'Pausing your microphone…', captureReady: false });
  } else if (command === 'resume' && activeRecording && controls.paused) {
    updateControls({ phase: 'Resuming', detail: 'Resuming this draft…', captureReady: false });
  } else if (command === 'stop' && (activeRecording || controls.phase === 'Starting')) {
    updateControls({ phase: 'Finishing', detail: 'Stopping and saving…', captureReady: false });
  } else {
    return;
  }
  win.webContents.send('voice-control', command);
}

function snapshot() {
  return {
    ...store.snapshot(),
    lexicon: lexicon.snapshot(),
    keyConnected: Boolean(key),
    shortcutOK,
    pasteShortcutOK,
    activeRecording,
    dataPath: store.root,
    platform: process.platform,
    cloudSafety: guard.snapshot(),
    integration: {
      nativeReady: Boolean(insertion),
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      startAtLogin: loginEnabled,
      bridgeReady: Boolean(bridge?.ready),
    },
  };
}

function clearTarget(id) {
  insertion?.dispose(insertionTargets.get(id));
  insertionTargets.delete(id);
  submitRequests.delete(id);
  submittedRecordings.delete(id);
  submitBlocked.delete(id);
}

function rememberTextField() {
  if (!insertion || !store.settings.autoInsert || activeRecording || live.active) return;
  try { destination.observe(); } catch { destination.dispose(); }
  publishControls();
}

function prepareTextField() {
  if (store.settings.autoInsert) {
    try { destination.prepare(); } catch { destination.cancel(); }
  }
}

function captureTextField(id) {
  if (!insertion || !store.settings.autoInsert) return;
  try {
    const target = destination.takePrepared();
    if (target) insertionTargets.set(id, target);
  } catch {
    destination.cancel();
  }
}

async function insertSavedWords(id, text) {
  if (!store.settings.autoInsert || !text) return false;
  clipboard.writeText(text);
  try {
    const target = insertionTargets.get(id);
    const wantsSend = submitRequests.delete(id);
    const before = wantsSend && target?.element ? insertion.stringAttr(target.element, 'AXValue') : undefined;
    hud?.blur();
    const inserted = Boolean(await insertion?.pasteFromControls(target, text, clipboard));
    diagnostics.event('TEXT_INSERTION', inserted ? 'ok' : 'blocked', text.length);
    if (inserted && wantsSend) {
      const submitted = await insertion.submitVerified(target, text, before);
      diagnostics.event('EXPLICIT_SUBMIT', submitted ? 'ok' : 'blocked');
      if (submitted) submittedRecordings.add(id);
      else submitBlocked.add(id);
    }
    return inserted;
  } catch {
    return false;
  }
}

async function insertLastSavedWords() {
  const text = lastText();
  if (!text) return;
  let target;
  try {
    target = destination.takeCurrent();
    clipboard.writeText(text);
    hud?.blur();
    const inserted = Boolean(await insertion?.pasteFromControls(target, text, clipboard));
    updateControls({
      detail: inserted
        ? 'Inserted into your text field. Review, then press Send yourself.'
        : 'Words copied. Click your text box, then Insert saved words. Command + V also works.',
    });
  } catch {
    updateControls({ detail: 'Words copied. Click your text box and press Command + V.' });
  } finally {
    insertion?.dispose(target);
  }
}

function trayMenu() {
  const phase = controls.phase === 'Connecting…' ? 'Connecting' : controls.phase;
  tray.setTitle(`Diktat Fast · ${phase}`);
  tray.setToolTip(`Diktat Fast — ${phase}`);
  const ready = phase === 'Ready';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Diktat Fast — ${phase}`, enabled: false },
    {
      label: ready ? 'Start dictation' : controls.paused ? 'Resume dictation' : 'Pause dictation',
      enabled: ready || Boolean(activeRecording && controls.captureReady),
      click: () => dispatchControl(ready ? 'start' : controls.paused ? 'resume' : 'pause'),
    },
    { label: store.settings.autoInsert ? 'Stop & Insert' : 'Stop & Save', enabled: Boolean(activeRecording), click: () => dispatchControl('stop') },
    { label: 'Copy last saved text', enabled: controlSnapshot().canCopy, click: () => dispatchControl('copy') },
    { type: 'separator' },
    { label: 'Show large voice controls', click: showControls },
    { label: 'Open Diktat Fast', click: () => { win.show(); win.focus(); } },
    { type: 'separator' },
    { label: 'Quit Diktat Fast', click: () => app.quit() },
  ]));
}

function effectiveSettings(recording) {
  const context = recording.context || lexicon.context();
  return {
    language: store.settings.language,
    transcriptionMode: store.settings.transcriptionMode,
    vocabulary: [...new Set([...context.entries.map(e => e.word), ...store.settings.vocabulary])].slice(0, 100),
  };
}

async function transcribe(id) {
  if (busy.has(id)) throw new Error('This recording is already being processed.');
  try {
    if (!key) throw new Error('Connect Gemini in Settings. Your audio is saved locally.');
    const r = store.read(id);
    if (r.status === 'recording') throw new Error('Stop this recording first.');
    if (!Number.isFinite(r.duration) || r.duration <= 0 || r.duration > 600) {
      throw new Error('Cloud transcription needs a recording of at most 10 minutes. Your audio is saved for export.');
    }
    if (!r.bytes) throw new Error('There is no audio to transcribe.');
    const audioPath = store.audioPath(id);
    if (fs.statSync(audioPath).size > 32 * 1024 * 1024) {
      throw new Error('Cloud recordings are limited to 32 MB. Your audio is saved.');
    }
    const signature = fingerprint(fs.readFileSync(audioPath), effectiveSettings(r));
    if (r.transcript && r.transcriptionSignature === signature) return r;
    return await guard.run('transcription', id, recordingEstimate(r.duration), async usageId => {
      busy.add(id);
      store.update(id, { status: 'transcribing', error: '' });
      notify();
      try {
        const result = await api.transcribe(store.audioPath(id), r.mimeType, effectiveSettings(r));
        const contextual = applyLexicon(result.text, (r.context || lexicon.context()).entries);
        const versions = [...(r.versions || [])];
        if (r.transcript || r.edited || r.polished) {
          versions.push({ savedAt: new Date().toISOString(), transcript: r.transcript, edited: r.edited, polished: r.polished });
        }
        const out = store.update(id, {
          status: 'ready',
          transcript: result.text,
          normalized: contextual.text,
          changes: contextual.changes,
          polished: '',
          edited: '',
          error: '',
          needsReview: false,
          title: contextual.text.slice(0, 70),
          versions,
          transcriptionSignature: signature,
        });
        const u = result.usage;
        const input = u?.total_input_tokens ?? u?.input_tokens;
        const output = u?.total_output_tokens ?? u?.output_tokens;
        if (Number.isFinite(input) && Number.isFinite(output)) store.settle(usageId, (input * 2 + output * 12) / 1e6, u);
        if (store.settings.autoCopy) clipboard.writeText(contextual.text);
        let inserted = false;
        if (store.settings.autoInsert && insertionTargets.has(id)) {
          try { inserted = await insertSavedWords(id, contextual.text); }
          catch { /* The transcript is already saved; clipboard remains available. */ }
        }
        const submitted = submittedRecordings.has(id);
        if (submitted) updateControls({ detail: 'Inserted and pressed Send / Run as requested. Check the destination app.' });
        return { ...out, delivery: submitted ? 'submitted' : inserted ? 'inserted' : store.settings.autoCopy ? 'copied' : 'saved' };
      } catch (error) {
        store.update(id, { status: 'saved', error: error.message });
        throw error;
      } finally {
        busy.delete(id);
        notify();
      }
    });
  } finally {
    clearTarget(id);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
  app.whenReady().then(async () => {
    store = new Store(app.getPath('userData'));
    lexicon = new Lexicon(store.root);
    diagnostics = new DiagnosticLog(store.root);
    diagnostics.event('APP_STARTED', 'ok');
    guard = new TrialGuard(store);
    live = new LiveManager({
      store,
      guard,
      getKey: () => key,
      settings: effectiveSettings,
      publish: data => {
        win?.webContents.send('live-update', data);
        if (data.kind === 'preview') updateControls({ text: data.text });
        else if (data.kind === 'failure') updateControls({ detail: data.message });
        else if (data.status === 'connection-ready' && !controls.paused && controls.phase !== 'Finishing') {
          updateControls({ detail: 'Connected. Speak naturally; live words may change.' });
        } else if (data.status === 'release') {
          updateControls({ phase: 'Finishing', captureReady: false, detail: 'Microphone off. Finishing your live draft…', level: 0 });
        }
      },
    });
    try { insertion = new MacInsertion(); } catch { insertion = null; }
    destination = new TextDestination(insertion);
    targetTimer = setInterval(rememberTextField, 250);
    loginEnabled = startsAtLogin(process.execPath, loginArgs());
    if (fs.existsSync(keyFile()) && safeStorage.isEncryptionAvailable()) {
      try {
        const candidate = safeStorage.decryptString(fs.readFileSync(keyFile()));
        key = validGeminiKey(candidate) ? candidate.trim() : '';
      } catch {
        key = '';
      }
    }
    api = new Gemini(() => key);
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) =>
      callback(contents === win?.webContents && contents.getURL().split('#')[0] === uiURL && permission === 'media'),
    );
    session.defaultSession.setPermissionCheckHandler((contents, permission) =>
      contents === win?.webContents && contents.getURL().split('#')[0] === uiURL && permission === 'media',
    );

    win = new BrowserWindow({
      width: 1230,
      height: 820,
      minWidth: 940,
      minHeight: 650,
      title: 'Diktat Fast',
      titleBarStyle: 'hiddenInset',
      backgroundColor: '#f6f5f1',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    const area = screen.getPrimaryDisplay().workArea;
    hud = new BrowserWindow({
      width: 440,
      height: 530,
      x: area.x + area.width - 460,
      y: area.y + area.height - 550,
      title: 'Diktat Fast — voice controls',
      type: 'panel',
      frame: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      resizable: false,
      backgroundColor: '#14251f',
      webPreferences: {
        preload: path.join(RENDERER_DIR, 'hud', 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    registerIpcHandlers({
      appRoot: APP_ROOT,
      uiURL,
      win,
      hud,
      store,
      lexicon,
      api,
      guard,
      live,
      destination,
      controls,
      busy,
      submittedRecordings,
      submitBlocked,
      keyFile,
      loginArgs,
      fingerprint,
      snapshot,
      bridgeStatus,
      checkConnection,
      showControls,
      publishControls,
      updateControls,
      showHUD,
      trayMenu,
      notify,
      prepareTextField,
      captureTextField,
      clearTarget,
      insertSavedWords,
      transcribe,
      getKey: () => key,
      setKey: value => { key = value; },
      setConnectionCheck: value => { connectionCheck = value; },
      setMicrophoneName: value => { microphoneName = value; },
      getActiveRecording: () => activeRecording,
      setActiveRecording: value => { activeRecording = value; },
      isQuitRequested: () => quitRequested,
      getLoginEnabled: () => loginEnabled,
      setLoginEnabled: value => { loginEnabled = value; },
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\/(github\.com|ai\.google\.dev|openwhispr\.com|aistudio\.google\.com)\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => { if (url !== uiURL) event.preventDefault(); });
    win.on('close', event => { if (!quitRequested) { event.preventDefault(); win.hide(); } });
    win.once('ready-to-show', () => { if (!process.argv.includes('--background')) win.show(); });
    win.on('focus', () => notify());
    win.loadFile(UI_HTML);

    hud.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    hud.webContents.on('will-navigate', (event, url) => { if (url !== hudURL) event.preventDefault(); });
    hud.on('close', event => { if (!quitRequested) { event.preventDefault(); dispatchControl('hide'); } });
    for (const [name, fn] of [
      ['hud:snapshot', controlSnapshot],
      ['hud:command', command => {
        if (!['start', 'pause', 'resume', 'stop', 'stop-send', 'copy', 'insert', 'open', 'hide'].includes(command)) {
          throw new Error('Unknown control.');
        }
        dispatchControl(command);
        return true;
      }],
    ]) {
      ipcMain.handle(name, (event, ...args) => {
        if (event.sender !== hud.webContents || event.senderFrame?.url !== hudURL) throw new Error('Unknown voice control window.');
        return fn(...args);
      });
    }
    hud.once('ready-to-show', () => {
      controls.text = lastText();
      publishControls();
      if (store.settings.voiceControls) hud.showInactive();
    });
    hud.loadFile(HUD_HTML);

    tray = new Tray(nativeImage.createEmpty());
    trayMenu();
    bridge = new LocalBridge(store.root, {
      status: bridgeStatus,
      doctor: () => setupReport(bridgeStatus()),
      check: checkConnection,
      logs: () => diagnostics.recent(),
      last: () => ({ text: lastText(), needsReview: true }),
      control: command => { dispatchControl(command); return bridgeStatus(); },
    }, diagnostics);
    try { await bridge.start(); } catch { diagnostics.event('LOCAL_BRIDGE', 'failed'); }
    notify();

    shortcutOK = globalShortcut.register(SHORTCUT, () => {
      if (!activeRecording && !live.active) prepareTextField();
      win.webContents.send('toggle-recording');
    });
    pasteShortcutOK = globalShortcut.register('Alt+Shift+C', () => {
      if (activeRecording || live.active) return;
      if (lastText()) dispatchControl('copy');
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Diktat Fast', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] },
      { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { label: 'Show Diktat Fast', click: () => { win.show(); win.focus(); } }] },
    ]));
  });

  app.on('activate', () => { if (win) win.show(); });
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => {
    quitRequested = true;
    if (activeRecording) {
      event.preventDefault();
      win.webContents.send('save-before-quit');
    }
  });
  app.on('will-quit', () => {
    bridge?.close();
    clearInterval(targetTimer);
    destination?.dispose();
    for (const id of insertionTargets.keys()) clearTarget(id);
    globalShortcut.unregisterAll();
  });
}
