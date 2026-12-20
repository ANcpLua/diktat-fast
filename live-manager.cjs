'use strict';
const { GeminiLive, LIVE_LIMITS } = require('./live-core.cjs');
class LiveManager {
  constructor({ store, guard, getKey, settings, publish, makeSession = options => new GeminiLive(options) }) {
    Object.assign(this, { store, guard, getKey, settings, publish, makeSession });
    this.active = null;
  }
  start(id) {
    if (this.active) throw new Error('Finish the current live session first.');
    if (!this.getKey()) throw new Error('Connect Gemini in Settings before live dictation.');
    const entry = { id, session: null, result: null, error: null, events: [], lastSaved: 0, preview: '' };
    this.active = entry;
    const kind = this.store.read(id).origin === 'synthetic-test' ? 'pilot-live-test' : 'dictation-live';
    entry.job = this.guard.run(kind, id, LIVE_LIMITS.reservation, async usageID => {
      const session = entry.session = this.makeSession({ key: this.getKey(), settings: this.settings(this.store.read(id)) });
      session.on('status', event => { if (entry.events.length < 300) entry.events.push(event); this.publish({ id, kind: 'status', status: event.kind, phase: session.phase }); });
      session.on('preview', data => {
        entry.preview = data.text;
        if (performance.now() - entry.lastSaved > 500) { this.store.update(id, { livePreview: entry.preview }); entry.lastSaved = performance.now(); }
        this.publish({ id, kind: 'preview', ...data });
      });
      try {
        const result = entry.result = await session.done;
        const u = result.usage;
        if (Number.isFinite(u?.promptTokenCount) && Number.isFinite(u?.responseTokenCount)) this.store.settle(usageID, (u.promptTokenCount * 3.5 + u.responseTokenCount * 21) / 1e6, u);
        return result;
      } catch (error) { entry.error = error; throw error; }
    }).catch(error => {
      entry.error = error;
      this.store.update(id, { livePreview: entry.preview, error: error.message });
      this.publish({ id, kind: 'failure', message: error.message });
      return null;
    });
  }
  audio(id, sequence, bytes) {
    const e = this.active;
    if (e?.id !== id || !e.session || e.error) throw new Error(e?.error?.message || 'Live dictation is not active.');
    try { e.session.audio(sequence, bytes); }
    catch (error) { e.session.fail(error); throw error; }
  }
  async finish(id, cancel) {
    const e = this.active;
    if (e?.id !== id) throw new Error('No matching live session.');
    try {
      if (cancel) e.session?.cancel();
      else if (e.session) { try { await e.session.finish(); } catch {} }
      await e.job;
      const result = e.result;
      const text = result?.preview || result?.text || e.error?.partial || e.preview;
      const notice = e.error?.message || (cancel ? 'Cancelled. Audio and available words are saved as a draft.' : 'Live draft — review the last words before copying. You can transcribe the full saved audio if anything is missing.');
      return this.store.update(id, { status: 'saved', transcript: text, livePreview: '', draft: true, needsReview: true, title: text.slice(0, 70) || 'Live dictation', error: notice, liveEvents: e.events, liveCompletion: result?.completion || (cancel ? 'cancelled' : 'incomplete') });
    } finally { if (this.active === e) this.active = null; }
  }
}
module.exports = { LiveManager };
