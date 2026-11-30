const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('widgetApi', Object.freeze({
    closeWidget: () => ipcRenderer.send('taskbar-widget-close'),
    stopDhikr: () => ipcRenderer.send('taskbar-dhikr-stop'),
    onDhikrText: (listener) => {
        if (typeof listener !== 'function') return () => {};
        const wrapped = (_event, text) => listener(String(text || ''));
        ipcRenderer.on('tb-set', wrapped);
        return () => ipcRenderer.removeListener('tb-set', wrapped);
    }
}));
