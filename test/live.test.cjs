const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GeminiLive, TranscriptReducer, LIVE_LIMITS } = require('../src/live/session.cjs');
const { PCMFramer } = require('../src/renderer/audio/pcm.js');
const { Store, atomicJSON } = require('../src/core/storage.cjs');
const { TrialGuard } = require('../src/guards/trial-guard.cjs');
const { LiveManager } = require('../src/live/manager.cjs');
class FakeSocket extends EventEmitter {
  constructor() { super(); this.sent = []; this.readyState = 0; this.bufferedAmount = 0; }
  addEventListener(...args) { this.on(...args); }
  open() { this.readyState = 1; this.emit('open'); }
  send(value) { this.sent.push(JSON.parse(value)); }
  message(value) { this.emit('message', { data: JSON.stringify(value) }); }
  close() { this.readyState = 3; this.emit('close', { code: 1000 }); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, options = {}) {
  const socket = new FakeSocket();
  const session = new GeminiLive({ key: 'fake-test-key', settings: {}, socketFactory: () => socket, finalMs: 80, drainMs: 5, ...options });
  t.after(() => session.cancel());
  return { socket, session };
}
function localStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diktat-fast-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new Store(root);
}
test('resampling preserves one second and the trailing partial frame at 44.1 and 48 kHz', () => {
  for (const rate of [44100, 48000, 16000]) {
    const output = [];
    const framer = new PCMFramer(rate, b => output.push(Buffer.from(b)));
    const signal = Float32Array.from({ length: rate + 30 }, (_, i) => Math.sin(i * .01));
    for (let i = 0; i < signal.length; i += 128) framer.push(signal.subarray(i, i + 128));
    framer.flush();
    assert.equal(Buffer.concat(output).length / 2, Math.ceil(signal.length * 16000 / rate));
    assert.ok(output.every(b => b.length <= 3200 && b.length % 2 === 0));
    const whole = []; const alternate = new PCMFramer(rate, b => whole.push(Buffer.from(b))); alternate.push(signal); alternate.flush();
    assert.deepEqual(Buffer.concat(output), Buffer.concat(whole));
  }
});
test('PCM clamps samples, encodes little endian, and handles nonfinite input', () => {
  const chunks = []; const framer = new PCMFramer(16000, b => chunks.push(Buffer.from(b)));
  framer.push([2, -2, NaN, 0]); framer.flush();
  assert.deepEqual([...chunks[0]], [255,127,0,128,0,0,0,0]);
});
test('interim revisions replace; repeated final phrases remain; duplicate IDs do not append', () => {
  const r = new TranscriptReducer(); r.partial('he'); r.partial('hello'); assert.equal(r.text(), 'hello');
  r.final('1', 'hello'); r.final('1', 'hello'); r.final('2', 'hello'); assert.equal(r.text(), 'hello hello');
});
test('audio waits for setup and stop flushes queued audio before activityEnd', async t => {
  const { socket, session } = fixture(t);
  session.audio(0, Buffer.alloc(3200)); session.audio(1, Buffer.alloc(100));
  session.finish(); socket.open(); assert.equal(socket.sent.length, 1);
  socket.message({ setupComplete: {} }); await tick();
  assert.ok(socket.sent[1].realtimeInput.activityStart);
  assert.equal(Buffer.from(socket.sent[2].realtimeInput.audio.data, 'base64').length, 3200);
  assert.equal(Buffer.from(socket.sent[3].realtimeInput.audio.data, 'base64').length, 100);
  assert.ok(socket.sent[4].realtimeInput.activityEnd);
  assert.ok(socket.sent.every(m => !m.realtimeInput?.audioStreamEnd));
  socket.message({ serverContent: { inputTranscription: { text: 'hello' }, turnComplete: true } });
  const result = await session.done; assert.equal(result.text, 'hello'); assert.equal(result.verified, false); assert.equal(result.needsReview, true);
});
test('a final segment during recording does not end the utterance', async t => {
  const { socket, session } = fixture(t); socket.open(); socket.message({ setupComplete: {} }); await tick();
  socket.message({ serverContent: { inputTranscription: { text: 'yes' }, turnComplete: true } }); await tick();
  assert.equal(session.phase, 'recording'); session.audio(0, Buffer.alloc(3200));
  session.finish(); socket.message({ serverContent: { turnComplete: true } });
  socket.message({ serverContent: { inputTranscription: { text: 'yes' } } });
  assert.equal((await session.done).text, 'yes yes');
});
test('the real transcription protocol can provide a post-stop final without model turnComplete', async t => {
  const { socket, session } = fixture(t); socket.open(); socket.message({ setupComplete: {} }); await tick();
  session.audio(0, Buffer.alloc(3200)); session.finish();
  socket.message({ serverContent: { inputTranscription: { text: 'blue green orange' } } });
  const result = await session.done;
  assert.equal(result.text, 'blue green orange'); assert.equal(result.verified, false); assert.equal(result.needsReview, true);
});
test('startup queue is bounded and cancellation never replays queued audio', async t => {
  const { socket, session } = fixture(t);
  for (let i = 0; i < 20; i++) session.audio(i, Buffer.alloc(3200));
  assert.throws(() => session.audio(20, Buffer.alloc(3200)), /startup/);
  session.cancel(); socket.open(); socket.message({ setupComplete: {} }); await tick();
  assert.equal(socket.sent.length, 0); assert.equal((await session.done).cancelled, true);
});
test('disconnect preserves partial words and does not retry', async t => {
  const { socket, session } = fixture(t); socket.open(); socket.message({ setupComplete: {} });
  socket.message({ serverContent: { interimInputTranscription: { text: 'keep these words' } } }); await tick();
  socket.close(); await assert.rejects(session.done, error => error.partial === 'keep these words');
  assert.equal(socket.sent.filter(x => x.setup).length, 1);
});
test('finalization timeout preserves partial words and never marks them verified', async t => {
  const { socket, session } = fixture(t, { finalMs: 10 }); socket.open(); socket.message({ setupComplete: {} });
  socket.message({ serverContent: { interimInputTranscription: { text: 'tail' } } }); await tick();
  await assert.rejects(session.finish(), error => /timed out/.test(error.message) && error.partial === 'tail');
});
test('out-of-order frames, oversize frames and slow transports cannot silently lose audio', async t => {
  const { socket, session } = fixture(t); socket.open(); socket.message({ setupComplete: {} }); await tick();
  assert.throws(() => session.audio(1, Buffer.alloc(3200)), /out-of-order/);
  assert.throws(() => session.audio(0, Buffer.alloc(3202)), /out-of-order/);
  socket.bufferedAmount = LIVE_LIMITS.queueBytes * 2;
  assert.throws(() => session.audio(0, Buffer.alloc(3200)), /cannot keep up/);
});
test('pilot allowance survives restart, settlement and calendar changes', async t => {
  const store = localStore(t);
  store.ledger = [{ kind: 'live-transcription', createdAt: '2025-01-01T00:00:00Z', cost: .001, reservedCost: .95 }];
  atomicJSON(path.join(store.root, 'usage.json'), store.ledger);
  await assert.rejects(new TrialGuard(new Store(store.root)).run('pilot-live-test', 'id', .1, () => assert.fail()), /pilot allowance/);
});
test('ordinary dictation retains daily guards and does not consume the diagnostic allowance', async t => {
  const store = localStore(t), guard = new TrialGuard(store);
  store.ledger = [{ kind: 'live-transcription', createdAt: '2025-01-01T00:00:00Z', cost: .01, reservedCost: 1 }];
  await guard.run('dictation-live', 'normal', .1, async () => {});
  assert.equal(guard.reserved(), 1);
  await assert.rejects(guard.run('pilot-live-test', 'diagnostic', .1, () => assert.fail()), /pilot allowance/);
  store.ledger.push({ kind: 'dictation-live', createdAt: new Date().toISOString(), cost: 2.9 });
  await assert.rejects(guard.run('dictation-live', 'normal', .1, () => assert.fail()), /rolling daily/);
});
test('restart exposes persisted live words even when interrupted after audio was saved', t => {
  const store = localStore(t), r = store.create();
  store.append(r.id, Buffer.from('audio'), 1, 0); store.finish(r.id, 1);
  store.update(r.id, { live: true, livePreview: 'recover these words' });
  const recovered = new Store(store.root).read(r.id);
  assert.equal(recovered.transcript, 'recover these words'); assert.equal(recovered.needsReview, true); assert.equal(recovered.recovered, true);
});
test('manager saves a cancelled live draft beside the original audio', async t => {
  const store = localStore(t), events = []; const { socket, session } = fixture(t);
  const manager = new LiveManager({ store, guard: new TrialGuard(store), getKey: () => 'fake', settings: () => ({}), publish: e => events.push(e), makeSession: () => session });
  const r = store.create(); store.append(r.id, Buffer.from('saved audio'), 1, 0);
  manager.start(r.id); socket.open(); socket.message({ setupComplete: {} });
  socket.message({ serverContent: { interimInputTranscription: { text: 'recover me' } } }); await tick();
  store.finish(r.id, 1, true); const result = await manager.finish(r.id, true);
  assert.equal(result.transcript, 'recover me'); assert.equal(result.needsReview, true); assert.equal(result.draft, true);
  assert.equal(fs.readFileSync(store.audioPath(r.id), 'utf8'), 'saved audio');
  assert.equal(manager.active, null); assert.equal(store.ledger[0].reservedCost, .1);
});
