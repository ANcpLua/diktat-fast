'use strict';
const { CloudGuard } = require('./cloud-guard.cjs');
// The $1 allowance is for development diagnostics. Everyday dictation retains
// all inherited CloudGuard limits. Legacy live-transcription entries were the
// setup tests, and remain charged without rewriting the historical ledger.
const isTest = kind => kind === 'live-transcription' || String(kind).startsWith('pilot-');
class TrialGuard extends CloudGuard {
  reserved() { return this.store.ledger.filter(e => isTest(e.kind)).reduce((n, e) => n + Math.max(e.cost, e.reservedCost || 0), 0); }
  snapshot() { return { ...super.snapshot(), trialLimit: 1, trialReserved: this.reserved() }; }
  async run(kind, id, estimate, task) {
    if (isTest(kind) && (!Number.isFinite(this.reserved()) || this.reserved() + estimate > 1 + 1e-9)) throw new Error('The $1 pilot allowance for diagnostics is used. Your saved recordings remain available.');
    return super.run(kind, id, estimate, task);
  }
}
module.exports = { TrialGuard };
