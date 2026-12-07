'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const EVENTS = ['progress', 'game:log', 'game:exit', 'auth:state', 'auth:error', 'auth:status'];

contextBridge.exposeInMainWorld('xuecraft', {
  info: () => invoke('app:info'),

  config: {
    get: () => invoke('config:get'),
    save: (patch) => invoke('config:save', patch),
    pickDir: () => invoke('config:pickDir'),
    pickJava: () => invoke('config:pickJava'),
  },

  java: {
    detect: () => invoke('java:detect'),
    download: (major) => invoke('java:download', major),
  },

  auth: {
    loginBrowser: () => invoke('auth:loginBrowser'),
    loginDevice: () => invoke('auth:loginDevice'),
    accounts: () => invoke('auth:accounts'),
    setActive: (uuid) => invoke('auth:setActive', uuid),
    logout: (uuid) => invoke('auth:logout', uuid),
  },

  manifest: (type) => invoke('mc:manifest', type),
  installVersion: (payload) => invoke('mc:install', payload),


  repairVersion: (id) => invoke('mc:repair', id),

  versions: {
    local: () => invoke('versions:local'),
    detail: (id) => invoke('versions:detail', id),
    remove: (id) => invoke('versions:delete', id),
    saves: (id) => invoke('versions:saves', id),
    openDir: (id) => invoke('versions:openDir', id),
  },

  loaders: {
    fabricVersions: (mc) => invoke('loaders:fabricVersions', mc),
    forgeVersions: (mc) => invoke('loaders:forgeVersions', mc),
    neoForgeVersions: (mc) => invoke('loaders:neoForgeVersions', mc),
    install: (payload) => invoke('loaders:install', payload),
  },

  // OptiFine 走独立安装流程：下载安装器、Patcher 注入、注册 inheritsFrom 版本
  optifine: {
    versions: (mc) => invoke('optifine:versions', mc),
    install: (payload) => invoke('optifine:install', payload),
  },

  modrinth: {
    search: (options) => invoke('modrinth:search', options),
    project: (id) => invoke('modrinth:project', id),
    versions: (payload) => invoke('modrinth:versions', payload),
    dependencies: (payload) => invoke('modrinth:dependencies', payload),
    install: (payload) => invoke('modrinth:install', payload),
    pickPackFile: () => invoke('modrinth:pickPackFile'),
    installPackFile: (filePath) => invoke('modrinth:installPackFile', filePath),
  },

  // CurseForge 与 Modrinth 独立，参数与返回结构互不复用 ID
  curseforge: {
    status: () => invoke('curseforge:status'),
    test: () => invoke('curseforge:test'),
    search: (options) => invoke('curseforge:search', options),
    project: (id) => invoke('curseforge:project', id),
    versions: (payload) => invoke('curseforge:versions', payload),
    dependencies: (payload) => invoke('curseforge:dependencies', payload),
    install: (payload) => invoke('curseforge:install', payload),
  },

  // 资源名称与简介的英文 → 中文翻译
  translate: {
    texts: (texts) => invoke('translate:texts', texts),
  },

  // 拖拽文件时获取本地路径（Electron 32+ 已移除 File.path）
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },

  game: {
    launch: (versionId) => invoke('game:launch', versionId),
    openFolder: (versionId) => invoke('game:openFolder', versionId),
    openContentFolder: (versionId, kind) => invoke('game:openContentFolder', versionId, kind),
  },

  logs: {
    openDir: () => invoke('logs:openDir'),
    latest: (versionId) => invoke('logs:latest', versionId),
  },

  updater: {
    current: () => invoke('updater:current'),
    pickInstaller: () => invoke('updater:pickInstaller'),
    applyInstaller: (filePath) => invoke('updater:applyInstaller', filePath),
    pickUpdatePackage: () => invoke('updater:pickUpdatePackage'),
    preparePackage: (filePath) => invoke('updater:preparePackage', filePath),
    check: () => invoke('updater:check'),
    download: () => invoke('updater:download'),
    install: () => invoke('updater:install'),
    openSite: () => invoke('updater:openSite'),
  },

  openExternal: (url) => invoke('shell:openExternal', url),

  on(channel, callback) {
    if (!EVENTS.includes(channel)) return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
