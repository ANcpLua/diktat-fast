'use strict';
// No audio callback performs disk or network I/O. The worklet sends bounded
// frames to this queue; privileged networking stays in the main process.
class LiveCapture {
  constructor(id, api, onError) { Object.assign(this, { id, api, onError }); this.queue = Promise.resolve(); this.sequence = 0; this.pending = 0; this.failed = false; }
  async start(stream) {
    this.context = new AudioContext();
    await this.context.audioWorklet.addModule('../audio/live-audio-worklet.js');
    this.node = new AudioWorkletNode(this.context, 'dictation-capture');
    this.node.port.onmessage = ({ data }) => {
      if (['flushed', 'paused', 'resumed'].includes(data.type)) { this.acknowledge?.(data.type); return; }
      if (data.type !== 'audio' || this.failed) return;
      if (++this.pending > 20) { this.fail(new Error('Audio processing could not keep up. Your local recording is saved.')); return; }
      const sequence = this.sequence++;
      this.queue = this.queue.then(() => this.failed ? undefined : this.api.liveAudio(this.id, sequence, data.bytes)).catch(error => this.fail(error)).finally(() => this.pending--);
    };
    this.source = this.context.createMediaStreamSource(stream);
    this.mute = this.context.createGain(); this.mute.gain.value = 0;
    this.source.connect(this.node).connect(this.mute).connect(this.context.destination);
    await this.context.resume();
  }
  fail(error) { if (this.failed) return; this.failed = true; this.onError(error); }
  async control(type, expected) {
    if (!this.node || this.failed) throw new Error('The live stream is unavailable. Stop and save this draft.');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.acknowledge = null; reject(new Error('The microphone did not respond. Stop and save this draft.')); }, 1500);
      this.acknowledge = reply => { if (reply === expected) { clearTimeout(timer); this.acknowledge = null; resolve(); } };
      this.node.port.postMessage({ type });
    });
    await this.queue;
    if (this.failed) throw new Error('The live stream stopped. Review the saved draft.');
  }
  pause() { return this.control('pause', 'paused'); }
  resume() { return this.control('resume', 'resumed'); }
  async finish(cancel) {
    try {
      if (cancel) { this.failed = true; this.source?.disconnect(); }
      if (!cancel && this.node && !this.failed) {
        await this.control('flush', 'flushed');
      }
      await this.queue;
      if (this.failed && !cancel) throw new Error('The live stream stopped. Review the saved draft.');
    } finally {
      this.source?.disconnect(); this.node?.disconnect(); this.mute?.disconnect();
      if (this.context) await this.context.close().catch(() => {});
    }
  }
}
window.LiveCapture = LiveCapture;
