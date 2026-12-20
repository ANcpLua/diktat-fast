const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('hud', { snapshot: () => ipcRenderer.invoke('hud:snapshot'), command: command => ipcRenderer.invoke('hud:command', command), onUpdate: fn => ipcRenderer.on('hud-update', (_event, data) => fn(data)) });
