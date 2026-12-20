const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const LOGIN_LABEL = 'com.ancplua.diktat.fast.login';
const SEND_APPS = { 'com.openai.codex': 'ChatGPT', 'com.anthropic.claudefordesktop': 'Claude', 'com.mitchellh.ghostty': 'Ghostty' };
const loginFile = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LOGIN_LABEL}.plist`);
function xml(value) { return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch])); }
function setStartAtLogin(enabled, executable = process.execPath, extraArgs = []) {
  const file = loginFile();
  if (enabled) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const args = [executable, ...extraArgs, '--background'].map(arg => `<string>${xml(arg)}</string>`).join('');
    const content = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${LOGIN_LABEL}</string><key>ProgramArguments</key><array>${args}</array><key>RunAtLoad</key><true/><key>ProcessType</key><string>Interactive</string></dict></plist>\n`;
    fs.writeFileSync(file, content, { mode: 0o600 });
    execFileSync('/bin/launchctl', ['enable', `gui/${process.getuid()}/${LOGIN_LABEL}`]);
  } else {
    execFileSync('/bin/launchctl', ['disable', `gui/${process.getuid()}/${LOGIN_LABEL}`]);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}
function startsAtLogin(executable = process.execPath, extraArgs = []) {
  try {
    const disabled = execFileSync('/bin/launchctl', ['print-disabled', `gui/${process.getuid()}`], { encoding: 'utf8' });
    const plist = fs.readFileSync(loginFile(), 'utf8');
    return [executable, ...extraArgs].every(arg => plist.includes(`<string>${xml(arg)}</string>`)) && !disabled.includes(`"${LOGIN_LABEL}" => true`);
  } catch { return false; }
}
function insertionText(text) { return String(text).replace(/[\t\r\n\u2028\u2029]+/g, ' ').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim(); }

// Native accessibility is optional. Recording and clipboard use remain
// available when permission is absent or the focused control is unsupported.
class MacInsertion {
  constructor() {
    const koffi = require('koffi');
    this.appKit = koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
    const objc = koffi.load('/usr/lib/libobjc.A.dylib');
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    const ax = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
    this.getClass = objc.func('void *objc_getClass(const char *name)');
    this.selector = objc.func('void *sel_registerName(const char *name)');
    this.send = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
    this.sendInt = objc.func('objc_msgSend', 'int', ['void *', 'void *']);
    this.sendCString = objc.func('objc_msgSend', 'str', ['void *', 'void *']);
    this.sendPID = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int']);
    this.sendObject = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'void *']);
    this.activateFrom = objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'void *', 'unsigned long']);
    this.createString = cf.func('void *CFStringCreateWithCString(void *allocator, const char *text, uint32_t encoding)');
    this.readString = cf.func('bool CFStringGetCString(void *value, char *buffer, long size, uint32_t encoding)');
    this.release = cf.func('void CFRelease(void *value)');
    this.equal = cf.func('bool CFEqual(void *first, void *second)');
    this.boolean = cf.func('bool CFBooleanGetValue(void *value)');
    this.trusted = ax.func('bool AXIsProcessTrusted()');
    this.application = ax.func('void *AXUIElementCreateApplication(int pid)');
    this.attribute = ax.func('int AXUIElementCopyAttributeValue(void *element, void *attribute, _Out_ void **value)');
    this.createKey = cg.func('void *CGEventCreateKeyboardEvent(void *source, uint16_t key, bool down)');
    this.setFlags = cg.func('void CGEventSetFlags(void *event, uint64_t flags)');
    this.post = cg.func('void CGEventPost(int location, void *event)');
  }
  attr(element, name) {
    const key = this.createString(null, name, 0x08000100), out = [null];
    try { return this.attribute(element, key, out) === 0 ? out[0] : null; }
    finally { this.release(key); }
  }
  stringAttr(element, name) {
    const value = this.attr(element, name); if (!value) return '';
    try { const buffer = Buffer.alloc(name === 'AXValue' ? 1048576 : 1024); return this.readString(value, buffer, buffer.length, 0x08000100) ? buffer.toString('utf8').split('\0')[0] : ''; }
    finally { this.release(value); }
  }
  frontPID() {
    const workspace = this.send(this.getClass('NSWorkspace'), this.selector('sharedWorkspace'));
    const application = this.send(workspace, this.selector('frontmostApplication'));
    return application ? this.sendInt(application, this.selector('processIdentifier')) : 0;
  }
  capture() {
    if (!this.trusted()) return null;
    const pid = this.frontPID(); if (!pid || pid === process.pid) return null;
    const application = this.application(pid); let element;
    try { element = this.attr(application, 'AXFocusedUIElement'); }
    finally { this.release(application); }
    if (!element) return null;
    const role = this.stringAttr(element, 'AXRole');
    const secure = this.stringAttr(element, 'AXSubrole') === 'AXSecureTextField';
    const protectedValue = this.attr(element, 'AXProtectedContent');
    let protectedContent = false;
    if (protectedValue) { try { protectedContent = this.boolean(protectedValue); } finally { this.release(protectedValue); } }
    if (secure || protectedContent || !['AXTextField', 'AXTextArea', 'AXComboBox'].includes(role)) { this.release(element); return null; }
    return { pid, element, bundleId: this.bundleForPID(pid) };
  }
  bundleForPID(pid) {
    const application = this.sendPID(this.getClass('NSRunningApplication'), this.selector('runningApplicationWithProcessIdentifier:'), pid);
    const value = application && this.send(application, this.selector('bundleIdentifier'));
    return value ? this.sendCString(value, this.selector('UTF8String')) || '' : '';
  }
  sendApp(target) { return SEND_APPS[target?.bundleId] || ''; }
  async submitVerified(target, text, before) {
    const safeText = insertionText(text);
    // Send is only requested by the user's separate visible finish button.
    // Require a supported destination, stable focus, and actual insertion
    // evidence. If an app does not expose its field value, leave it for review.
    if (!this.sendApp(target) || !safeText || typeof before !== 'string') return false;
    let verified = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!this.matches(target)) return false;
      const after = this.stringAttr(target.element, 'AXValue');
      if (after !== before && after.includes(safeText)) { verified = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!verified || !this.matches(target)) return false;
    const down = this.createKey(null, 36, true), up = this.createKey(null, 36, false);
    if (!down || !up) { if (down) this.release(down); if (up) this.release(up); return false; }
    try { if (!this.matches(target)) return false; this.post(0, down); this.post(0, up); return true; }
    finally { this.release(down); this.release(up); }
  }
  dispose(target) { if (target?.element) { this.release(target.element); target.element = null; } }
  matches(target) {
    if (!target?.element || !this.trusted() || this.frontPID() !== target.pid) return false;
    const current = this.capture();
    try { return Boolean(current && this.equal(target.element, current.element)); }
    finally { this.dispose(current); }
  }
  targetStillSelected(target) {
    if (!target?.element || !this.trusted()) return false;
    const application = this.application(target.pid); let focused;
    try { focused = this.attr(application, 'AXFocusedUIElement'); return Boolean(focused && this.equal(target.element, focused)); }
    finally { if (focused) this.release(focused); this.release(application); }
  }
  activateTarget(pid) {
    const running = this.getClass('NSRunningApplication');
    const destination = this.sendPID(running, this.selector('runningApplicationWithProcessIdentifier:'), pid);
    if (!destination) return false;
    const current = this.send(running, this.selector('currentApplication'));
    const ownApp = this.send(this.getClass('NSApplication'), this.selector('sharedApplication'));
    this.sendObject(ownApp, this.selector('yieldActivationToApplication:'), destination);
    return this.activateFrom(destination, this.selector('activateFromApplication:options:'), current, 0);
  }
  async pasteFromControls(target, text, clipboard) {
    if (!target?.element || !this.trusted()) return false;
    const front = this.frontPID();
    // Only the captured app or our own controls may be frontmost. Never pull
    // the user away from a different app, or insert into a changed text field.
    if (front !== target.pid && front !== process.pid) return false;
    if (front === process.pid) {
      if (!this.activateTarget(target.pid)) return false;
    }
    // An inactive app may report no focused element. Give AppKit time to
    // restore focus, then require the original field; never focus it ourselves.
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = this.frontPID();
      if (current !== process.pid && current !== target.pid) return false;
      if (this.matches(target)) return this.paste(target, text, clipboard);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }
  async paste(target, text, clipboard) {
    if (!this.matches(target)) return false;
    const safeText = insertionText(text); if (!safeText) return false;
    clipboard.writeText(safeText);
    // Never activate another app, select existing text, or press Return.
    // A single paragraph also avoids pasted newlines executing shell commands.
    const down = this.createKey(null, 9, true), up = this.createKey(null, 9, false);
    if (!down || !up) { if (down) this.release(down); if (up) this.release(up); return false; }
    try {
      this.setFlags(down, 1 << 20); this.setFlags(up, 1 << 20);
      if (!this.matches(target)) return false;
      this.post(0, down); this.post(0, up);
      return true;
    } finally { this.release(down); this.release(up); }
  }
}
module.exports = { MacInsertion, setStartAtLogin, startsAtLogin, insertionText, LOGIN_LABEL, SEND_APPS };
