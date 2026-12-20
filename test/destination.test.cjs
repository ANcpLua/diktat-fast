const test = require('node:test');
const assert = require('node:assert/strict');
const { TextDestination } = require('../src/macos/destination.cjs');
function fixture() {
  let front = 100, field = { pid: 100, element: 'first' }, now = 0;
  const released = [];
  const native = { frontPID: () => front, capture: () => front === 1 ? null : field, dispose: v => { if (v) released.push(v); } };
  const tracker = new TextDestination(native, 1, () => now);
  return { tracker, released, set: (pid, target, time = now) => { front = pid; field = target; now = time; } };
}
test('destination is captured before a slow microphone permission prompt', () => {
  const { tracker, set } = fixture(); tracker.prepare();
  set(300, { pid: 300, element: 'permission UI' }, 30000);
  tracker.prepare(); // Renderer acknowledgement must not replace Start's target.
  assert.deepEqual(tracker.takePrepared(), { pid: 100, element: 'first' });
});
test('starting without a text field never adopts a later unrelated field', () => {
  const { tracker, set } = fixture(); set(100, null); tracker.prepare();
  set(200, { pid: 200, element: 'unrelated' });
  assert.equal(tracker.takePrepared(), null);
});
test('clicking controls can retain a recent text field, but stale fields expire', () => {
  const { tracker, set } = fixture(); tracker.observe(); set(1, null, 500);
  assert.equal(tracker.ready(), true);
  assert.equal(tracker.takeCurrent().element, 'first');
  assert.equal(tracker.ready(), false);
  set(100, { pid: 100, element: 'second' }, 1000); tracker.observe(); set(1, null, 12000);
  assert.equal(tracker.ready(), false); assert.equal(tracker.takeCurrent(), null);
});
test('a different foreground app cannot use an older cached destination', () => {
  const { tracker, set } = fixture(); tracker.observe(); set(200, null);
  assert.equal(tracker.takeCurrent(), null); tracker.observe(); assert.equal(tracker.ready(), false);
});
test('canceling startup releases the pending native reference', () => {
  const { tracker, released } = fixture(); tracker.prepare(); tracker.cancel();
  assert.equal(released.length, 1); assert.equal(tracker.prepared, false);
});
