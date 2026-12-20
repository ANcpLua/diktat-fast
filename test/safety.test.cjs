const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, atomicJSON, cleanSettings } = require('../src/core/storage.cjs');
const { Gemini, recordingEstimate } = require('../src/core/gemini.cjs');
const { CloudGuard, LIMITS } = require('../src/guards/cloud-guard.cjs');
const { MacInsertion, insertionText } = require('../src/macos/integration.cjs');
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diktat-safety-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: new Store(root) };
}

test('concurrent recordings cannot start two cloud jobs; reservation survives a restart', async t => {
  const { root, store } = setup(t), guard = new CloudGuard(store);
  let release;
  const first = guard.run('transcription', 'first', .01, () => new Promise(resolve => { release = resolve; }));
  let secondRan = false;
  await assert.rejects(guard.run('transcription', 'second', .01, () => { secondRan = true; }), /Another cloud request/);
  assert.equal(secondRan, false);
  assert.equal(new Store(root).ledger.length, 1);
  release('complete'); assert.equal(await first, 'complete'); assert.equal(guard.active, false);
});

test('settlement does not refund the conservative rolling daily reservation', async t => {
  const { root, store } = setup(t);
  store.ledger = [{ createdAt: new Date(Date.now() - 120000).toISOString(), cost: .001, reservedCost: 2.999 }];
  atomicJSON(path.join(root, 'usage.json'), store.ledger);
  let called = false;
  await assert.rejects(new CloudGuard(new Store(root)).run('transcription', 'next', .01, () => { called = true; }), /rolling daily/);
  assert.equal(called, false);
});

test('rolling 30-day protection applies across calendar months', async t => {
  const { store } = setup(t);
  const now = Date.parse('2026-10-01T00:00:00Z');
  store.ledger = [{ createdAt: '2026-09-28T00:00:00Z', cost: 14.999 }];
  await assert.rejects(new CloudGuard(store, () => now).run('cleanup', 'next', .01, () => assert.fail()), /rolling 30-day/);
});

test('rate limits and provider cooldown survive app restarts', async t => {
  const { root, store } = setup(t);
  let guard = new CloudGuard(store);
  for (let i = 0; i < LIMITS.perMinute; i++) await guard.run('cleanup', 'id', .01, async () => {});
  guard = new CloudGuard(new Store(root));
  await assert.rejects(guard.run('cleanup', 'id', .01, () => assert.fail()), /six-request/);
  store.ledger = []; atomicJSON(path.join(root, 'usage.json'), []);
  guard = new CloudGuard(store);
  await assert.rejects(guard.run('transcription', 'id', .01, async () => { const e = new Error('quota'); e.status = 429; throw e; }), /quota/);
  const reloaded = new Store(root);
  assert.equal(reloaded.ledger[0].cost, .01);
  await assert.rejects(new CloudGuard(reloaded).run('transcription', 'id', .01, () => assert.fail()), /cooling down/);
});

test('invalid estimates, corrupted usage and clock rollback stop requests', async t => {
  const { store } = setup(t), guard = new CloudGuard(store);
  for (const value of [NaN, Infinity, -1, 0, .11]) await assert.rejects(guard.run('cleanup', 'id', value, () => assert.fail()), /estimate limit/);
  store.ledger = [{ createdAt: new Date().toISOString(), cost: NaN }];
  await assert.rejects(guard.run('cleanup', 'id', .01, () => assert.fail()), /could not be verified/);
  store.ledger = [{ createdAt: new Date(Date.now() + 60000).toISOString(), cost: .01 }];
  await assert.rejects(guard.run('cleanup', 'id', .01, () => assert.fail()), /clock moved backwards/);
});

test('paused and damaged guard state preserve the ability to save local recordings', async t => {
  const { root, store } = setup(t), guard = new CloudGuard(store);
  guard.setPaused(true);
  await assert.rejects(new CloudGuard(store).run('cleanup', 'id', .01, () => assert.fail()), /paused/);
  const r = store.create(); store.append(r.id, Buffer.from('local audio'), 1, 0); store.finish(r.id, 1, true);
  assert.equal(fs.readFileSync(store.audioPath(r.id), 'utf8'), 'local audio');
  fs.writeFileSync(path.join(root, 'cloud-guard.json'), '{broken');
  assert.equal(new CloudGuard(store).snapshot().paused, true);
});

test('Google origin is checked before reading the credential', async () => {
  const client = new Gemini(() => assert.fail('Credential must stay untouched'), () => assert.fail('No request permitted'));
  for (const url of ['https://example.org/', 'http://generativelanguage.googleapis.com/', 'https://user@generativelanguage.googleapis.com/']) await assert.rejects(client.request(url), /Only the Google/);
});

test('budget migration and invalid recording lengths keep conservative limits', () => {
  assert.equal(cleanSettings({ budget: 100 }).budget, 90);
  assert.equal(cleanSettings({ budget: 80 }).budget, 80);
  assert.throws(() => recordingEstimate(NaN), /verified/);
  assert.equal(recordingEstimate(600), .1);
});

test('the user-selected monthly budget persists and governs rolling reservations', async t => {
  const { root, store } = setup(t); store.saveSettings({ budget: 80 });
  const reloaded = new Store(root), now = Date.now();
  assert.equal(reloaded.settings.budget, 80);
  reloaded.ledger = [{ createdAt: new Date(now - 2 * 86400000).toISOString(), cost: 15, reservedCost: 79.95 }];
  const guard = new CloudGuard(reloaded, () => now);
  assert.equal(guard.snapshot().limits.rollingMonthUSD, 80);
  await assert.rejects(guard.run('dictation-live', 'over', .1, () => assert.fail()), /\$80 rolling 30-day/);
  await guard.run('cleanup', 'under', .01, async () => {});
  assert.equal(guard.snapshot().limits.dailyUSD, 3);
});

test('automatic insertion removes command-submitting newlines and control characters', () => {
  assert.equal(insertionText('  git status\r\nrm\t-x\u2028echo\u2029hello\x1b\x00 '), 'git status rm -x echo hello');
  assert.equal(insertionText('Prüfe C# und .NET — Grüße!'), 'Prüfe C# und .NET — Grüße!');
});

test('changing apps during transcription prevents automatic paste', async () => {
  const insertion = Object.create(MacInsertion.prototype);
  insertion.trusted = () => true; insertion.frontPID = () => 200;
  insertion.post = () => assert.fail('Must not post a key event');
  assert.equal(await insertion.paste({ pid: 100, element: {} }, 'text', { writeText: () => assert.fail('Must not overwrite clipboard') }), false);
});

test('changing text fields during transcription prevents automatic paste', async () => {
  const insertion = Object.create(MacInsertion.prototype);
  insertion.trusted = () => true; insertion.frontPID = () => 100;
  insertion.capture = () => ({ pid: 100, element: 'new field' });
  insertion.equal = (a, b) => a === b; let released = false;
  insertion.dispose = () => { released = true; };
  assert.equal(await insertion.paste({ pid: 100, element: 'old field' }, 'text', { writeText: () => assert.fail() }), false);
  assert.equal(released, true);
});

test('Stop from the voice controls can restore only the captured app and field', async () => {
  const insertion = Object.create(MacInsertion.prototype);
  const target = { pid: 100, element: 'chat composer' }; let front = process.pid;
  insertion.trusted = () => true;
  insertion.matches = value => value === target && front === 100;
  insertion.frontPID = () => front;
  insertion.activateTarget = pid => { assert.equal(pid, 100); front = 100; return true; };
  insertion.paste = async (value, text) => { assert.equal(value, target); assert.equal(front, 100); assert.equal(text, 'my words'); return true; };
  assert.equal(await insertion.pasteFromControls(target, 'my words', {}), true);
});

test('Stop cannot activate an old destination after a switch to another app or field', async () => {
  const insertion = Object.create(MacInsertion.prototype), target = { pid: 100, element: 'original composer' };
  insertion.activateTarget = () => assert.fail('Must not switch applications');
  insertion.paste = () => assert.fail('Must not type anywhere');
  insertion.trusted = () => true; insertion.frontPID = () => 200;
  assert.equal(await insertion.pasteFromControls(target, 'words', {}), false);
  insertion.matches = () => false; insertion.frontPID = () => 100;
  assert.equal(await insertion.pasteFromControls(target, 'words', {}), false);
});

test('a denied app activation leaves insertion for the clipboard fallback', async () => {
  const insertion = Object.create(MacInsertion.prototype);
  insertion.trusted = () => true; insertion.frontPID = () => process.pid;
  insertion.activateTarget = () => false; insertion.paste = () => assert.fail('No successful activation');
  assert.equal(await insertion.pasteFromControls({ pid: 100, element: 'field' }, 'words', {}), false);
});

test('asynchronous app activation waits for the captured field to regain focus', async () => {
  const insertion = Object.create(MacInsertion.prototype); let front = process.pid, checks = 0;
  const target = { pid: 100, element: 'field' };
  insertion.trusted = () => true; insertion.frontPID = () => front;
  insertion.activateTarget = () => true;
  insertion.matches = () => { if (++checks > 2) front = 100; return front === 100; };
  insertion.paste = () => true;
  assert.equal(await insertion.pasteFromControls(target, 'words', {}), true);
  assert.equal(checks, 3);
});

test('switching to another app during focus restoration cancels the paste', async () => {
  const insertion = Object.create(MacInsertion.prototype); let front = process.pid;
  insertion.trusted = () => true; insertion.frontPID = () => front;
  insertion.activateTarget = () => true;
  insertion.matches = () => { front = 200; return false; };
  insertion.paste = () => assert.fail('Must not paste after a user app switch');
  assert.equal(await insertion.pasteFromControls({ pid: 100, element: 'field' }, 'words', {}), false);
});
