'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const METHODS = new Set(['status', 'doctor', 'check', 'logs', 'last', 'control']);
const ACTIONS = new Set(['show', 'start', 'pause', 'resume', 'stop', 'copy']);
function defaultRoot() {
  return process.env.DIKTAT_USER_DATA ? path.resolve(process.env.DIKTAT_USER_DATA) : path.join(os.homedir(), 'Library/Application Support/Diktat Fast');
}
function locations(root = defaultRoot()) {
  const dir = path.join(root, 'bridge');
  return { dir, socket: path.join(dir, 'control.sock'), token: path.join(dir, 'access-token') };
}
function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('BRIDGE_CREDENTIAL_PERMISSIONS');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('BRIDGE_CREDENTIAL_INVALID');
  return token;
}
function authenticated(actual, expected) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) && actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
class LocalBridge {
  constructor(root, handlers, diagnostics) { this.paths = locations(root); this.handlers = handlers; this.diagnostics = diagnostics; this.ready = false; }
  async start() {
    fs.mkdirSync(this.paths.dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.paths.dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error('BRIDGE_DIRECTORY_INVALID');
    fs.chmodSync(this.paths.dir, 0o700);
    if (!fs.existsSync(this.paths.token)) fs.writeFileSync(this.paths.token, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    this.token = privateFile(this.paths.token);
    if (fs.existsSync(this.paths.socket)) {
      if (!fs.lstatSync(this.paths.socket).isSocket()) throw new Error('BRIDGE_SOCKET_INVALID');
      fs.unlinkSync(this.paths.socket);
    }
    this.server = net.createServer(socket => {
      let buffer = '', handled = false;
      socket.setEncoding('utf8'); socket.setTimeout(15000, () => socket.destroy());
      socket.on('error', () => {});
      const reply = value => { if (!socket.destroyed) socket.end(JSON.stringify(value) + '\n'); };
      socket.on('data', async chunk => {
        if (handled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 8192) { handled = true; reply({ ok: false, error: 'REQUEST_TOO_LARGE' }); return; }
        if (!buffer.includes('\n')) return;
        handled = true;
        try {
          const message = JSON.parse(buffer.split('\n')[0]);
          if (!authenticated(message.token, this.token)) { reply({ ok: false, error: 'BRIDGE_AUTH_REQUIRED' }); return; }
          if (!METHODS.has(message.method)) { reply({ ok: false, error: 'UNKNOWN_METHOD' }); return; }
          if (message.method === 'control' && (!ACTIONS.has(message.action) || Object.keys(message).some(k => !['token', 'method', 'action'].includes(k)))) { reply({ ok: false, error: 'UNKNOWN_CONTROL' }); return; }
          this.diagnostics?.event('BRIDGE_REQUEST', 'ok');
          reply({ ok: true, result: await this.handlers[message.method](message.action) });
        } catch { this.diagnostics?.event('BRIDGE_REQUEST', 'failed'); reply({ ok: false, error: 'REQUEST_FAILED', message: 'Diktat could not complete this request. Run doctor for setup checks.' }); }
      });
    });
    this.server.maxConnections = 16;
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.paths.socket, resolve); });
    this.server.on('error', () => { this.ready = false; });
    fs.chmodSync(this.paths.socket, 0o600); this.ready = true;
    this.diagnostics?.event('LOCAL_BRIDGE', 'ok');
  }
  close() { this.ready = false; this.server?.close(); }
}
function request(method, action, root, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const files = locations(root); let token;
    try { token = privateFile(files.token); } catch { reject(new Error('Diktat bridge is not ready. Open Diktat Fast, then try again.')); return; }
    const socket = net.createConnection(files.socket); let result = '';
    socket.setEncoding('utf8'); socket.setTimeout(timeout, () => socket.destroy(new Error('Diktat did not respond in time.')));
    socket.on('connect', () => socket.write(JSON.stringify({ token, method, ...(action ? { action } : {}) }) + '\n'));
    socket.on('data', chunk => { result += chunk; if (Buffer.byteLength(result) > 1048576) socket.destroy(new Error('Bridge response exceeded its limit.')); });
    socket.on('error', () => reject(new Error('Diktat is unavailable. Open Diktat Fast and try again.')));
    socket.on('end', () => { try { const data = JSON.parse(result); if (!data.ok) throw new Error(data.error); resolve(data.result); } catch { reject(new Error('Diktat rejected the request. Run doctor to check setup.')); } });
  });
}
module.exports = { LocalBridge, request, locations, authenticated, ACTIONS };
