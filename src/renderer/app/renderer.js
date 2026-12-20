'use strict';
const api = window.diktat;
const $ = id => document.getElementById(id);
const state = { data: null, view: 'lexicon', selected: null, audioFor: null, audioURL: null, original: false, dirty: false, recording: null, starting: false, stopping: false, startedAt: 0, queue: Promise.resolve(), chunkIndex: 0, toastTimer: null };
function el(tag, cls, text) { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; }
function time(seconds) { seconds = Math.floor(seconds || 0); return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`; }
function money(value) { if (value > 0 && value < 0.01) return '<$0.01'; return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(value); }
function toast(message, error = false) { $('toast').textContent = String(message).replace(/^Error invoking remote method '[^']+': Error: /, ''); $('toast').hidden = false; $('toast').style.background = error ? '#845a40' : '#344d37'; clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => $('toast').hidden = true, error ? 9000 : 4800); }
function safe(fn) { return async (...args) => { try { return await fn(...args); } catch (error) { toast(error.message || error, true); } }; }
function selected() { return state.data?.recordings.find(r => r.id === state.selected); }
function currentText(r) { return r.polished || r.edited || r.normalized || r.transcript || ''; }
function view(name) {
  state.view = name;
  for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== `view-${name}`;
  for (const button of document.querySelectorAll('nav [data-view]')) button.classList.toggle('active', button.dataset.view === name);
  $('breadcrumb').textContent = `Workspace  /  ${{ lexicon: 'Your lexicon', dictation: 'Dictation', plan: 'The plan', settings: 'Settings' }[name]}`;
  if (name === 'settings') refreshDevices();
}
async function refresh() {
  state.data = await api.snapshot();
  const d = state.data;
  $('history-count').textContent = d.recordings.length;
  $('usage-amount').textContent = money(d.usage);
  $('budget-limit').textContent = ` / $${d.settings.budget}`;
  $('budget-progress').style.width = `${Math.min(100, d.usage / d.settings.budget * 100)}%`;
  $('budget-month').textContent = new Date().toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
  $('connection').replaceChildren(el('span', d.keyConnected ? 'green-dot' : 'amber-dot'), document.createTextNode(d.keyConnected ? 'Gemini connected' : 'Connect Gemini'));
  $('key-status').textContent = d.keyConnected ? 'Connected' : 'Not connected';
  $('remove-key-button').hidden = !d.keyConnected;
  $('footer-status').textContent = d.shortcutOK ? '⌥Space · start / stop · ⌥⇧C copy last draft' : 'Microphone button ready · global shortcut unavailable';
  const active = d.lexicon.activeProject === 'project';
  $('side-focus').textContent = active ? 'Project focus' : 'General vocabulary';
  $('side-focus-note').textContent = active ? 'A vocabulary for your next two days.' : 'Your everyday words are active.';
  const until = new Date(d.lexicon.focusUntil).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  $('focus-note').textContent = active ? `Project · until ${until}` : 'General programming vocabulary';
  $('focus-project').classList.toggle('selected', active);
  $('focus-general').classList.toggle('selected', !active);
  $('language').value = d.settings.language;
  $('transcription-mode').value = d.settings.transcriptionMode;
  $('auto-transcribe').checked = d.settings.autoTranscribe;
  $('auto-copy').checked = d.settings.autoCopy;
  $('live-mode').checked = d.settings.liveMode;
  $('auto-insert').checked = d.settings.autoInsert;
  $('start-at-login').checked = d.integration.startAtLogin;
  $('voice-controls').checked = d.settings.voiceControls;
  $('insertion-status').textContent = !d.integration.nativeReady ? 'Clipboard mode · native insertion unavailable' : d.integration.accessibility ? (d.settings.autoInsert ? 'Ready · Stop & Insert places words in your text field' : 'Permission ready · turn on insertion below') : 'One-time macOS permission needed to type into your text field';
  $('setup-insertion').textContent = d.integration.accessibility ? 'Open Accessibility settings' : 'Enable direct insertion';
  $('bridge-status').textContent = d.integration.bridgeReady ? 'Local bridge ready for ChatGPT, Claude, and your terminal.' : 'Local bridge needs attention. Use Check setup below.';
  $('paste-shortcut-status').textContent = d.pasteShortcutOK ? 'Option + Shift + C' : 'Shortcut unavailable · use Copy text';
  $('pause-cloud').checked = d.cloudSafety.paused;
  $('cloud-status').textContent = d.cloudSafety.paused ? 'Cloud paused · local recording is available' : Date.now() < d.cloudSafety.pauseUntil ? 'Cooling down after a provider error · audio stays saved' : 'Cloud protection active';
  $('trial-status').textContent = `Setup tests: $${d.cloudSafety.trialReserved.toFixed(2)} reserved of a $1 allowance. Everyday dictation uses the app limits below. Each live session reserves $0.10; actual use is usually lower.`;
  $('cloud-limits').textContent = `$${d.cloudSafety.limits.dailyUSD} / $${d.cloudSafety.limits.rollingMonthUSD} in reservations`;
  if (document.activeElement !== $('monthly-budget')) $('monthly-budget').value = d.settings.budget;
  renderLexicon(); renderHistory();
  if (!state.selected && d.recordings.length) state.selected = d.recordings[0].id;
  await renderRecording();
  await demo();
}
function renderLexicon() {
  const entries = state.data.lexicon.entries;
  $('lexicon-count').textContent = entries.length;
  $('lexicon-rows').replaceChildren();
  for (const entry of entries) {
    const row = el('div', 'lexicon-row');
    row.append(el('strong', '', entry.word), el('span', 'aliases', entry.aliases.join(' · ') || '—'));
    const meaning = el('span', 'meaning', entry.meaning || 'A preferred spelling.');
    meaning.append(el('small', 'source', entry.source));
    row.append(meaning, el('span', 'scope', entry.scope === 'project' ? 'Project' : 'Everywhere'));
    const remove = el('button', 'forget', '×'); remove.title = `Forget ${entry.word}`; remove.setAttribute('aria-label', remove.title);
    remove.onclick = safe(async () => { await api.forget(entry.id); await refresh(); toast(`Removed ${entry.word} from your lexicon.`); });
    row.append(remove); $('lexicon-rows').append(row);
  }
}
let demoGeneration = 0;
async function demo() {
  const generation = ++demoGeneration;
  const result = await api.demo($('demo-input').value);
  if (generation !== demoGeneration) return;
  $('demo-output').textContent = result.text;
  $('demo-changes').replaceChildren();
  const words = [...new Set(result.changes.map(c => c.to))];
  for (const word of words) $('demo-changes').append(el('span', '', `✓ ${word}`));
  if (!words.length) $('demo-changes').append(el('span', '', 'No active replacements'));
}
function renderHistory() {
  const query = $('history-search').value.toLocaleLowerCase();
  const list = state.data.recordings.filter(r => `${r.title} ${r.transcript} ${r.edited}`.toLocaleLowerCase().includes(query));
  $('history-list').replaceChildren();
  if (!list.length) { $('history-list').append(el('p', 'no-history', query ? 'No matching dictations.' : 'Your saved recordings will appear here.')); return; }
  for (const r of list) {
    const button = el('button', 'history-item' + (r.id === state.selected ? ' selected' : ''));
    button.append(el('strong', '', r.title));
    const date = new Date(r.createdAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    button.append(el('small', '', `${date} · ${time(r.duration)} · ${r.transcript ? 'Transcribed' : 'Saved audio'}`));
    button.onclick = safe(async () => {
      if (state.dirty) await saveEdit();
      state.selected = r.id; state.original = false; state.dirty = false; renderHistory(); await renderRecording();
    });
    $('history-list').append(button);
  }
}
async function renderRecording() {
  const r = selected();
  $('empty-recording').hidden = Boolean(r); $('selected-recording').hidden = !r;
  if (!r) return;
  $('recording-title').textContent = r.title;
  $('recording-meta').textContent = `${new Date(r.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${time(r.duration)} · ${r.context ? (r.context.project === 'project' ? 'Project' : 'General') : 'Uses current focus'}`;
  const busy = ['transcribing', 'polishing', 'recording'].includes(r.status);
  $('recording-badge').textContent = r.needsReview ? 'Review live draft' : { transcribing: 'Transcribing…', polishing: 'Polishing…', recording: 'Recording', ready: 'Ready', saved: r.recovered ? 'Recovered audio' : 'Saved draft' }[r.status] || 'Saved';
  $('recording-error').hidden = !r.error; $('recording-error').textContent = r.error;
  if (!state.dirty) $('transcript-editor').value = state.original ? r.transcript : currentText(r);
  $('transcript-editor').readOnly = state.original || busy;
  $('tab-original').classList.toggle('selected', state.original);
  $('tab-edited').classList.toggle('selected', !state.original);
  $('tab-original').disabled = !r.transcript;
  $('transcribe-button').disabled = busy || !state.data.keyConnected || !r.bytes || r.duration <= 0;
  $('transcribe-button').textContent = r.transcript ? 'Transcribe again' : state.data.keyConnected ? 'Transcribe' : 'Connect Gemini to transcribe';
  $('polish-button').disabled = busy || !state.data.keyConnected || !currentText(r);
  $('copy-button').disabled = !currentText(r);
  $('save-text-button').disabled = busy || state.original || !state.dirty;
  $('editor-status').textContent = state.dirty ? 'Unsaved edit' : r.polished ? 'Polished · original kept' : r.transcript ? 'Saved on this Mac' : '';
  if (state.audioFor !== r.id && r.status !== 'recording' && r.bytes) {
    state.audioFor = r.id;
    const audio = await api.audio(r.id);
    if (state.audioFor !== r.id) return;
    if (state.audioURL) URL.revokeObjectURL(state.audioURL);
    state.audioURL = URL.createObjectURL(new Blob([audio.bytes], { type: audio.mimeType }));
    $('audio-player').src = state.audioURL;
    $('audio-player').onloadedmetadata = safe(async () => {
      const duration = $('audio-player').duration;
      if (Number.isFinite(duration) && duration > 0 && Math.abs(r.duration - duration) > .5) { await api.duration(r.id, duration); await refresh(); }
    });
    if (r.duration <= 0) {
      const context = new AudioContext();
      try {
        const bytes = new Uint8Array(audio.bytes);
        const decoded = await context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        await api.duration(r.id, decoded.duration); await refresh();
      } catch { toast('Audio duration could not be read. Export this recording to inspect its format.', true); }
      finally { await context.close(); }
    }
  }
}
async function saveEdit() {
  if (!state.dirty || !state.selected) return;
  const text = $('transcript-editor').value;
  const result = await api.saveText(state.selected, text);
  state.dirty = false;
  await refresh();
  toast(result.learned ? `Remembered ${result.learned.word}. You can review or remove it in Your lexicon.` : 'Your edit is saved.');
}
let recorder, stream, clockTimer, audioContext, analyser, waveformFrame, liveCapture, liveError, stopAsDraft = false, writeError = null;
function activeSeconds() {
  const now = state.endedAt || performance.now();
  return Math.max(0, (now - state.startedAt - (state.pausedMs || 0) - (state.paused ? now - state.pausedAt : 0)) / 1000);
}
function renderPause() {
  $('pause-button').textContent = state.paused ? 'Resume' : 'Pause';
  $('pause-button').disabled = Boolean(state.starting || state.stopping || state.pauseChanging);
  $('recording-phase').textContent = state.paused ? 'Paused' : 'Listening';
  if (state.paused) $('save-status').textContent = 'Audio is not saved or sent. Resume continues this draft.';
}
async function togglePause() {
  if (!state.recording || state.starting || state.stopping || state.pauseChanging) return;
  let failure;
  state.pauseChanging = (async () => {
    if (!state.paused) {
      state.paused = true; state.pausedAt = performance.now();
      stream.getAudioTracks().forEach(track => { track.enabled = false; });
      if (recorder.state === 'recording') recorder.pause();
      if (liveCapture) await liveCapture.pause();
      await api.captureStatus(state.recording, 'paused');
    } else {
      if (liveCapture) await liveCapture.resume();
      state.pausedMs += performance.now() - state.pausedAt; state.paused = false;
      stream.getAudioTracks().forEach(track => { track.enabled = true; });
      if (recorder.state === 'paused') recorder.resume();
      await api.captureStatus(state.recording, 'listening');
    }
  })();
  renderPause();
  try { await state.pauseChanging; } catch (error) { failure = error; }
  finally { state.pauseChanging = null; renderPause(); }
  if (failure) { liveError = failure; toast(failure.message, true); stopRecording(true); }
}
for (let i = 0; i < 17; i++) $('live-waves').append(el('i'));
async function startRecording() {
  if (state.starting || state.recording || state.stopping) return;
  state.starting = true; state.pendingStop = null; writeError = null; liveError = null; liveCapture = null;
  state.paused = false; state.pausedMs = 0; state.pausedAt = 0; state.endedAt = 0; state.pauseChanging = null;
  state.useLive = state.data.settings.liveMode;
  $('live-preview').hidden = true; $('live-preview').textContent = '';
  try {
    await api.prepare();
    if (state.dirty) await saveEdit();
    if (state.useLive && !state.data.keyConnected) throw new Error('Connect Gemini in Settings before starting live dictation.');
    const deviceId = state.data.settings.deviceId;
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, channelCount: 1 }, video: false });
    await api.microphone(stream.getAudioTracks()[0]?.label || 'Selected microphone');
    for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => { if (state.recording) { toast('Microphone disconnected. Your draft is saved. Choose a microphone in Settings, then Start again.', true); stopRecording(true); } });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 96000 });
    const r = await api.start({ mimeType, live: state.useLive }); state.recording = r.id; state.selected = r.id; state.audioFor = null; state.original = false;
    state.startedAt = performance.now(); state.chunkIndex = 0; state.queue = Promise.resolve(); stopAsDraft = false;
    const id = r.id;
    recorder.ondataavailable = event => {
      if (!event.data.size) return;
      const seconds = activeSeconds();
      const index = state.chunkIndex++;
      state.queue = state.queue.then(async () => {
        const bytes = await event.data.arrayBuffer();
        await api.chunk(id, bytes, seconds, index);
        if (!state.paused) $('save-status').textContent = `Audio saved through ${time(seconds)}`;
      }).catch(error => { writeError = error; toast('Audio could not be saved. Recording stopped; earlier saved audio is preserved.', true); stopRecording(true); });
    };
    recorder.onerror = event => { writeError = event.error || new Error('The microphone stopped unexpectedly.'); stopRecording(true); };
    recorder.onstop = () => safe(finishRecording)();
    recorder.start(1000);
    if (state.useLive) {
      liveCapture = new LiveCapture(id, api, error => { liveError = error; toast(error.message, true); stopRecording(true); });
      await liveCapture.start(stream);
    }
    $('recording-banner').hidden = false; $('record-button').classList.add('recording'); $('record-label').textContent = 'Finish recording';
    await api.captureStatus(id, 'listening');
    clockTimer = setInterval(() => {
      const seconds = (performance.now() - state.startedAt) / 1000;
      $('recording-time').textContent = time(activeSeconds());
      if (analyser && !state.paused && !state.stopping) { const samples = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(samples); const rms = Math.sqrt(samples.reduce((sum, n) => sum + ((n - 128) / 128) ** 2, 0) / samples.length); api.captureMeter(id, Math.min(1, rms * 5)).catch(() => {}); }
      if (seconds > (state.useLive ? 119 : 590)) { toast('Saved this dictation at its time limit. Start a new recording to continue.'); stopRecording(false); }
    }, 200);
    audioContext = new AudioContext(); analyser = audioContext.createAnalyser(); analyser.fftSize = 64; audioContext.createMediaStreamSource(stream).connect(analyser);
    const frequencies = new Uint8Array(analyser.frequencyBinCount);
    const animate = () => { if (!state.recording) return; analyser.getByteFrequencyData(frequencies); [...$('live-waves').children].forEach((bar, i) => bar.style.height = `${3 + frequencies[i + 2] / 255 * 29}px`); waveformFrame = requestAnimationFrame(animate); }; animate();
    view('dictation'); await refresh();
  } catch (error) {
    if (state.recording) { writeError = error; state.pendingStop = true; }
    else { if (stream) stream.getTracks().forEach(t => t.stop()); if (audioContext) await audioContext.close().catch(() => {}); await api.captureIdle(error.message); }
    toast(error.name === 'NotAllowedError' ? 'Allow Diktat Fast to use your microphone in macOS Settings → Privacy & Security → Microphone.' : error.name === 'OverconstrainedError' ? 'That microphone is unavailable. Select System default in Settings.' : error.message, true);
  } finally { state.starting = false; renderPause(); if (state.recording && state.pendingStop !== null) stopRecording(state.pendingStop); }
}
function stopRecording(draft = false) {
  if (state.starting) { state.pendingStop = draft; return; }
  if (!state.recording || state.stopping) return;
  state.stopping = true; stopAsDraft = draft;
  $('record-button').disabled = true; $('record-label').textContent = 'Finishing…';
  $('save-status').textContent = 'Finishing and saving your draft…';
  safe(async () => {
    if (state.pauseChanging) await state.pauseChanging.catch(() => {});
    state.endedAt = performance.now();
    await api.captureStatus(state.recording, 'finishing'); renderPause();
    if (liveCapture) { try { await liveCapture.finish(draft); } catch (error) { liveError = error; stopAsDraft = true; } }
    if (recorder?.state !== 'inactive') recorder.stop(); else await finishRecording();
  })();
}
async function finishRecording() {
  const id = state.recording;
  if (!id) return;
  const seconds = activeSeconds();
  clearInterval(clockTimer); cancelAnimationFrame(waveformFrame);
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (audioContext) await audioContext.close().catch(() => {});
  let liveResult;
  try {
    await state.queue;
    await api.finish(id, seconds, stopAsDraft || Boolean(writeError));
    if (state.useLive) liveResult = await api.liveFinish(id, stopAsDraft || Boolean(writeError) || Boolean(liveError));
  } finally {
    state.recording = null; state.stopping = false; state.paused = false;
    $('record-button').disabled = false;
    $('recording-banner').hidden = true; $('record-button').classList.remove('recording'); $('record-label').textContent = 'New dictation';
    state.audioFor = null;
  }
  await refresh();
  if (state.useLive) toast(liveResult?.delivery === 'submitted' ? 'Inserted and pressed Send / Run as requested.' : liveResult?.delivery === 'inserted' ? 'Words inserted into your text field. Review them before sending.' : liveResult?.delivery === 'copied' ? 'Copied. Click your text box and paste with Command + V.' : 'Live draft saved. Review, then use Copy text or Option + Shift + C.');
  else if (!stopAsDraft && !writeError && state.data.keyConnected && state.data.settings.autoTranscribe) { const result = await api.transcribe(id); await refresh(); toast(result.delivery === 'submitted' ? 'Inserted and pressed Send / Run as requested.' : result.delivery === 'inserted' ? 'Transcript inserted for review.' : result.delivery === 'copied' ? 'Transcript saved and copied. Paste with ⌘V.' : 'Transcript saved.'); }
  else toast('Audio saved. You can transcribe this draft whenever you’re ready.');
}
function toggleRecording() { if (state.recording || state.starting) stopRecording(false); else safe(startRecording)(); }
async function refreshDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices(); const choice = state.data?.settings.deviceId || '';
    $('microphone').replaceChildren(new Option('System default microphone', ''));
    for (const device of devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')) $('microphone').append(new Option(device.label || 'Microphone (permission needed)', device.deviceId));
    $('microphone').value = choice;
  } catch { /* The system default remains usable before permission is granted. */ }
}
document.querySelectorAll('[data-view]').forEach(button => button.onclick = () => view(button.dataset.view));
$('demo-input').addEventListener('input', safe(demo));
$('focus-general').onclick = safe(async () => { await api.focus('general'); await refresh(); });
$('focus-project').onclick = safe(async () => { await api.focus('project'); await refresh(); });
$('teach-button').onclick = () => { $('teach-scope').value = state.data.lexicon.activeProject; $('teach-dialog').showModal(); $('teach-word').focus(); };
$('close-teach').onclick = () => $('teach-dialog').close();
$('teach-form').onsubmit = safe(async event => { event.preventDefault(); await api.learn({ word: $('teach-word').value, aliases: [$('teach-alias').value], meaning: $('teach-meaning').value, scope: $('teach-scope').value, source: 'You taught this word' }); $('teach-dialog').close(); $('teach-form').reset(); await refresh(); toast('Word saved to your lexicon.'); });
$('record-button').onclick = toggleRecording;
$('finish-button').onclick = () => stopRecording(false);
$('pause-button').onclick = safe(togglePause);
$('show-controls').onclick = safe(() => api.showControls());
$('voice-controls').onchange = safe(async () => { await api.saveSettings({ voiceControls: $('voice-controls').checked }); await refresh(); });
$('draft-button').onclick = () => stopRecording(true);
$('history-search').oninput = renderHistory;
$('transcript-editor').oninput = () => { state.dirty = true; $('save-text-button').disabled = false; $('editor-status').textContent = 'Unsaved edit'; };
$('tab-original').onclick = safe(async () => { if (state.dirty) await saveEdit(); state.original = true; await renderRecording(); });
$('tab-edited').onclick = safe(async () => { state.original = false; await renderRecording(); });
$('save-text-button').onclick = safe(saveEdit);
$('copy-button').onclick = safe(async () => { await api.copy($('transcript-editor').value); toast('Copied. Paste into your editor with ⌘V.'); });
$('transcribe-button').onclick = safe(async () => { if (state.dirty) await saveEdit(); await api.transcribe(state.selected); await refresh(); toast('Transcript saved.'); });
$('polish-button').onclick = safe(async () => { if (state.dirty) await saveEdit(); await api.polish(state.selected); state.original = false; await refresh(); toast('Wording polished. Your original transcript is kept.'); });
$('export-button').onclick = safe(async () => { if (await api.export(state.selected, 'audio')) toast('Audio exported.'); });
$('import-button').onclick = safe(async () => { const r = await api.importAudio(); if (r) { state.selected = r.id; state.original = false; await refresh(); toast('Audio imported and saved locally.'); } });
$('key-form').onsubmit = safe(async event => { event.preventDefault(); const button = $('save-key-button'); button.disabled = true; button.textContent = 'Connecting…'; try { await api.saveKey($('api-key').value); $('api-key').value = ''; await refresh(); toast('Gemini connected. Your key is securely saved on this Mac.'); } finally { button.disabled = false; button.textContent = 'Save & connect'; } });
$('remove-key-button').onclick = safe(async () => { const removed = await api.removeKey(); await refresh(); if (removed) toast('Gemini disconnected. Saved recordings are still here.'); });
$('reuse-key-button').onclick = safe(async () => { await api.keyHelp(); toast('Copy your Gemini key from AI Studio, paste it here, then choose Save & connect.'); });
$('test-live-button').onclick = safe(async () => {
  const button = $('test-live-button'); button.disabled = true;
  $('connection-test-result').textContent = 'Sending the short synthetic speech sample to Gemini…';
  try {
    const result = await api.testLive(); state.selected = result.id; await refresh();
    $('connection-test-result').textContent = result.error || (result.hasFinalWords ? 'Sample recognized, including the final words: blue green orange.' : 'Sample returned a partial or unexpected transcript. Open Dictation to review it.');
  } catch (error) { $('connection-test-result').textContent = error.message; throw error; }
  finally { button.disabled = false; }
});
$('save-preferences').onclick = safe(async () => { await api.saveSettings({ liveMode: $('live-mode').checked, language: $('language').value, transcriptionMode: $('transcription-mode').value, autoTranscribe: $('auto-transcribe').checked, autoCopy: $('auto-copy').checked, deviceId: $('microphone').value }); await refresh(); toast('Preferences saved.'); });
$('microphone').onchange = safe(async () => { await api.saveSettings({ deviceId: $('microphone').value }); toast(state.recording ? 'Microphone saved for your next recording. Stop, then Start to switch.' : 'Microphone saved. Click Start when ready.'); });
let latestReport = '';
$('check-setup').onclick = safe(async () => {
  const report = await api.setupReport();
  latestReport = report.assertions.map(a => `${a.state === 'ok' ? 'OK' : 'CHECK'} [${a.code}] ${a.message}`).join('\n') + '\n' + report.connection.message + '\n' + report.privacy;
  $('setup-report').textContent = latestReport; $('copy-setup').disabled = false;
});
$('copy-setup').onclick = safe(async () => { if (latestReport) { await api.copy(latestReport); toast('Setup report copied. It contains no keys or dictated words.'); } });
$('check-connection').onclick = safe(async () => {
  $('check-connection').disabled = true; $('setup-report').textContent = 'Checking Gemini without recording audio…';
  try { const result = await api.checkConnection(); $('setup-report').textContent = result.message; latestReport = result.message; $('copy-setup').disabled = false; }
  finally { $('check-connection').disabled = false; }
});
navigator.mediaDevices.addEventListener('devicechange', () => { if (!state.recording && state.view === 'settings') refreshDevices(); });
$('save-budget').onclick = safe(async () => { await api.saveSettings({ budget: Number($('monthly-budget').value) }); await refresh(); toast('App estimate limit saved. Your Google cap is unchanged.'); });
$('auto-insert').onchange = safe(async () => { await api.saveSettings({ autoInsert: $('auto-insert').checked }); await refresh(); });
$('start-at-login').onchange = safe(async () => { await api.setLogin($('start-at-login').checked); await refresh(); toast(state.data.integration.startAtLogin ? 'Diktat will start quietly when you log in.' : 'Start at login is off.'); });
$('pause-cloud').onchange = safe(async () => { await api.pauseCloud($('pause-cloud').checked); await refresh(); });
$('setup-insertion').onclick = safe(() => api.setupInsertion());
$('show-files').onclick = safe(() => api.showFiles());
if (api) {
  api.onToggle(toggleRecording); api.onQuit(() => stopRecording(true)); api.onUpdate(safe(refresh));
  api.onCancel(() => stopRecording(true));
  api.onControl(command => {
    if (command === 'start') safe(startRecording)();
    else if (command === 'pause' || command === 'resume') safe(togglePause)();
    else if (command === 'stop') stopRecording(false);
  });
  api.onLive(data => {
    if (data.id !== state.recording) return;
    if (data.kind === 'preview') { $('live-preview').textContent = data.text; $('live-preview').hidden = false; }
    if (data.kind === 'failure') { liveError = new Error(data.message); toast(data.message, true); stopRecording(true); }
  });
  safe(async () => { await refresh(); view('dictation'); })();
} else { toast('Open Diktat Fast to use the microphone, history, and lexicon.', true); }
