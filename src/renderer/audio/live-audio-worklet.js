import './pcm.js';
class DictationCapture extends AudioWorkletProcessor {
  constructor() {
    super(); this.stopped = false; this.paused = false;
    this.framer = new globalThis.PCMFramer(sampleRate, bytes => this.port.postMessage({ type: 'audio', bytes }, [bytes]));
    this.port.onmessage = ({ data }) => {
      if (this.stopped) return;
      if (data?.type === 'pause') {
        this.paused = true; this.framer.flush();
        this.port.postMessage({ type: 'paused' });
      } else if (data?.type === 'resume') {
        this.paused = false; this.port.postMessage({ type: 'resumed' });
      } else if (data?.type === 'flush') {
        this.stopped = true; this.framer.flush();
        this.port.postMessage({ type: 'flushed', samples: this.framer.inputSamples });
      }
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    if (this.paused) return true;
    const channels = inputs[0];
    if (channels?.length) {
      if (channels.length === 1) this.framer.push(channels[0]);
      else { const mono = new Float32Array(channels[0].length); for (const channel of channels) for (let i=0;i<mono.length;i++) mono[i] += channel[i] / channels.length; this.framer.push(mono); }
    }
    return true;
  }
}
registerProcessor('dictation-capture', DictationCapture);
