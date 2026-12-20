'use strict';
const fs = require('node:fs');
const path = require('node:path');
class DiagnosticLog {
  constructor(root) { this.file = path.join(root, 'diagnostics.jsonl'); }
  event(code, state, count) {
    if (!/^[A-Z_]{3,48}$/.test(code) || !['ok', 'info', 'blocked', 'failed'].includes(state)) return;
    const entry = { at: new Date().toISOString(), code, state };
    if (Number.isFinite(count)) entry.count = Math.max(0, Math.floor(count));
    try {
      if (fs.existsSync(this.file) && fs.statSync(this.file).size > 131072) fs.renameSync(this.file, this.file + '.previous');
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch { /* Diagnostics must never interrupt dictation. */ }
  }
  recent() {
    try { return fs.readFileSync(this.file, 'utf8').trim().split('\n').slice(-40).map(line => JSON.parse(line)); }
    catch { return []; }
  }
}
function setupReport(s) {
  const check = (code, ok, pass, fix) => ({ code, state: ok ? 'ok' : 'needs_attention', message: ok ? pass : fix });
  const assertions = [
    check('APP_RUNNING', true, `Diktat Fast ${s.version} is running.`, ''),
    check('LOCAL_BRIDGE', s.bridgeReady, 'Local app bridge is ready.', 'Restart Diktat to reconnect the local bridge.'),
    check('GEMINI_KEY_LOADED', s.keyConnected, 'Encrypted Gemini key is loaded.', 'Open Settings and reconnect Gemini.'),
    check('MICROPHONE_PERMISSION', s.microphonePermission === 'granted', 'Microphone permission is saved.', 'Allow Diktat Fast in macOS Privacy & Security > Microphone.'),
    check('TEXT_INSERTION_PERMISSION', s.accessibility, 'Text insertion permission is saved.', 'Enable Diktat Fast in macOS Device Control and Data Access.'),
    check('CLOUD_ENABLED', !s.cloudPaused && !s.coolingDown, 'Cloud requests are enabled; spending limits still apply.', 'Check the Cloud protection section in Diktat Settings.'),
    check('START_AT_LOGIN', s.startAtLogin, 'Diktat starts when you log in.', 'Turn on Start Diktat Fast when I log in in Settings.')
  ];
  return { ok: assertions.every(a => a.state === 'ok'), phase: s.phase, assertions,
    connection: s.connectionCheck || { state: 'not_checked', message: 'Key loaded does not prove current network access. Use Check connection to test it.' },
    destinationReady: s.destinationReady, microphone: s.microphone,
    privacy: 'This report contains no API keys, recordings, or dictated words.' };
}
module.exports = { DiagnosticLog, setupReport };
