'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, clipboard, dialog, globalShortcut, ipcMain, safeStorage, shell, systemPreferences } = require('electron');

const { cleanupEstimate } = require('../core/gemini.cjs');
const { applyLexicon, detectCorrection } = require('../core/lexicon.cjs');
const { validGeminiKey } = require('../core/credentials.cjs');
const { setupReport } = require('../core/diagnostics.cjs');
const { setStartAtLogin, startsAtLogin } = require('../macos/integration.cjs');

function registerIpcHandlers(ctx) {
  function handle(name, fn) {
    ipcMain.handle(name, async (event, ...args) => {
      if (event.sender !== ctx.win.webContents || event.senderFrame?.url?.split('#')[0] !== ctx.uiURL) {
        throw new Error('This request did not come from Diktat.');
      }
      return fn(...args);
    });
  }

  // --- Diagnostics & controls ---
  handle('snapshot', () => ctx.snapshot());
  handle('diagnostics:setup', () => setupReport(ctx.bridgeStatus()));
  handle('diagnostics:connection', () => ctx.checkConnection());
  handle('controls:show', () => ctx.showControls());

  // --- Recording & live capture ---
  handle('record:device', name => {
    ctx.setMicrophoneName(typeof name === 'string' ? name.slice(0, 100) : 'Selected microphone');
    return true;
  });
  handle('record:prepare', () => {
    ctx.prepareTextField();
    return true;
  });
  handle('record:idle', message => {
    if (!ctx.getActiveRecording() && !ctx.live.active) {
      ctx.destination.cancel();
      ctx.updateControls({
        phase: 'Ready',
        captureReady: false,
        paused: false,
        level: 0,
        detail: String(message || 'Microphone off. Click Start when you are ready.').slice(0, 300),
      });
    }
  });
  handle('record:status', (id, status) => {
    if (id !== ctx.getActiveRecording() || !['listening', 'paused', 'finishing'].includes(status)) {
      throw new Error('No matching active recording.');
    }
    ctx.updateControls({
      phase: status === 'paused' ? 'Paused' : status === 'finishing' ? 'Finishing' : 'Listening',
      paused: status === 'paused',
      captureReady: status !== 'finishing',
      level: 0,
      detail:
        status === 'paused'
          ? 'Audio is not saved or sent. Resume continues this draft.'
          : status === 'finishing'
            ? 'Stopping the microphone and saving…'
            : 'Speak naturally. Live words may change.',
    });
    return true;
  });
  handle('record:meter', (id, level) => {
    if (id === ctx.getActiveRecording() && ctx.controls.phase === 'Listening' && Number.isFinite(level)) {
      ctx.controls.level = Math.max(0, Math.min(1, level));
      ctx.publishControls();
    }
  });
  handle('record:start', ({ mimeType, live: useLive }) => {
    if (ctx.getActiveRecording()) throw new Error('A recording is already running.');
    if (ctx.live.active) throw new Error('Wait for the live draft to finish.');
    if (useLive && !ctx.getKey()) throw new Error('Connect Gemini in Settings before starting live dictation.');
    if (!['audio/webm', 'audio/webm;codecs=opus'].includes(mimeType)) throw new Error('Unsupported recording format.');
    const r = ctx.store.create({ mimeType: 'audio/webm' });
    ctx.captureTextField(r.id);
    ctx.store.update(r.id, { context: ctx.lexicon.context(), live: Boolean(useLive) });
    ctx.setActiveRecording(r.id);
    if (useLive) ctx.live.start(r.id);
    globalShortcut.register('Escape', () => ctx.win.webContents.send('cancel-recording'));
    ctx.controls.paused = false;
    ctx.controls.captureReady = false;
    ctx.showHUD('', useLive ? 'Connecting…' : 'Starting');
    ctx.trayMenu();
    ctx.notify();
    return r;
  });
  handle('record:chunk', (id, bytes, seconds, index) => {
    if (id !== ctx.getActiveRecording()) throw new Error('No matching active recording.');
    return ctx.store.append(id, bytes, seconds, index);
  });
  handle('record:finish', (id, seconds, draft) => {
    if (id !== ctx.getActiveRecording()) throw new Error('No matching active recording.');
    const r = ctx.store.finish(id, seconds, draft);
    ctx.setActiveRecording(null);
    ctx.trayMenu();
    ctx.notify();
    if (!r.live) ctx.showHUD('', 'Saved draft');
    globalShortcut.unregister('Escape');
    if (draft || (!r.live && !ctx.store.settings.autoTranscribe)) ctx.clearTarget(id);
    if (ctx.isQuitRequested() && !r.live) setTimeout(() => app.quit(), 100);
    return r;
  });

  // --- Live streaming & synthetic connection test ---
  handle('live:audio', (id, sequence, bytes) => {
    if (id !== ctx.getActiveRecording()) throw new Error('No matching recording.');
    ctx.live.audio(id, sequence, bytes);
    return true;
  });
  handle('live:finish', async (id, cancel) => {
    try {
      const result = await ctx.live.finish(id, Boolean(cancel));
      const complete = result.liveCompletion?.startsWith('explicit stop');
      const inserted = !cancel && complete && (await ctx.insertSavedWords(id, result.transcript));
      const delivery = ctx.submittedRecordings.has(id)
        ? 'submitted'
        : inserted
          ? 'inserted'
          : !cancel && complete && ctx.store.settings.autoInsert && result.transcript
            ? 'copied'
            : 'saved';
      ctx.store.update(id, { delivery });
      ctx.showHUD(result.transcript || result.error, 'Saved draft');
      if (delivery === 'submitted') {
        ctx.updateControls({ detail: 'Inserted and pressed Send / Run as requested. Check the destination app for its response.' });
      } else if (delivery === 'inserted') {
        ctx.updateControls({
          detail: ctx.submitBlocked.has(id)
            ? 'Inserted, but Send could not be verified. Review the text and press Send yourself.'
            : 'Inserted for review. Use Send in your app when ready.',
        });
      } else if (delivery === 'copied') {
        ctx.updateControls({ detail: 'Words saved and copied. Click your text box, then Insert saved words. Command + V also works.' });
      }
      ctx.notify();
      if (ctx.isQuitRequested()) setTimeout(() => app.quit(), 100);
      return { ...result, delivery };
    } finally {
      ctx.clearTarget(id);
    }
  });
  handle('live:check', async () => {
    if (ctx.getActiveRecording() || ctx.live.active || ctx.guard.active) throw new Error('Finish the current recording first.');
    if (!ctx.getKey()) throw new Error('Connect Gemini first.');
    const fixtureDir = path.join(ctx.appRoot, 'assets', 'fixtures');
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'connection-test.json'), 'utf8'));
    const pcm = fs.readFileSync(path.join(fixtureDir, 'connection-test.pcm'));
    const r = ctx.store.import(path.join(fixtureDir, 'connection-test.wav'), 'Synthetic connection test', fixture.seconds);
    ctx.store.update(r.id, { context: ctx.lexicon.context(), live: true, origin: 'synthetic-test' });
    ctx.live.start(r.id);
    let failure;
    try {
      let sequence = 0;
      for (let offset = 0; offset < pcm.length; offset += 3200) {
        ctx.live.audio(r.id, sequence++, pcm.subarray(offset, offset + 3200));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) {
      failure = error;
    }
    const result = await ctx.live.finish(r.id, Boolean(failure));
    ctx.showHUD(result.transcript || result.error, 'Saved draft');
    ctx.notify();
    return {
      id: r.id,
      text: result.transcript,
      error: failure?.message || '',
      hasFinalWords: /blue[\s,]+green[\s,]+orange/i.test(result.transcript),
      completion: result.liveCompletion,
    };
  });

  // --- Batch transcription, wording cleanup & edits ---
  handle('transcribe', id => ctx.transcribe(id));
  handle('polish', async id => {
    if (ctx.busy.has(id)) throw new Error('This recording is already being processed.');
    if (!ctx.getKey()) throw new Error('Connect Gemini in Settings first.');
    const r = ctx.store.read(id);
    const text = r.edited || r.normalized || r.transcript;
    if (!text) throw new Error('Transcribe or enter some text first.');
    if (text.length > 18000) throw new Error('This transcript is too long for a single cleanup. Your original is saved.');
    const multiplier = new Date() >= new Date('2027-01-01T00:00:00Z') ? 2 : 1;
    const context = (r.context || ctx.lexicon.context()).entries;
    const vocabulary = context.map(e => `${e.word}${e.meaning ? ': ' + e.meaning : ''}`);
    const signature = ctx.fingerprint(text, vocabulary);
    if (r.polished && r.polishSignature === signature) return r;
    return ctx.guard.run('cleanup', id, cleanupEstimate(text, vocabulary) * multiplier, async usageId => {
      ctx.busy.add(id);
      ctx.store.update(id, { status: 'polishing', error: '' });
      ctx.notify();
      try {
        const result = await ctx.api.polish(text, vocabulary);
        const updated = ctx.store.update(id, { status: 'ready', polished: result.text, polishSignature: signature });
        if (result.usage) {
          const u = result.usage;
          ctx.store.settle(
            usageId,
            (((u.promptTokenCount || 0) * 0.75 + ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) * 3.75) / 1e6) * multiplier,
            u,
          );
        }
        return updated;
      } catch (error) {
        ctx.store.update(id, { status: 'ready', error: error.message });
        throw error;
      } finally {
        ctx.busy.delete(id);
        ctx.notify();
      }
    });
  });
  handle('save:text', (id, text) => {
    if (ctx.busy.has(id)) throw new Error('Wait for this recording to finish processing before editing it.');
    if (typeof text !== 'string' || text.length > 100000) throw new Error('Text is too long.');
    const r = ctx.store.read(id);
    const correction = detectCorrection(r.polished || r.edited || r.normalized || r.transcript, text);
    let learned;
    if (correction) {
      learned = ctx.lexicon.add({
        word: correction.to,
        aliases: [correction.from],
        scope: r.context?.project || ctx.lexicon.currentProject(),
        source: 'Learned from your edit',
      });
    }
    ctx.store.update(id, { edited: text, polished: '', needsReview: false, title: text.slice(0, 70) || 'Untitled dictation' });
    ctx.notify();
    return { saved: true, learned };
  });

  // --- Settings, credentials, permissions & OS integration ---
  handle('settings:save', data => {
    const s = ctx.store.saveSettings(data);
    if (!s.voiceControls) ctx.hud?.hide();
    else ctx.hud?.showInactive();
    ctx.notify();
    return s;
  });
  handle('cloud:pause', paused => {
    ctx.guard.setPaused(paused);
    ctx.trayMenu();
    ctx.notify();
    return ctx.guard.snapshot();
  });
  handle('login:set', enabled => {
    setStartAtLogin(Boolean(enabled), process.execPath, ctx.loginArgs());
    ctx.setLoginEnabled(startsAtLogin(process.execPath, ctx.loginArgs()));
    ctx.notify();
    return ctx.getLoginEnabled();
  });
  handle('insertion:setup', async () => {
    systemPreferences.isTrustedAccessibilityClient(true);
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    return true;
  });
  handle('key:save', async value => {
    if (!validGeminiKey(value)) throw new Error('Enter a Gemini API key copied from Google AI Studio.');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('macOS secure storage is unavailable. The key was not saved.');
    const previous = ctx.getKey();
    ctx.setKey(value.trim());
    try {
      await ctx.api.verifyKey();
      fs.writeFileSync(ctx.keyFile(), safeStorage.encryptString(ctx.getKey()), { mode: 0o600 });
      ctx.setConnectionCheck({ state: 'ok', checkedAt: new Date().toISOString(), message: 'Gemini accepted the saved key.' });
    } catch (error) {
      ctx.setKey(previous);
      throw error;
    }
    ctx.notify();
    return true;
  });
  handle('key:remove', async () => {
    const answer = await dialog.showMessageBox(ctx.win, {
      type: 'question',
      message: 'Disconnect Gemini?',
      detail: 'Voice transcription will stop working until you reconnect the key. Your saved words will stay here.',
      buttons: ['Keep connected', 'Disconnect'],
      defaultId: 0,
      cancelId: 0,
    });
    if (answer.response !== 1) return false;
    ctx.setKey('');
    ctx.setConnectionCheck(null);
    if (fs.existsSync(ctx.keyFile())) fs.unlinkSync(ctx.keyFile());
    ctx.notify();
    return true;
  });
  handle('key:help', () => shell.openExternal('https://aistudio.google.com/api-keys'));

  // --- Audio files, clipboard & exports ---
  handle('audio', id => {
    const r = ctx.store.read(id);
    return { mimeType: r.mimeType, bytes: fs.readFileSync(ctx.store.audioPath(id)) };
  });
  handle('copy', text => {
    if (typeof text !== 'string' || text.length > 100000) throw new Error('Nothing to copy.');
    clipboard.writeText(text);
    return true;
  });
  handle('export', async (id, kind) => {
    const r = ctx.store.read(id);
    const isAudio = kind === 'audio';
    const filename = `diktat-${r.createdAt.slice(0, 10)}${isAudio ? (r.mimeType === 'audio/wav' ? '.wav' : '.webm') : '.txt'}`;
    const result = await dialog.showSaveDialog(ctx.win, { defaultPath: filename });
    if (result.canceled || !result.filePath) return false;
    if (isAudio) fs.copyFileSync(ctx.store.audioPath(id), result.filePath);
    else fs.writeFileSync(result.filePath, r.polished || r.edited || r.normalized || r.transcript, { mode: 0o600 });
    return true;
  });
  handle('show:files', () => shell.openPath(ctx.store.root));
  handle('audio:import', async () => {
    const selected = await dialog.showOpenDialog(ctx.win, {
      properties: ['openFile'],
      filters: [{ name: 'Audio', extensions: ['wav', 'webm'] }],
    });
    if (selected.canceled) return null;
    const file = selected.filePaths[0];
    if (fs.statSync(file).size > 100 * 1024 * 1024) throw new Error('Choose a recording smaller than 100 MB.');
    const r = ctx.store.import(file, path.basename(file), 0);
    ctx.store.update(r.id, { context: ctx.lexicon.context() });
    ctx.notify();
    return r;
  });
  handle('audio:duration', (id, seconds) => {
    if (ctx.busy.has(id) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
      throw new Error('Invalid audio duration.');
    }
    return ctx.store.update(id, { duration: seconds });
  });

  // --- Lexicon ---
  handle('lexicon:focus', project => {
    const data = ctx.lexicon.setFocus(project);
    ctx.notify();
    return data;
  });
  handle('lexicon:add', data => {
    const result = ctx.lexicon.add(data);
    ctx.notify();
    return result;
  });
  handle('lexicon:remove', id => {
    ctx.lexicon.remove(id);
    ctx.notify();
    return true;
  });
  handle('lexicon:demo', text => {
    if (typeof text !== 'string' || text.length > 20000) throw new Error('Example is too long.');
    return applyLexicon(text, ctx.lexicon.context().entries);
  });
}

module.exports = { registerIpcHandlers };
