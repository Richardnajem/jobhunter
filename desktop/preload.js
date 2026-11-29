'use strict';

/*
 * Single preload for both windows. `consoleApi` powers the JobHunter console
 * (dashboard / jobs / lessons / errors / models); `bridge` is the original
 * screen-fill API, kept because renderer/ocr.js still uses it.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('consoleApi', {
  bundle: () => ipcRenderer.invoke('console:bundle'),

  lessons: () => ipcRenderer.invoke('console:lessons'),
  lessonDelete: (id) => ipcRenderer.invoke('console:lessonDelete', id),
  lessonUpdate: (id, patch) => ipcRenderer.invoke('console:lessonUpdate', { id, patch }),
  lessonsClear: () => ipcRenderer.invoke('console:lessonsClear'),

  errors: () => ipcRenderer.invoke('console:errors'),
  errorResolve: (host, stage) => ipcRenderer.invoke('console:errorResolve', { host, stage }),
  errorsClear: () => ipcRenderer.invoke('console:errorsClear'),

  jobs: () => ipcRenderer.invoke('console:jobs'),
  jobUpdate: (id, patch) => ipcRenderer.invoke('console:jobUpdate', { id, patch }),
  jobDelete: (id) => ipcRenderer.invoke('console:jobDelete', id),
  jobsClear: () => ipcRenderer.invoke('console:jobsClear'),

  memory: () => ipcRenderer.invoke('console:memory'),
  memoryDelete: (id) => ipcRenderer.invoke('console:memoryDelete', id),
  memoryClear: () => ipcRenderer.invoke('console:memoryClear'),

  tracker: () => ipcRenderer.invoke('console:tracker'),
  trackerUpdate: (id, patch) => ipcRenderer.invoke('console:trackerUpdate', { id, patch }),
  trackerDelete: (id) => ipcRenderer.invoke('console:trackerDelete', id),
  trackerClear: () => ipcRenderer.invoke('console:trackerClear'),

  runs: () => ipcRenderer.invoke('console:runs'),
  runsClear: () => ipcRenderer.invoke('console:runsClear'),

  settings: () => ipcRenderer.invoke('console:settings'),
  saveSettings: (patch) => ipcRenderer.invoke('console:settingsSave', patch),

  profile: () => ipcRenderer.invoke('console:profile'),
  profileSave: (profile) => ipcRenderer.invoke('console:profileSave', profile),
  profileExport: () => ipcRenderer.invoke('console:profileExport'),
  profileImport: (payload) => ipcRenderer.invoke('console:profileImport', payload),
  profileImportFile: (file) => ipcRenderer.invoke('console:profileImportFile', file),

  reflect: (failure) => ipcRenderer.invoke('console:reflect', failure),
  testLlm: (llm) => ipcRenderer.invoke('console:testLlm', llm),

  exportBundle: () => ipcRenderer.invoke('console:export'),
  importBundle: (bundle) => ipcRenderer.invoke('console:import', bundle),
  wipe: () => ipcRenderer.invoke('console:wipe'),

  bridgeInfo: () => ipcRenderer.invoke('console:bridge'),
  openScreenFill: () => ipcRenderer.invoke('console:openScreenFill'),

  /* Console → browser: queue "start auto-applying" and watch its state. */
  startAutoApply: (payload) => ipcRenderer.invoke('console:startAutoApply', payload),
  commandStatus: () => ipcRenderer.invoke('console:commandStatus'),
  /* Read-only: list the browser's open tabs / probe one tab's fields. */
  query: (type, payload) => ipcRenderer.invoke('console:query', { type, payload }),
  onCommand: (fn) => {
    const handler = (_e, state) => fn(state);
    ipcRenderer.on('console:command', handler);
    return () => ipcRenderer.removeListener('console:command', handler);
  },

  onStoreChanged: (fn) => {
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on('store-changed', handler);
    return () => ipcRenderer.removeListener('store-changed', handler);
  },
});

contextBridge.exposeInMainWorld('bridge', {
  getSources: () => ipcRenderer.invoke('capture-sources'),
  getScreen: () => ipcRenderer.invoke('screen-size'),
  getData: () => ipcRenderer.invoke('data-get'),
  importData: (data) => ipcRenderer.invoke('data-import', data),
  saveSettings: (settings) => ipcRenderer.invoke('data-save-settings', settings),
  classifyBatch: (lines) => ipcRenderer.invoke('classify-batch', lines),
  llmComplete: (question) => ipcRenderer.invoke('llm-complete', { question }),
  testLlm: (llm) => ipcRenderer.invoke('llm-test', llm),
  fillField: (x, y, value, label) => ipcRenderer.invoke('fill-field', { x, y, value, label }),
});
