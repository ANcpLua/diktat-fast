/* Shared by the AudioWorklet and dependency-free conversion tests. */
(function (root) {
  class PCMFramer {
    constructor(inputRate, emit, outputRate = 16000, frameSamples = 1600) {
      if (!Number.isFinite(inputRate) || inputRate < outputRate) throw new Error('Unsupported microphone sample rate.');
      this.ratio = inputRate / outputRate; this.emit = emit; this.frameSamples = frameSamples;
      this.sum = 0; this.weight = 0; this.frame = []; this.inputSamples = 0; this.outputSamples = 0;
    }
    sample(value) {
      this.frame.push(Math.max(-32768, Math.min(32767, Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767)))));
      this.outputSamples++;
      if (this.frame.length === this.frameSamples) this.dispatch();
    }
    push(samples) {
      for (const raw of samples) {
        const value = Number.isFinite(raw) ? raw : 0; let left = 1; this.inputSamples++;
        while (left > 1e-9) {
          const portion = Math.min(left, this.ratio - this.weight);
          this.sum += value * portion; this.weight += portion; left -= portion;
          if (this.weight >= this.ratio - 1e-9) { this.sample(this.sum / this.weight); this.sum = 0; this.weight = 0; }
        }
      }
    }
    dispatch() {
      if (!this.frame.length) return;
      const bytes = new ArrayBuffer(this.frame.length * 2), view = new DataView(bytes);
      this.frame.forEach((value, i) => view.setInt16(i * 2, value, true)); this.frame = []; this.emit(bytes);
    }
    flush() { if (this.weight > 1e-9) { this.sample(this.sum / this.weight); this.weight = 0; this.sum = 0; } this.dispatch(); }
  }
  root.PCMFramer = PCMFramer;
  if (typeof module !== 'undefined') module.exports = { PCMFramer };
})(globalThis);
