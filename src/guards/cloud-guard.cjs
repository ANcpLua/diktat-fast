const fs = require('node:fs');
const path = require('node:path');
const { atomicJSON } = require('../core/storage.cjs');

// These local limits contain bugs in Diktat. They do not constrain a stolen
// Google key used outside this process, or replace Google's project cap.
const LIMITS = Object.freeze({ perMinute: 6, dailyUSD: 3, rollingMonthUSD: 15, perJobUSD: 0.10, cooldownMs: 15 * 60 * 1000 });
class CloudGuard {
  constructor(store, now = Date.now) {
    this.store = store; this.now = now; this.active = false;
    this.file = path.join(store.root, 'cloud-guard.json');
    this.state = { paused: false, pauseUntil: 0, failures: 0 };
    try {
      if (fs.existsSync(this.file)) {
        const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (typeof saved.paused !== 'boolean' || !Number.isFinite(saved.pauseUntil) || !Number.isFinite(saved.failures)) throw new Error();
        this.state = saved;
      }
    } catch { this.state = { paused: true, pauseUntil: 0, failures: 0, reason: 'Cloud safety settings need attention. Recording is still available.' }; }
  }
  save() { atomicJSON(this.file, this.state); }
  snapshot() { return { ...this.state, active: this.active, limits: { ...LIMITS, rollingMonthUSD: this.store.settings.budget } }; }
  setPaused(paused) { this.state.paused = Boolean(paused); this.save(); }
  async run(kind, id, estimate, task) {
    if (this.active) throw new Error('Another cloud request is running. Your recording is saved.');
    const now = this.now();
    if (this.state.paused) throw new Error('Cloud transcription is paused in Settings. Recording stays available.');
    if (now < this.state.pauseUntil) throw new Error('Cloud requests are cooling down after a provider error. Your recording is saved.');
    if (!Number.isFinite(estimate) || estimate <= 0 || estimate > LIMITS.perJobUSD) throw new Error('This request exceeds the app’s per-request estimate limit. Your recording is saved.');
    const ledger = this.store.ledger;
    if (!Array.isArray(ledger) || ledger.some(e => !Number.isFinite(e.cost) || e.cost < 0 || !Number.isFinite(Date.parse(e.createdAt)) || (e.reservedCost !== undefined && (!Number.isFinite(e.reservedCost) || e.reservedCost < 0)))) throw new Error('Cloud usage history could not be verified. Your audio is saved; cloud requests are stopped.');
    if (ledger.some(e => Date.parse(e.createdAt) > now + 5000)) throw new Error('The clock moved backwards. Cloud requests are stopped until the saved usage time is reached.');
    const recent = ms => ledger.filter(e => now - Date.parse(e.createdAt) < ms);
    const charged = entries => entries.reduce((total, e) => total + Math.max(e.cost, e.reservedCost || 0), 0);
    if (recent(60000).length >= LIMITS.perMinute) throw new Error('The six-request-per-minute safety limit was reached. Your audio is saved.');
    if (charged(recent(86400000)) + estimate > LIMITS.dailyUSD) throw new Error('The $3 rolling daily estimate limit was reached. Your audio is saved.');
    if (charged(recent(30 * 86400000)) + estimate > this.store.settings.budget + 1e-9) throw new Error(`The $${this.store.settings.budget} rolling 30-day estimate limit was reached. Your audio is saved.`);
    // Reserve synchronously before any asynchronous work: concurrent callers
    // cannot both pass this check, and a crash keeps the reservation charged.
    this.active = true;
    try {
      const reservation = this.store.reserve(kind, id, estimate);
      const result = await task(reservation);
      this.state.failures = 0; this.save();
      return result;
    } catch (error) {
      this.state.failures++;
      if ([401, 402, 403, 429].includes(error.status) || this.state.failures >= 3) this.state.pauseUntil = now + LIMITS.cooldownMs;
      this.save();
      throw error;
    } finally { this.active = false; }
  }
}
module.exports = { CloudGuard, LIMITS };
