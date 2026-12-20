const { contextBridge, ipcRenderer } = require('electron');
const invoke = (name) => (...args) => ipcRenderer.invoke(name, ...args);
contextBridge.exposeInMainWorld('diktat', {
  snapshot: invoke('snapshot'), prepare: invoke('record:prepare'), start: invoke('record:start'), chunk: invoke('record:chunk'), finish: invoke('record:finish'),
  setupReport: invoke('diagnostics:setup'), checkConnection: invoke('diagnostics:connection'), microphone: invoke('record:device'),
  captureStatus: invoke('record:status'), captureMeter: invoke('record:meter'), captureIdle: invoke('record:idle'), showControls: invoke('controls:show'),
  onControl: fn => ipcRenderer.on('voice-control', (_event, command) => fn(command)),
  liveAudio: invoke('live:audio'), liveFinish: invoke('live:finish'), keyHelp: invoke('key:help'), testLive: invoke('live:check'),
  onLive: (fn) => { const listener = (_event, data) => fn(data); ipcRenderer.on('live-update', listener); return () => ipcRenderer.removeListener('live-update', listener); },
  onCancel: (fn) => { ipcRenderer.on('cancel-recording', fn); return () => ipcRenderer.removeListener('cancel-recording', fn); },
  transcribe: invoke('transcribe'), polish: invoke('polish'), saveText: invoke('save:text'), audio: invoke('audio'),
  saveSettings: invoke('settings:save'), saveKey: invoke('key:save'), removeKey: invoke('key:remove'),
  pauseCloud: invoke('cloud:pause'), setLogin: invoke('login:set'), setupInsertion: invoke('insertion:setup'),
  copy: invoke('copy'), export: invoke('export'), showFiles: invoke('show:files'), importAudio: invoke('audio:import'),
  focus: invoke('lexicon:focus'), learn: invoke('lexicon:add'), forget: invoke('lexicon:remove'), demo: invoke('lexicon:demo'), duration: invoke('audio:duration'),
  onQuit: (fn) => { ipcRenderer.on('save-before-quit', fn); return () => ipcRenderer.removeListener('save-before-quit', fn); },
  onToggle: (fn) => { ipcRenderer.on('toggle-recording', fn); return () => ipcRenderer.removeListener('toggle-recording', fn); },
  onUpdate: (fn) => { ipcRenderer.on('updated', fn); return () => ipcRenderer.removeListener('updated', fn); }
});
