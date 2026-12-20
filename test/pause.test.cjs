const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PCMFramer } = require('../src/renderer/audio/pcm.js');

function captureHarness() {
  let Processor;
  class AudioWorkletProcessor { constructor() { this.port = {}; } }
  const worklet = vm.createContext({ AudioWorkletProcessor, PCMFramer, sampleRate: 48000, registerProcessor: (_name, constructor) => { Processor = constructor; } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/audio/live-audio-worklet.js'), 'utf8').replace("import './pcm.js';", ''), worklet);
  class AudioContext {
    constructor() { this.audioWorklet = { addModule: async () => {} }; this.destination = {}; this.closed = false; }
    createMediaStreamSource() { return { connect: node => node, disconnect() {} }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    async resume() {}
    async close() { this.closed = true; }
  }
  class AudioWorkletNode {
    constructor() {
      this.processor = new Processor();
      this.port = { postMessage: data => queueMicrotask(() => this.processor.port.onmessage({ data })) };
      this.processor.port.postMessage = data => queueMicrotask(() => this.port.onmessage({ data }));
    }
    connect(node) { return node; }
    disconnect() {}
  }
  const page = vm.createContext({ window: {}, AudioContext, AudioWorkletNode, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/audio/live-capture.js'), 'utf8'), page);
  const packets = [];
  const capture = new page.window.LiveCapture('recording-id', { liveAudio: async (id, seq, bytes) => packets.push({ id, seq, bytes: Buffer.from(bytes) }) }, error => { throw error; });
  return { capture, packets };
}

test('pause drains prior audio, discards paused input and resumes the same ordered stream', async () => {
  const { capture, packets } = captureHarness(); await capture.start({});
  const process = value => capture.node.processor.process([[new Float32Array(2400).fill(value)]]);
  process(.25); await capture.pause();
  assert.equal(packets.length, 1); assert.equal(packets[0].bytes.length, 1600);
  for (let i = 0; i < 20; i++) process(.9);
  assert.equal(capture.node.processor.framer.inputSamples, 2400);
  assert.equal(packets.length, 1);
  await capture.resume(); process(-.25); await capture.finish(false);
  assert.equal(capture.context.closed, true);
  assert.deepEqual(packets.map(p => p.seq), [0, 1]);
  assert.ok(packets.every(p => p.id === 'recording-id'));
  assert.equal(packets[0].bytes.readInt16LE(0), 8192);
  assert.equal(packets[1].bytes.readInt16LE(0), -8192);
  assert.equal(capture.node.processor.framer.inputSamples, 4800);
});

test('Stop & Save while paused completes without resuming or sending more audio', async () => {
  const { capture, packets } = captureHarness(); await capture.start({});
  capture.node.processor.process([[new Float32Array(4800).fill(.5)]]);
  await capture.pause(); const before = packets.length;
  capture.node.processor.process([[new Float32Array(4800).fill(.9)]]);
  await capture.finish(false);
  assert.equal(packets.length, before); assert.equal(capture.context.closed, true);
  assert.equal(capture.node.processor.process([]), false);
});

test('cancelling a paused capture closes the audio context and never replays audio', async () => {
  const { capture, packets } = captureHarness(); await capture.start({});
  await capture.pause(); await capture.finish(true);
  assert.equal(capture.context.closed, true); assert.equal(packets.length, 0);
});
