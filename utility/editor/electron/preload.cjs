const { contextBridge, ipcRenderer } = require('electron');

const FS_CHANNEL = 'zephyr-editor:fs';
const FS_EVENT_CHANNEL = 'zephyr-editor:fs-event';
const LOG_CHANNEL = 'zephyr-editor:log';
const SETTINGS_CHANNEL = 'zephyr-editor:settings';
const ASSISTANT_EVENT_CHANNEL = 'zephyr-editor:assistant-event';
const HEADLESS_CHANNEL = 'zephyr-editor:headless';
const PREVIEW_LOG_CHANNEL = 'zephyr-editor:preview-log';
const PREVIEW_STATE_CHANNEL = 'zephyr-editor:preview-state';
const PUBLISH_CHANNEL = 'zephyr-editor:publish';
const PUBLISH_EVENT_CHANNEL = 'zephyr-editor:publish-event';
const PLAY_CHANNEL = 'zephyr-editor:play';
const BUILD_CHANNEL = 'zephyr-editor:build';

function invokeFS(operation, args) {
  return ipcRenderer.invoke(FS_CHANNEL, { operation, args });
}

function invokeSettings(operation, args) {
  return ipcRenderer.invoke(SETTINGS_CHANNEL, { operation, args });
}

contextBridge.exposeInMainWorld('zephyrEditorDesktop', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  },
  fs: {
    makeDirectory: (scope, path, recursive) => invokeFS('makeDirectory', { scope, path, recursive }),
    revealPath: (scope, path) => invokeFS('revealPath', { scope, path }),
    getDefaultProjectDirectory: () => invokeFS('getDefaultProjectDirectory', {}),
    pickDirectory: (options) => invokeFS('pickDirectory', { options }),
    pickFile: (options) => invokeFS('pickFile', { options }),
    readDirectory: (scope, path, options) => invokeFS('readDirectory', { scope, path, options }),
    deleteDirectory: (scope, path, recursive, trash) =>
      invokeFS('deleteDirectory', { scope, path, recursive, trash }),
    readFile: (scope, path, options) => invokeFS('readFile', { scope, path, options }),
    writeFile: (scope, path, data, options) => invokeFS('writeFile', { scope, path, data, options }),
    deleteFile: (scope, path, trash) => invokeFS('deleteFile', { scope, path, trash }),
    exists: (scope, path) => invokeFS('exists', { scope, path }),
    stat: (scope, path) => invokeFS('stat', { scope, path }),
    move: (scope, sourcePath, targetPath, options) =>
      invokeFS('move', { scope, sourcePath, targetPath, options }),
    deleteScope: (scope) => invokeFS('deleteScope', { scope }),
    watch: (scope, path) => invokeFS('watch', { scope, path }),
    unwatch: (watchId) => invokeFS('unwatch', { watchId }),
    onChange: (listener) => {
      if (typeof listener !== 'function') {
        return () => {};
      }
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on(FS_EVENT_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(FS_EVENT_CHANNEL, handler);
      };
    }
  },
  settings: {
    getGlobalSettings: () => invokeSettings('getGlobalSettings', {}),
    saveGlobalSettings: (settings) => invokeSettings('saveGlobalSettings', { settings }),
    copyMcpServiceUrl: () => invokeSettings('copyMcpServiceUrl', {}),
    toggleDevTools: () => invokeSettings('toggleDevTools', {}),
    setLlmApiKey: (provider, apiKey) => invokeSettings('setLlmApiKey', { provider, apiKey }),
    clearLlmApiKey: (provider) => invokeSettings('clearLlmApiKey', { provider }),
    setPluginSecret: (pluginId, key, value) => invokeSettings('setPluginSecret', { pluginId, key, value }),
    clearPluginSecret: (pluginId, key) => invokeSettings('clearPluginSecret', { pluginId, key }),
    getPluginSecrets: (pluginId) => invokeSettings('getPluginSecrets', { pluginId }),
    getPluginSecretStatus: (pluginId) => invokeSettings('getPluginSecretStatus', { pluginId }),
    createAssistantSession: (title, scopeId) =>
      invokeSettings('createAssistantSession', { title, scopeId }),
    listAssistantSessions: (scopeId) => invokeSettings('listAssistantSessions', { scopeId }),
    getAssistantSessionMessages: (sessionId, scopeId) =>
      invokeSettings('getAssistantSessionMessages', { sessionId, scopeId }),
    sendAssistantMessage: (sessionId, content, attachments, scopeId) =>
      invokeSettings('sendAssistantMessage', { sessionId, content, attachments, scopeId }),
    cancelAssistantRun: (sessionId, scopeId) =>
      invokeSettings('cancelAssistantRun', { sessionId, scopeId }),
    approveAssistantToolCall: (sessionId, callId, scopeId) =>
      invokeSettings('approveAssistantToolCall', { sessionId, callId, scopeId }),
    rejectAssistantToolCall: (sessionId, callId, scopeId) =>
      invokeSettings('rejectAssistantToolCall', { sessionId, callId, scopeId }),
    renameAssistantSession: (sessionId, title, scopeId) =>
      invokeSettings('renameAssistantSession', { sessionId, title, scopeId }),
    deleteAssistantSession: (sessionId, scopeId) =>
      invokeSettings('deleteAssistantSession', { sessionId, scopeId }),
    readClipboardImage: () => invokeSettings('readClipboardImage', {}),
    listLlmModels: (provider, baseUrl) => invokeSettings('listLlmModels', { provider, baseUrl }),
    onAssistantEvent: (listener) => {
      if (typeof listener !== 'function') {
        return () => {};
      }
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on(ASSISTANT_EVENT_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(ASSISTANT_EVENT_CHANNEL, handler);
      };
    }
  },
  preview: {
    onLog: (listener) => {
      if (typeof listener !== 'function') {
        return () => {};
      }
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on(PREVIEW_LOG_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(PREVIEW_LOG_CHANNEL, handler);
      };
    },
    onStateChanged: (listener) => {
      if (typeof listener !== 'function') {
        return () => {};
      }
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on(PREVIEW_STATE_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(PREVIEW_STATE_CHANNEL, handler);
      };
    }
  },
  play: {
    open: (options) => ipcRenderer.invoke(PLAY_CHANNEL, { operation: 'open', args: options }),
    close: () => ipcRenderer.invoke(PLAY_CHANNEL, { operation: 'close' })
  },
  build: {
    check: (options) => ipcRenderer.invoke(BUILD_CHANNEL, { operation: 'check', args: options })
  },
  publish: {
    uploadToR2: (jobId, options, onProgress) => {
      const handler = (_event, payload) => {
        if (payload?.jobId === jobId && typeof onProgress === 'function') {
          onProgress(payload);
        }
      };
      ipcRenderer.on(PUBLISH_EVENT_CHANNEL, handler);
      return ipcRenderer
        .invoke(PUBLISH_CHANNEL, { operation: 'uploadToR2', args: { ...options, jobId } })
        .finally(() => ipcRenderer.removeListener(PUBLISH_EVENT_CHANNEL, handler));
    },
    cancel: (jobId) => ipcRenderer.invoke(PUBLISH_CHANNEL, { operation: 'cancel', args: { jobId } })
  },
  headless: {
    reportResult: (payload) => ipcRenderer.invoke(HEADLESS_CHANNEL, { operation: 'result', args: payload })
  }
});

window.addEventListener('error', (event) => {
  ipcRenderer.send(LOG_CHANNEL, {
    type: 'error',
    message: `${event.message || event.error}\n${event.error?.stack || ''}`
  });
});

window.addEventListener('unhandledrejection', (event) => {
  ipcRenderer.send(LOG_CHANNEL, {
    type: 'unhandledrejection',
    message: `${event.reason?.stack || event.reason || ''}`
  });
});
