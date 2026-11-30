const { contextBridge, ipcRenderer } = require('electron');

const sendChannels = new Set([
    'check-for-updates', 'restart_app', 'update-notify-status', 'set-auto-launch',
    'widget-launch', 'widget-toggle', 'widget-update-settings', 'taskbar-widget-close',
    'taskbar-dhikr-start', 'taskbar-dhikr-stop', 'taskbar-dhikr-update',
    'update-prayer-scheduler', 'mark-prayer-notification', 'contact-create-channel', 'contact-send-message', 'contact-send-image',
    'contact-send-suggestion', 'contact-close-channel', 'contact-restore-channel',
    'contact-sync-messages', 'contact-sync-history-ticket', 'contact-notify-user', 'page-loaded', 'ulfa-send-message', 'ulfa-check-mute',
    'show-desktop-notification'
]);
const receiveChannels = new Set([
    'update_available', 'update_not_available', 'update_downloaded',
    'update_security_unavailable',
    'update_error',
    'contact-channel-created', 'contact-synced-messages', 'contact-dev-message',
    'contact-dev-typing', 'contact-chat-closed', 'contact-history-synced', 'prayer-scheduled-notification', 'ulfa-new-message', 'ulfa-muted', 'ulfa-unmuted',
    'ulfa-online-count', 'widget-closed-extern', 'widget-all-closed', 'wip-update', 'broadcast-notification'
]);
const invokeChannels = new Set(['ulfa-profile-load', 'ulfa-profile-save']);

function assertAllowed(channel, channels) {
    if (!channels.has(channel)) throw new Error(`IPC channel is not allowed: ${channel}`);
}

const safeIpcRenderer = Object.freeze({
    send(channel, ...args) {
        assertAllowed(channel, sendChannels);
        ipcRenderer.send(channel, ...args);
    },
    invoke(channel, ...args) {
        if (!invokeChannels.has(channel)) throw new Error(`IPC invoke channel is not allowed: ${channel}`);
        return ipcRenderer.invoke(channel, ...args);
    },
    on(channel, listener) {
        assertAllowed(channel, receiveChannels);
        if (typeof listener !== 'function') throw new TypeError('Listener must be a function');
        const wrapped = (_event, ...args) => listener(Object.freeze({}), ...args);
        ipcRenderer.on(channel, wrapped);
        return () => ipcRenderer.removeListener(channel, wrapped);
    },
    once(channel, listener) {
        assertAllowed(channel, receiveChannels);
        if (typeof listener !== 'function') throw new TypeError('Listener must be a function');
        ipcRenderer.once(channel, (_event, ...args) => listener(Object.freeze({}), ...args));
    },
    removeAllListeners(channel) {
        assertAllowed(channel, receiveChannels);
        ipcRenderer.removeAllListeners(channel);
    }
});

contextBridge.exposeInMainWorld('thaker', Object.freeze({
    electron: Object.freeze({ ipcRenderer: safeIpcRenderer }),
    focusWindow: () => ipcRenderer.send('focus-main-window'),
    closeWindow: () => ipcRenderer.send('close-main-window'),
    openExternal: (url) => ipcRenderer.send('open-external-link', url),
    restartApp: () => ipcRenderer.send('restart-app')
}));
