// Keeps native element references only, never reads the user's text.
class TextDestination {
  constructor(native, selfPID = process.pid, now = Date.now) {
    this.native = native; this.selfPID = selfPID; this.now = now;
    this.recent = null; this.recentAt = 0; this.pending = null; this.prepared = false;
  }
  observe() {
    if (!this.native) return;
    if (this.native.frontPID() === this.selfPID) return;
    const next = this.native.capture();
    this.native.dispose(this.recent); this.recent = next; this.recentAt = this.now();
  }
  ready() { return Boolean(this.recent && this.now() - this.recentAt < 10000); }
  takeCurrent() {
    if (!this.native) return null;
    const current = this.native.capture();
    if (current) return current;
    if (this.native.frontPID() === this.selfPID && this.ready()) {
      const recent = this.recent; this.recent = null; return recent;
    }
    return null;
  }
  prepare() {
    if (this.prepared) return;
    this.prepared = true; this.pending = this.takeCurrent();
  }
  takePrepared() {
    if (!this.prepared) this.prepare();
    const target = this.pending; this.pending = null; this.prepared = false; return target;
  }
  cancel() { this.native?.dispose(this.pending); this.pending = null; this.prepared = false; }
  dispose() { this.cancel(); this.native?.dispose(this.recent); this.recent = null; }
}
module.exports = { TextDestination };
