'use strict';
const { EventEmitter } = require('node:events');
const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const LIVE_LIMITS = Object.freeze({ sampleRate: 16000, frameBytes: 3200, queueBytes: 64000, maxAudioBytes: 3840000, maxMs: 120000, finalMs: 3000, drainMs: 250, reservation: 0.10 });
class TranscriptReducer {
  constructor() { this.finals = []; this.seen = new Set(); this.interim = ''; }
  partial(text) { this.interim = String(text || '').slice(0, 64000); }
  final(id, text) {
    if (this.seen.has(id)) return;
    this.seen.add(id); this.finals.push(String(text || '')); this.interim = '';
    if (this.finals.join('').length > 64000) throw new Error('The transcript exceeded its size limit.');
  }
  text(includeInterim = true) { return [...this.finals, ...(includeInterim ? [this.interim] : [])].filter(Boolean).join(' ').replace(/\s+([.,!?;:])/g, '$1').trim(); }
}
function setupMessage(settings = {}) {
  return { setup: {
    model: 'models/gemini-3.5-transcribe-live',
    generationConfig: { responseModalities: ['TEXT'], maxOutputTokens: 2048 },
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    inputAudioTranscription: {
      languageCodes: settings.language === 'de' ? ['de-DE'] : settings.language === 'en' ? ['en-US'] : [],
      customVocabulary: (settings.vocabulary || []).slice(0, 100).map(s => String(s).slice(0, 100)),
      mode: 'VERBATIM'
    }
  } };
}
class GeminiLive extends EventEmitter {
  constructor({ key, settings, socketFactory = url => new WebSocket(url), now = () => performance.now(), finalMs = LIVE_LIMITS.finalMs, drainMs = LIVE_LIMITS.drainMs }) {
    super();
    if (!key) throw new Error('Connect Gemini before starting live dictation.');
    this.settings = settings; this.now = now; this.finalMs = finalMs; this.drainMs = drainMs;
    this.reducer = new TranscriptReducer(); this.queue = []; this.queuedBytes = 0;
    this.sequence = 0; this.totalBytes = 0; this.messageId = 0; this.phase = 'starting'; this.endSent = false; this.turnEnded = false;
    this.started = this.now();
    this.done = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    // A consumer may attach after setup; never create an unhandled rejection.
    this.done.catch(() => {});
    this.socket = socketFactory(ENDPOINT + '?key=' + encodeURIComponent(key));
    this.socket.addEventListener('open', () => { try { if (this.active()) this.send(setupMessage(this.settings)); } catch { this.fail(new Error('The live connection could not start. Your audio is saved.')); } });
    this.messageQueue = Promise.resolve();
    this.socket.addEventListener('message', event => {
      this.messageQueue = this.messageQueue.then(async () => {
        if (!this.active()) return;
        const raw = typeof event.data === 'string' ? event.data : event.data?.text ? await event.data.text() : Buffer.from(event.data).toString('utf8');
        if (raw.length > 1048576) throw new Error('Provider response was too large.');
        this.receive(JSON.parse(raw));
      }).catch(() => this.fail(new Error('The live service sent an unreadable response. Your audio is saved.')));
    });
    this.socket.addEventListener('error', () => this.fail(new Error('Could not connect to Gemini Live. Your audio is saved; there is no automatic retry.')));
    this.socket.addEventListener('close', event => {
      if (!this.active()) return;
      const error = new Error('The live connection closed before completion. Your audio and available words are saved.');
      if (event.code === 1008) error.status = 403;
      this.fail(error);
    });
    this.connectTimer = setTimeout(() => this.fail(new Error('Gemini Live did not become ready. Your audio is saved.')), 8000);
    this.limitTimer = setTimeout(() => this.fail(new Error('The two-minute live recording limit was reached. Your audio is saved.')), LIVE_LIMITS.maxMs + 1000);
  }
  active() { return !['complete', 'failed', 'cancelled'].includes(this.phase); }
  event(kind, extra = {}) { this.emit('status', { kind, at: this.now(), ...extra }); }
  send(message) {
    if (!this.active()) return;
    if (this.socket.readyState !== 1) throw new Error('The live connection is unavailable.');
    this.socket.send(JSON.stringify(message));
  }
  receive(message) {
    if (!this.active()) return;
    const id = ++this.messageId;
    if (message.error) {
      const error = new Error('Gemini Live rejected the session. Check model access, credit or quota.');
      error.status = Number(message.error.code) || 400; this.fail(error); return;
    }
    if (message.setupComplete && !this.ready) {
      clearTimeout(this.connectTimer); this.ready = true;
      this.send({ realtimeInput: { activityStart: {} } });
      this.event('connection-ready');
      for (const bytes of this.queue) this.sendBytes(bytes);
      this.queue = []; this.queuedBytes = 0;
      if (this.phase === 'finalizing') this.sendEnd(); else this.phase = 'recording';
    }
    if (message.usageMetadata) this.usage = message.usageMetadata;
    const content = message.serverContent;
    if (!content) return;
    if (content.interrupted) { this.fail(new Error('The live transcript was interrupted. Review the saved draft.')); return; }
    let changed = false;
    if (content.inputTranscription) {
      this.reducer.final(id, content.inputTranscription.text); changed = true; this.event('segment-final');
      if (this.endSent) this.finalAfterEnd = true;
    }
    if (content.interimInputTranscription) { this.reducer.partial(content.interimInputTranscription.text); changed = true; this.event('interim'); }
    if (changed) this.emit('preview', { text: this.reducer.text(), phase: this.phase });
    if (content.turnComplete && this.endSent) { this.turnEnded = true; this.event('turn-complete'); }
    if ((this.turnEnded || this.finalAfterEnd) && this.phase === 'finalizing') {
      clearTimeout(this.drainTimer);
      this.drainTimer = setTimeout(() => this.complete(), this.drainMs);
    }
  }
  sendBytes(bytes) {
    if (this.socket.bufferedAmount > LIVE_LIMITS.queueBytes * 1.5) throw new Error('The connection cannot keep up. Your recording is saved.');
    this.send({ realtimeInput: { audio: { data: bytes.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }
  audio(sequence, bytes) {
    if (!this.active() || this.phase === 'finalizing') throw new Error('This live recording has stopped.');
    const buffer = Buffer.from(bytes);
    if (sequence !== this.sequence || buffer.length === 0 || buffer.length > LIVE_LIMITS.frameBytes || buffer.length % 2) throw new Error('Invalid or out-of-order live audio.');
    if (this.totalBytes + buffer.length > LIVE_LIMITS.maxAudioBytes) throw new Error('The two-minute live audio limit was reached.');
    this.sequence++; this.totalBytes += buffer.length;
    if (sequence === 0) this.event('first-audio');
    if (this.ready) this.sendBytes(buffer);
    else {
      if (this.queuedBytes + buffer.length > LIVE_LIMITS.queueBytes) throw new Error('Connection startup took too long. Your audio is saved.');
      this.queue.push(buffer); this.queuedBytes += buffer.length;
    }
  }
  finish() {
    if (!this.active() || this.phase === 'finalizing') return this.done;
    this.phase = 'finalizing'; this.event('release');
    clearTimeout(this.limitTimer);
    this.finalTimer = setTimeout(() => this.fail(new Error('Finalization timed out. Available text is a partial draft; nothing was inserted.')), this.finalMs);
    try { if (this.ready) this.sendEnd(); } catch (error) { this.fail(error); }
    return this.done;
  }
  sendEnd() { if (this.endSent) return; this.endSent = true; this.send({ realtimeInput: { activityEnd: {} } }); this.event('audio-end-sent', { frames: this.sequence, bytes: this.totalBytes }); }
  complete() {
    if (!this.active() || !this.endSent || !(this.turnEnded || this.finalAfterEnd)) return;
    const text = this.reducer.text(false);
    this.phase = 'complete'; this.cleanup();
    // Input transcriptions are independent of turnComplete and have no per-utterance
    // acknowledgement in the documented API. A quiet interval is NOT proof of finality.
    // Keep needsReview true. The delivery layer may insert once on Stop when
    // the user has explicitly enabled insertion; it never sends a message.
    this.resolve({ text, preview: this.reducer.text(), verified: false, needsReview: true, usage: this.usage || null, completion: 'explicit stop followed by final-segment drain; input finality unverified' });
  }
  fail(error) {
    if (!this.active()) return;
    this.phase = 'failed'; error.partial = this.reducer.text(); this.cleanup(); this.event('failure', { status: error.status || 0 }); this.emit('failure', error.message); this.reject(error);
  }
  cancel() {
    if (!this.active()) return;
    this.phase = 'cancelled'; this.cleanup(); this.event('cancelled');
    this.resolve({ text: this.reducer.text(), cancelled: true, verified: false });
  }
  cleanup() {
    for (const timer of [this.connectTimer, this.limitTimer, this.finalTimer, this.drainTimer]) clearTimeout(timer);
    this.queue = []; this.queuedBytes = 0;
    try { this.socket.close(); } catch {}
  }
}
module.exports = { GeminiLive, TranscriptReducer, setupMessage, LIVE_LIMITS, ENDPOINT };
