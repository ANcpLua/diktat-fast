const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, clipboard, safeStorage, dialog, shell, session, systemPreferences, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { Store, Gemini, recordingEstimate, cleanupEstimate } = require('./core.cjs');
const { Lexicon, applyLexicon, detectCorrection } = require('./lexicon.cjs');
const { TrialGuard } = require('./trial-guard.cjs');
const { LiveManager } = require('./live-manager.cjs');
const { validGeminiKey } = require('./credentials.cjs');
const { MacInsertion, setStartAtLogin, startsAtLogin } = require('./mac-integration.cjs');
const { TextDestination } = require('./text-destination.cjs');
const { DiagnosticLog, setupReport } = require('./diagnostics.cjs');
const { LocalBridge } = require('./bridge.cjs');

app.setName('Diktat Fast');
app.setPath('userData', process.env.DIKTAT_USER_DATA ? path.resolve(process.env.DIKTAT_USER_DATA) : path.join(app.getPath('appData'), 'Diktat Fast'));
const loginArgs = () => (app.isPackaged ? [] : [__dirname]);
let live, hud, targetTimer, destination;
let bridge, diagnostics, microphoneName = 'Saved microphone', connectionCheck, checkingConnection;
const submitRequests = new Set();
const submittedRecordings = new Set();
const submitBlocked = new Set();
let controls = { phase: 'Ready', text: '', detail: 'Microphone off. Click Start when you are ready.', captureReady: false, paused: false, level: 0 };
let win, tray, store, lexicon, api, guard, insertion, key = '', activeRecording = null, quitRequested = false, shortcutOK = false, pasteShortcutOK = false, loginEnabled = false;
const busy = new Set();
const insertionTargets = new Map();
const uiURL = pathToFileURL(path.join(__dirname, 'index.html')).href;
const hudURL = pathToFileURL(path.join(__dirname, 'hud.html')).href;
const SHORTCUT = 'Alt+Space';
const keyFile = () => path.join(app.getPath('userData'), 'gemini-key.enc');
function notify() { if (win && !win.isDestroyed()) win.webContents.send('updated'); publishControls(); }
function lastText() { const r = store.list().find(r => r.polished || r.edited || r.normalized || r.transcript); return r ? r.polished || r.edited || r.normalized || r.transcript : ''; }
function controlSnapshot() {
  const target = activeRecording ? insertionTargets.get(activeRecording) : destination?.recent;
  return { ...controls, recording: Boolean(activeRecording), autoInsert: store.settings.autoInsert, sendApp: insertion?.sendApp(target) || '', destinationReady: activeRecording ? insertionTargets.has(activeRecording) : destination?.ready(), canCopy: !activeRecording && !live.active && controls.phase === 'Ready' && Boolean(lastText()), language: store.settings.language === 'auto' ? 'DE + EN · Automatic' : store.settings.language === 'de' ? 'German' : 'English', liveMode: store.settings.liveMode };
}
function bridgeStatus() {
  return { version: app.getVersion(), phase: controls.phase, recording: Boolean(activeRecording), paused: controls.paused, bridgeReady: Boolean(bridge?.ready), keyConnected: Boolean(key), microphonePermission: systemPreferences.getMediaAccessStatus('microphone'), microphone: microphoneName, accessibility: systemPreferences.isTrustedAccessibilityClient(false), startAtLogin: loginEnabled, destinationReady: Boolean(controlSnapshot().destinationReady), cloudPaused: guard.snapshot().paused, coolingDown: Date.now() < guard.snapshot().pauseUntil, connectionCheck, submitPolicy: 'Separate user button per recording; bridge controls never submit.' };
}
async function checkConnection() {
  if (checkingConnection) return checkingConnection;
  if (connectionCheck && Date.now() - Date.parse(connectionCheck.checkedAt) < 60000) return connectionCheck;
  checkingConnection = (async () => {
    const checkedAt = new Date().toISOString();
    try { await api.verifyKey(); connectionCheck = { state: 'ok', checkedAt, message: 'Gemini accepted the saved key. No audio was recorded or sent.' }; }
    catch (error) { connectionCheck = { state: 'needs_attention', checkedAt, message: key ? 'Could not verify Gemini. Check internet access and Gemini Settings.' : 'No Gemini key is connected. Open Settings to restore it.', ...(Number.isInteger(error.status) ? { httpStatus: error.status } : {}) }; }
    diagnostics.event('GEMINI_AUTH_CHECK', connectionCheck.state === 'ok' ? 'ok' : 'failed'); return connectionCheck;
  })();
  try { return await checkingConnection; } finally { checkingConnection = null; }
}
function publishControls() {
  if (hud && !hud.isDestroyed()) hud.webContents.send('hud-update', controlSnapshot());
}
function updateControls(patch) {
  if (patch.phase && patch.phase !== controls.phase) diagnostics?.event('PHASE_' + patch.phase.toUpperCase().replace(/[^A-Z]/g, '_'), 'info');
  Object.assign(controls, patch); publishControls(); if (tray) trayMenu();
  if (hud && !hud.isDestroyed() && store.settings.voiceControls && !hud.isVisible()) hud.showInactive();
}
function showHUD(text, phase = 'Listening') {
  if (phase === 'Saved draft') updateControls({ text, phase: 'Ready', paused: false, captureReady: false, level: 0, detail: 'Saved. Review your words, then Copy. Microphone off.' });
  else updateControls({ text, phase, detail: phase === 'Finishing' ? 'Saving your draft. Microphone stopping…' : phase === 'Connecting…' ? 'Connecting to Gemini…' : 'Speak naturally. Live words may change.' });
}
function showControls() { store.saveSettings({ voiceControls: true }); hud.showInactive(); publishControls(); notify(); }
function dispatchControl(command) {
  if (command === 'show') { showControls(); return; }
  if (command === 'hide') { store.saveSettings({ voiceControls: false }); hud.hide(); notify(); return; }
  if (command === 'open') { win.show(); win.focus(); return; }
  if (command === 'stop-send') {
    if (!activeRecording || controls.phase === 'Finishing' || !store.settings.autoInsert || !insertion?.sendApp(insertionTargets.get(activeRecording))) return;
    submitRequests.add(activeRecording); diagnostics.event('USER_CHOSE_SEND', 'info'); command = 'stop';
  }
  if (command === 'insert') { if (controlSnapshot().canCopy && store.settings.autoInsert) insertLastSavedWords(); return; }
  if (command === 'copy') {
    if (!controlSnapshot().canCopy) return;
    clipboard.writeText(lastText()); updateControls({ detail: 'Copied. Paste with Command + V.' }); return;
  }
  if (command === 'start' && !activeRecording && !live.active && controls.phase === 'Ready') {
    prepareTextField(); updateControls({ phase: 'Starting', text: '', detail: 'Opening your microphone…', captureReady: false });
  }
  else if (command === 'pause' && activeRecording && controls.captureReady && !controls.paused) updateControls({ phase: 'Pausing', detail: 'Pausing your microphone…', captureReady: false });
  else if (command === 'resume' && activeRecording && controls.paused) updateControls({ phase: 'Resuming', detail: 'Resuming this draft…', captureReady: false });
  else if (command === 'stop' && (activeRecording || controls.phase === 'Starting')) updateControls({ phase: 'Finishing', detail: 'Stopping and saving…', captureReady: false });
  else return;
  win.webContents.send('voice-control', command);
}
function snapshot() { return { ...store.snapshot(), lexicon: lexicon.snapshot(), keyConnected: Boolean(key), shortcutOK, pasteShortcutOK, activeRecording, dataPath: store.root, platform: process.platform, cloudSafety: guard.snapshot(), integration: { nativeReady: Boolean(insertion), accessibility: systemPreferences.isTrustedAccessibilityClient(false), startAtLogin: loginEnabled, bridgeReady: Boolean(bridge?.ready) } }; }
function clearTarget(id) { insertion?.dispose(insertionTargets.get(id)); insertionTargets.delete(id); submitRequests.delete(id); submittedRecordings.delete(id); submitBlocked.delete(id); }
function rememberTextField() {
  if (!insertion || !store.settings.autoInsert || activeRecording || live.active) return;
  try { destination.observe(); } catch { destination.dispose(); }
  publishControls();
}
function prepareTextField() { if (store.settings.autoInsert) { try { destination.prepare(); } catch { destination.cancel(); } } }
function captureTextField(id) {
  if (!insertion || !store.settings.autoInsert) return;
  try { const target = destination.takePrepared(); if (target) insertionTargets.set(id, target); } catch { destination.cancel(); }
}
async function insertSavedWords(id, text) {
  if (!store.settings.autoInsert || !text) return false;
  clipboard.writeText(text);
  try {
    const target = insertionTargets.get(id);
    const wantsSend = submitRequests.delete(id);
    const before = wantsSend && target?.element ? insertion.stringAttr(target.element, 'AXValue') : undefined;
    hud?.blur(); const inserted = Boolean(await insertion?.pasteFromControls(target, text, clipboard));
    diagnostics.event('TEXT_INSERTION', inserted ? 'ok' : 'blocked', text.length);
    if (inserted && wantsSend) {
      const submitted = await insertion.submitVerified(target, text, before);
      diagnostics.event('EXPLICIT_SUBMIT', submitted ? 'ok' : 'blocked');
      if (submitted) submittedRecordings.add(id);
      else submitBlocked.add(id);
    }
    return inserted;
  }
  catch { return false; }
}
async function insertLastSavedWords() {
  const text = lastText(); if (!text) return;
  let target;
  try {
    target = destination.takeCurrent(); clipboard.writeText(text); hud?.blur();
    const inserted = Boolean(await insertion?.pasteFromControls(target, text, clipboard));
    updateControls({ detail: inserted ? 'Inserted into your text field. Review, then press Send yourself.' : 'Words copied. Click your text box, then Insert saved words. Command + V also works.' });
  } catch { updateControls({ detail: 'Words copied. Click your text box and press Command + V.' }); }
  finally { insertion?.dispose(target); }
}
function fingerprint(...parts) { const hash = createHash('sha256'); for (const part of parts) hash.update(Buffer.isBuffer(part) ? part : JSON.stringify(part)); return hash.digest('hex'); }
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    if (event.sender !== win.webContents || event.senderFrame?.url?.split('#')[0] !== uiURL) throw new Error('This request did not come from Diktat.');
    return fn(...args);
  });
}
function trayMenu() {
  const phase = controls.phase === 'Connecting…' ? 'Connecting' : controls.phase;
  tray.setTitle(`Diktat Fast · ${phase}`);
  tray.setToolTip(`Diktat Fast — ${phase}`);
  const ready = phase === 'Ready';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Diktat Fast — ${phase}`, enabled: false },
    { label: ready ? 'Start dictation' : controls.paused ? 'Resume dictation' : 'Pause dictation', enabled: ready || Boolean(activeRecording && controls.captureReady), click: () => dispatchControl(ready ? 'start' : controls.paused ? 'resume' : 'pause') },
    { label: store.settings.autoInsert ? 'Stop & Insert' : 'Stop & Save', enabled: Boolean(activeRecording), click: () => dispatchControl('stop') },
    { label: 'Copy last saved text', enabled: controlSnapshot().canCopy, click: () => dispatchControl('copy') },
    { type: 'separator' },
    { label: 'Show large voice controls', click: showControls },
    { label: 'Open Diktat Fast', click: () => { win.show(); win.focus(); } },
    { type: 'separator' }, { label: 'Quit Diktat Fast', click: () => app.quit() }
  ]));
}
function effectiveSettings(recording) {
  const context = recording.context || lexicon.context();
  return { language: store.settings.language, transcriptionMode: store.settings.transcriptionMode, vocabulary: [...new Set([...context.entries.map(e => e.word), ...store.settings.vocabulary])].slice(0, 100) };
}
async function transcribe(id) {
  if (busy.has(id)) throw new Error('This recording is already being processed.');
  try {
  if (!key) throw new Error('Connect Gemini in Settings. Your audio is saved locally.');
  const r = store.read(id);
  if (r.status === 'recording') throw new Error('Stop this recording first.');
  if (!Number.isFinite(r.duration) || r.duration <= 0 || r.duration > 600) throw new Error('Cloud transcription needs a recording of at most 10 minutes. Your audio is saved for export.');
  if (!r.bytes) throw new Error('There is no audio to transcribe.');
  const audioPath = store.audioPath(id);
  if (fs.statSync(audioPath).size > 32 * 1024 * 1024) throw new Error('Cloud recordings are limited to 32 MB. Your audio is saved.');
  const signature = fingerprint(fs.readFileSync(audioPath), effectiveSettings(r));
  if (r.transcript && r.transcriptionSignature === signature) return r;
  return await guard.run('transcription', id, recordingEstimate(r.duration), async usageId => {
    busy.add(id); store.update(id, { status: 'transcribing', error: '' }); notify();
    try {
    const result = await api.transcribe(store.audioPath(id), r.mimeType, effectiveSettings(r));
    const contextual = applyLexicon(result.text, (r.context || lexicon.context()).entries);
    const versions = [...(r.versions || [])];
    if (r.transcript || r.edited || r.polished) versions.push({ savedAt: new Date().toISOString(), transcript: r.transcript, edited: r.edited, polished: r.polished });
    const out = store.update(id, { status: 'ready', transcript: result.text, normalized: contextual.text, changes: contextual.changes, polished: '', edited: '', error: '', needsReview: false, title: contextual.text.slice(0, 70), versions, transcriptionSignature: signature });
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
  } catch (error) { store.update(id, { status: 'saved', error: error.message }); throw error; }
    finally { busy.delete(id); notify(); }
  });
  } finally { clearTarget(id); }
}
async function pasteLastTranscript() {
  const r = store.list().find(r => r.polished || r.edited || r.normalized || r.transcript);
  if (!r) return;
  const text = r.polished || r.edited || r.normalized || r.transcript;
  clipboard.writeText(text);
  let target;
  try { target = insertion?.capture(); if (target) await insertion.paste(target, text, clipboard); }
  catch { /* Copy remains available when the focused app cannot accept insertion. */ }
  finally { insertion?.dispose(target); }
}
function configureIPC() {
  handle('snapshot', snapshot);
  handle('diagnostics:setup', () => setupReport(bridgeStatus()));
  handle('diagnostics:connection', checkConnection);
  handle('record:device', name => { microphoneName = typeof name === 'string' ? name.slice(0, 100) : 'Selected microphone'; return true; });
  handle('controls:show', showControls);
  handle('record:prepare', () => { prepareTextField(); return true; });
  handle('record:idle', message => { if (!activeRecording && !live.active) { destination.cancel(); updateControls({ phase: 'Ready', captureReady: false, paused: false, level: 0, detail: String(message || 'Microphone off. Click Start when you are ready.').slice(0, 300) }); } });
  handle('record:status', (id, status) => {
    if (id !== activeRecording || !['listening', 'paused', 'finishing'].includes(status)) throw new Error('No matching active recording.');
    updateControls({ phase: status === 'paused' ? 'Paused' : status === 'finishing' ? 'Finishing' : 'Listening', paused: status === 'paused', captureReady: status !== 'finishing', level: 0, detail: status === 'paused' ? 'Audio is not saved or sent. Resume continues this draft.' : status === 'finishing' ? 'Stopping the microphone and saving…' : 'Speak naturally. Live words may change.' });
    return true;
  });
  handle('record:meter', (id, level) => {
    if (id === activeRecording && controls.phase === 'Listening' && Number.isFinite(level)) { controls.level = Math.max(0, Math.min(1, level)); publishControls(); }
  });
  handle('record:start', ({ mimeType, live: useLive }) => {
    if (activeRecording) throw new Error('A recording is already running.');
    if (live.active) throw new Error('Wait for the live draft to finish.');
    if (useLive && !key) throw new Error('Connect Gemini in Settings before starting live dictation.');
    if (!['audio/webm', 'audio/webm;codecs=opus'].includes(mimeType)) throw new Error('Unsupported recording format.');
    const r = store.create({ mimeType: 'audio/webm' });
    captureTextField(r.id);
    store.update(r.id, { context: lexicon.context(), live: Boolean(useLive) }); activeRecording = r.id;
    if (useLive) live.start(r.id);
    globalShortcut.register('Escape', () => win.webContents.send('cancel-recording'));
    controls.paused = false; controls.captureReady = false; showHUD('', useLive ? 'Connecting…' : 'Starting'); trayMenu(); notify(); return r;
  });
  handle('record:chunk', (id, bytes, seconds, index) => { if (id !== activeRecording) throw new Error('No matching active recording.'); return store.append(id, bytes, seconds, index); });
  handle('record:finish', (id, seconds, draft) => {
    if (id !== activeRecording) throw new Error('No matching active recording.');
    const r = store.finish(id, seconds, draft); activeRecording = null; trayMenu(); notify();
    if (!r.live) showHUD('', 'Saved draft');
    globalShortcut.unregister('Escape');
    if (draft || (!r.live && !store.settings.autoTranscribe)) clearTarget(id);
    if (quitRequested && !r.live) setTimeout(() => app.quit(), 100); return r;
  });
  handle('live:audio', (id, sequence, bytes) => { if (id !== activeRecording) throw new Error('No matching recording.'); live.audio(id, sequence, bytes); return true; });
  handle('live:finish', async (id, cancel) => {
    try {
      const result = await live.finish(id, Boolean(cancel));
      const complete = result.liveCompletion?.startsWith('explicit stop');
      const inserted = !cancel && complete && await insertSavedWords(id, result.transcript);
      const delivery = submittedRecordings.has(id) ? 'submitted' : inserted ? 'inserted' : !cancel && complete && store.settings.autoInsert && result.transcript ? 'copied' : 'saved';
      store.update(id, { delivery });
      showHUD(result.transcript || result.error, 'Saved draft');
      if (delivery === 'submitted') updateControls({ detail: 'Inserted and pressed Send / Run as requested. Check the destination app for its response.' });
      else if (delivery === 'inserted') updateControls({ detail: submitBlocked.has(id) ? 'Inserted, but Send could not be verified. Review the text and press Send yourself.' : 'Inserted for review. Use Send in your app when ready.' });
      else if (delivery === 'copied') updateControls({ detail: 'Words saved and copied. Click your text box, then Insert saved words. Command + V also works.' });
      notify(); if (quitRequested) setTimeout(() => app.quit(), 100);
      return { ...result, delivery };
    } finally { clearTarget(id); }
  });
  handle('live:check', async () => {
    if (activeRecording || live.active || guard.active) throw new Error('Finish the current recording first.');
    if (!key) throw new Error('Connect Gemini first.');
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'connection-test.json'), 'utf8'));
    const pcm = fs.readFileSync(path.join(__dirname, 'connection-test.pcm'));
    const r = store.import(path.join(__dirname, 'connection-test.wav'), 'Synthetic connection test', fixture.seconds);
    store.update(r.id, { context: lexicon.context(), live: true, origin: 'synthetic-test' });
    live.start(r.id);
    let failure;
    try {
      let sequence = 0;
      for (let offset = 0; offset < pcm.length; offset += 3200) {
        live.audio(r.id, sequence++, pcm.subarray(offset, offset + 3200));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) { failure = error; }
    const result = await live.finish(r.id, Boolean(failure));
    showHUD(result.transcript || result.error, 'Saved draft'); notify();
    return { id: r.id, text: result.transcript, error: failure?.message || '', hasFinalWords: /blue[\s,]+green[\s,]+orange/i.test(result.transcript), completion: result.liveCompletion };
  });
  handle('transcribe', transcribe);
  handle('polish', async id => {
    if (busy.has(id)) throw new Error('This recording is already being processed.');
    if (!key) throw new Error('Connect Gemini in Settings first.');
    const r = store.read(id), text = r.edited || r.normalized || r.transcript;
    if (!text) throw new Error('Transcribe or enter some text first.');
    if (text.length > 18000) throw new Error('This transcript is too long for a single cleanup. Your original is saved.');
    const multiplier = new Date() >= new Date('2027-01-01T00:00:00Z') ? 2 : 1;
    const context = (r.context || lexicon.context()).entries;
    const vocabulary = context.map(e => `${e.word}${e.meaning ? ': ' + e.meaning : ''}`);
    const signature = fingerprint(text, vocabulary);
    if (r.polished && r.polishSignature === signature) return r;
    return guard.run('cleanup', id, cleanupEstimate(text, vocabulary) * multiplier, async usageId => {
      busy.add(id); store.update(id, { status: 'polishing', error: '' }); notify();
      try {
      const result = await api.polish(text, vocabulary);
      const updated = store.update(id, { status: 'ready', polished: result.text, polishSignature: signature });
      if (result.usage) { const u = result.usage; store.settle(usageId, ((u.promptTokenCount || 0) * 0.75 + ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) * 3.75) / 1e6 * multiplier, u); }
      return updated;
    } catch (error) { store.update(id, { status: 'ready', error: error.message }); throw error; }
    finally { busy.delete(id); notify(); }
    });
  });
  handle('save:text', (id, text) => {
    if (busy.has(id)) throw new Error('Wait for this recording to finish processing before editing it.');
    if (typeof text !== 'string' || text.length > 100000) throw new Error('Text is too long.');
    const r = store.read(id);
    const correction = detectCorrection(r.polished || r.edited || r.normalized || r.transcript, text);
    let learned;
    if (correction) learned = lexicon.add({ word: correction.to, aliases: [correction.from], scope: r.context?.project || lexicon.currentProject(), source: 'Learned from your edit' });
    store.update(id, { edited: text, polished: '', needsReview: false, title: text.slice(0, 70) || 'Untitled dictation' }); notify(); return { saved: true, learned };
  });
  handle('audio', id => { const r = store.read(id); return { mimeType: r.mimeType, bytes: fs.readFileSync(store.audioPath(id)) }; });
  handle('settings:save', data => { const s = store.saveSettings(data); if (!s.voiceControls) hud?.hide(); else hud?.showInactive(); notify(); return s; });
  handle('cloud:pause', paused => { guard.setPaused(paused); trayMenu(); notify(); return guard.snapshot(); });
  handle('login:set', enabled => { setStartAtLogin(Boolean(enabled), process.execPath, loginArgs()); loginEnabled = startsAtLogin(process.execPath, loginArgs()); notify(); return loginEnabled; });
  handle('insertion:setup', async () => { systemPreferences.isTrustedAccessibilityClient(true); await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'); return true; });
  handle('key:save', async value => {
    if (!validGeminiKey(value)) throw new Error('Enter a Gemini API key copied from Google AI Studio.');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('macOS secure storage is unavailable. The key was not saved.');
    const previous = key; key = value.trim();
    try { await api.verifyKey(); fs.writeFileSync(keyFile(), safeStorage.encryptString(key), { mode: 0o600 }); connectionCheck = { state: 'ok', checkedAt: new Date().toISOString(), message: 'Gemini accepted the saved key.' }; }
    catch (error) { key = previous; throw error; }
    notify(); return true;
  });
  handle('key:remove', async () => { const answer = await dialog.showMessageBox(win, { type: 'question', message: 'Disconnect Gemini?', detail: 'Voice transcription will stop working until you reconnect the key. Your saved words will stay here.', buttons: ['Keep connected', 'Disconnect'], defaultId: 0, cancelId: 0 }); if (answer.response !== 1) return false; key = ''; connectionCheck = null; if (fs.existsSync(keyFile())) fs.unlinkSync(keyFile()); notify(); return true; });
  handle('key:help', () => shell.openExternal('https://aistudio.google.com/api-keys'));
  handle('copy', text => { if (typeof text !== 'string' || text.length > 100000) throw new Error('Nothing to copy.'); clipboard.writeText(text); return true; });
  handle('export', async (id, kind) => {
    const r = store.read(id);
    const isAudio = kind === 'audio';
    const filename = `diktat-${r.createdAt.slice(0, 10)}${isAudio ? (r.mimeType === 'audio/wav' ? '.wav' : '.webm') : '.txt'}`;
    const result = await dialog.showSaveDialog(win, { defaultPath: filename });
    if (result.canceled || !result.filePath) return false;
    if (isAudio) fs.copyFileSync(store.audioPath(id), result.filePath);
    else fs.writeFileSync(result.filePath, r.polished || r.edited || r.normalized || r.transcript, { mode: 0o600 });
    return true;
  });
  handle('show:files', () => shell.openPath(store.root));
  handle('audio:import', async () => {
    const selected = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Audio', extensions: ['wav', 'webm'] }] });
    if (selected.canceled) return null;
    const file = selected.filePaths[0];
    if (fs.statSync(file).size > 100 * 1024 * 1024) throw new Error('Choose a recording smaller than 100 MB.');
    const r = store.import(file, path.basename(file), 0); store.update(r.id, { context: lexicon.context() }); notify(); return r;
  });
  handle('audio:duration', (id, seconds) => { if (busy.has(id) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new Error('Invalid audio duration.'); return store.update(id, { duration: seconds }); });
  handle('lexicon:focus', project => { const data = lexicon.setFocus(project); notify(); return data; });
  handle('lexicon:add', data => { const result = lexicon.add(data); notify(); return result; });
  handle('lexicon:remove', id => { lexicon.remove(id); notify(); return true; });
  handle('lexicon:demo', text => { if (typeof text !== 'string' || text.length > 20000) throw new Error('Example is too long.'); return applyLexicon(text, lexicon.context().entries); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
  app.whenReady().then(async () => {
    store = new Store(app.getPath('userData')); lexicon = new Lexicon(store.root);
    diagnostics = new DiagnosticLog(store.root); diagnostics.event('APP_STARTED', 'ok');
    guard = new TrialGuard(store);
    live = new LiveManager({ store, guard, getKey: () => key, settings: effectiveSettings, publish: data => {
      win?.webContents.send('live-update', data);
      if (data.kind === 'preview') updateControls({ text: data.text });
      else if (data.kind === 'failure') updateControls({ detail: data.message });
      else if (data.status === 'connection-ready' && !controls.paused && controls.phase !== 'Finishing') updateControls({ detail: 'Connected. Speak naturally; live words may change.' });
      else if (data.status === 'release') updateControls({ phase: 'Finishing', captureReady: false, detail: 'Microphone off. Finishing your live draft…', level: 0 });
    } });
    try { insertion = new MacInsertion(); } catch { insertion = null; }
    destination = new TextDestination(insertion);
    targetTimer = setInterval(rememberTextField, 250);
    loginEnabled = startsAtLogin(process.execPath, loginArgs());
    if (fs.existsSync(keyFile()) && safeStorage.isEncryptionAvailable()) { try { const candidate = safeStorage.decryptString(fs.readFileSync(keyFile())); key = validGeminiKey(candidate) ? candidate.trim() : ''; } catch { key = ''; } }
    api = new Gemini(() => key);
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(contents === win?.webContents && contents.getURL().split('#')[0] === uiURL && permission === 'media'));
    session.defaultSession.setPermissionCheckHandler((contents, permission) => contents === win?.webContents && contents.getURL().split('#')[0] === uiURL && permission === 'media');
    win = new BrowserWindow({ width: 1230, height: 820, minWidth: 940, minHeight: 650, title: 'Diktat Fast', titleBarStyle: 'hiddenInset', backgroundColor: '#f6f5f1', show: false, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    configureIPC();
    win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\/(github\.com|ai\.google\.dev|openwhispr\.com|aistudio\.google\.com)\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (event, url) => { if (url !== uiURL) event.preventDefault(); });
    win.on('close', event => { if (!quitRequested) { event.preventDefault(); win.hide(); } });
    win.once('ready-to-show', () => { if (!process.argv.includes('--background')) win.show(); });
    win.on('focus', () => notify());
    win.loadFile(path.join(__dirname, 'index.html'));
    const area = screen.getPrimaryDisplay().workArea;
    hud = new BrowserWindow({ width: 440, height: 530, x: area.x + area.width - 460, y: area.y + area.height - 550, title: 'Diktat Fast — voice controls', type: 'panel', frame: false, focusable: false, alwaysOnTop: true, skipTaskbar: true, show: false, resizable: false, backgroundColor: '#14251f', webPreferences: { preload: path.join(__dirname, 'hud-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
    hud.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    hud.webContents.on('will-navigate', (event, url) => { if (url !== hudURL) event.preventDefault(); });
    hud.on('close', event => { if (!quitRequested) { event.preventDefault(); dispatchControl('hide'); } });
    for (const [name, fn] of [['hud:snapshot', controlSnapshot], ['hud:command', command => { if (!['start', 'pause', 'resume', 'stop', 'stop-send', 'copy', 'insert', 'open', 'hide'].includes(command)) throw new Error('Unknown control.'); dispatchControl(command); return true; }]]) {
      ipcMain.handle(name, (event, ...args) => { if (event.sender !== hud.webContents || event.senderFrame?.url !== hudURL) throw new Error('Unknown voice control window.'); return fn(...args); });
    }
    hud.once('ready-to-show', () => { controls.text = lastText(); publishControls(); if (store.settings.voiceControls) hud.showInactive(); });
    hud.loadFile(path.join(__dirname, 'hud.html'));
    tray = new Tray(nativeImage.createEmpty()); trayMenu();
    bridge = new LocalBridge(store.root, {
      status: bridgeStatus, doctor: () => setupReport(bridgeStatus()), check: checkConnection,
      logs: () => diagnostics.recent(), last: () => ({ text: lastText(), needsReview: true }),
      control: command => { dispatchControl(command); return bridgeStatus(); }
    }, diagnostics);
    try { await bridge.start(); } catch { diagnostics.event('LOCAL_BRIDGE', 'failed'); }
    notify();
    shortcutOK = globalShortcut.register(SHORTCUT, () => { if (!activeRecording && !live.active) prepareTextField(); win.webContents.send('toggle-recording'); });
    pasteShortcutOK = globalShortcut.register('Alt+Shift+C', () => {
      if (activeRecording || live.active) return;
      const r = store.list().find(r => r.polished || r.edited || r.normalized || r.transcript);
      if (r) dispatchControl('copy');
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Diktat Fast', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] }, { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }, { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { label: 'Show Diktat Fast', click: () => win.show() }] }]));
  });
  app.on('activate', () => { if (win) win.show(); });
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => { quitRequested = true; if (activeRecording) { event.preventDefault(); win.webContents.send('save-before-quit'); } });
  app.on('will-quit', () => { bridge?.close(); clearInterval(targetTimer); destination?.dispose(); for (const id of insertionTargets.keys()) clearTarget(id); globalShortcut.unregisterAll(); });
}
