const test = require('node:test');
const assert = require('node:assert/strict');
const { MacInsertion } = require('../src/macos/integration.cjs');
function fixture() {
  const native = Object.create(MacInsertion.prototype), events = [];
  native.matches = () => true; native.stringAttr = () => 'prompt: echo test';
  native.createKey = (_source, key, down) => ({ key, down }); native.release = () => {};
  native.post = (_tap, event) => events.push(event);
  const target = { pid: 1, element: {}, bundleId: 'com.mitchellh.ghostty' };
  return { native, target, events };
}
test('explicit submit requires evidence that the expected words appeared', async () => {
  const { native, target, events } = fixture();
  assert.equal(await native.submitVerified(target, 'echo test', 'prompt: '), true);
  assert.deepEqual(events.map(e => e.key), [36, 36]);
});
test('unknown apps and changed text field cannot submit', async () => {
  const { native, target, events } = fixture();
  assert.equal(await native.submitVerified({ ...target, bundleId: 'unknown' }, 'echo test', ''), false);
  native.matches = () => false;
  assert.equal(await native.submitVerified(target, 'echo test', ''), false);
  assert.deepEqual(events, []);
});
test('an unchanged or unreadable field never receives Return', async () => {
  const { native, target, events } = fixture();
  assert.equal(await native.submitVerified(target, 'echo test', 'prompt: echo test'), false);
  native.stringAttr = () => '';
  assert.equal(await native.submitVerified(target, 'echo test', ''), false);
  assert.deepEqual(events, []);
});
test('focus changes immediately before Return prevent submission', async () => {
  const { native, target, events } = fixture(); let count = 0;
  native.matches = () => ++count < 3;
  assert.equal(await native.submitVerified(target, 'echo test', 'prompt: '), false);
  assert.deepEqual(events, []);
});
