const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { LocalBridge, request, locations, authenticated } = require('../src/bridge/server.cjs');
const { DiagnosticLog, setupReport } = require('../src/core/diagnostics.cjs');
const { handle, TOOLS } = require('../src/bridge/cli.cjs');
async function fixture(t) {
  const root = fs.mkdtempSync('/tmp/dkt-bridge-');
  const seen = [];
  const bridge = new LocalBridge(root, { status: () => ({ phase: 'Ready' }), control: action => { seen.push(action); return { action }; } }, new DiagnosticLog(root));
  await bridge.start();
  t.after(() => { bridge.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, bridge, seen };
}
function raw(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath); let result = '';
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'));
    socket.on('data', value => result += value);
    socket.on('error', reject); socket.on('end', () => resolve(JSON.parse(result)));
  });
}
test('local bridge authenticates and creates private socket and credential files', async t => {
  const { root, bridge } = await fixture(t);
  assert.deepEqual(await request('status', undefined, root), { phase: 'Ready' });
  for (const item of ['socket', 'token']) assert.equal(fs.statSync(bridge.paths[item]).mode & 0o777, 0o600);
  assert.equal(fs.statSync(bridge.paths.dir).mode & 0o777, 0o700);
});
test('missing authentication and arbitrary commands never reach the controller', async t => {
  const { root, bridge, seen } = await fixture(t);
  assert.equal((await raw(bridge.paths.socket, { method: 'control', action: 'start' })).error, 'BRIDGE_AUTH_REQUIRED');
  const token = fs.readFileSync(locations(root).token, 'utf8');
  for (const action of ['stop-send', 'exec', 'insert', 'submit', 'rm -rf']) {
    assert.equal((await raw(bridge.paths.socket, { token, method: 'control', action })).error, 'UNKNOWN_CONTROL');
  }
  assert.equal((await raw(bridge.paths.socket, { token, method: 'control', action: 'stop', text: 'extra' })).error, 'UNKNOWN_CONTROL');
  assert.deepEqual(seen, []);
  assert.deepEqual(await request('control', 'stop', root), { action: 'stop' });
});
test('oversized requests are rejected before dispatch', async t => {
  const { bridge, seen } = await fixture(t);
  assert.equal((await raw(bridge.paths.socket, { method: 'control', action: 'start', token: 'x'.repeat(9000) })).error, 'REQUEST_TOO_LARGE');
  assert.equal(seen.length, 0);
});
test('a token with broad file permissions is never used', async t => {
  const { root, bridge } = await fixture(t);
  fs.chmodSync(bridge.paths.token, 0o644);
  await assert.rejects(request('status', undefined, root), /bridge is not ready/);
});
test('MCP discovery works without starting Diktat or reading its saved text', async () => {
  const noCall = () => assert.fail('Discovery must not connect to the app');
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' }, noCall);
  assert.equal(init.result.serverInfo.name, 'diktat-fast');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, noCall);
  assert.equal(list.result.tools.length, 6);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, noCall), null);
  assert.equal(TOOLS.find(t => t.name === 'diktat_control').annotations.readOnlyHint, false);
});
test('MCP rejects submission and arbitrary payloads; failures reveal no raw errors', async () => {
  let called = 0;
  const call = async () => { called++; throw new Error('secret=do-not-expose'); };
  for (const args of [{ action: 'stop-send' }, { action: 'start', text: 'unwanted' }]) {
    const result = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diktat_control', arguments: args } }, call);
    assert.equal(result.error.code, -32602);
  }
  assert.equal(called, 0);
  const result = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diktat_status' } }, call);
  assert.equal(result.result.isError, true); assert.ok(!JSON.stringify(result).includes('do-not-expose'));
});
test('diagnostic reports separate key presence from cloud authentication and omit extra fields', t => {
  const report = setupReport({ version: 'test', phase: 'Ready', keyConnected: true, bridgeReady: true, microphonePermission: 'granted', accessibility: true, startAtLogin: true, secret: 'hidden', transcript: 'hidden' });
  assert.equal(report.ok, true); assert.equal(report.connection.state, 'not_checked');
  assert.ok(!JSON.stringify(report).includes('hidden'));
  const root = fs.mkdtempSync('/tmp/dkt-log-'); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = new DiagnosticLog(root); log.event('TEXT_INSERTION', 'ok', 12); log.event('my secret', 'ok');
  assert.equal(log.recent().length, 1); assert.equal(log.recent()[0].count, 12);
  assert.equal(fs.statSync(path.join(root, 'diagnostics.jsonl')).mode & 0o777, 0o600);
});
test('authentication rejects nonstrings and unequal tokens', () => {
  assert.equal(authenticated(undefined, 'a'.repeat(64)), false);
  assert.equal(authenticated('b'.repeat(64), 'a'.repeat(64)), false);
});
