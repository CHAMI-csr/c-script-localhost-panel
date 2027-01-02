/**
 * Preload Script - Context Bridge
 * Exposes safe Electron IPC methods to the renderer process
 */
const { contextBridge, ipcRenderer } = require('electron');
const { splitSqlStatements, statementAtCursor, extractSqlTableReferences, toggleSqlLineComments } = require('./src/sqlStatementParser');

contextBridge.exposeInMainWorld('electronAPI', {
  sqlUtils: {
    splitStatements: (sql) => splitSqlStatements(sql),
    statementAtCursor: (sql, cursor) => statementAtCursor(sql, cursor),
    tableReferences: (sql) => extractSqlTableReferences(sql),
    toggleLineComments: (sql) => toggleSqlLineComments(sql)
  },
  // ── Sites ──────────────────────────────────────────────────────────────────
  sites: {
    list: () => ipcRenderer.invoke('sites:list'),
    add: (data) => ipcRenderer.invoke('sites:add', data),
    remove: (id) => ipcRenderer.invoke('sites:remove', id),
    start: (id) => ipcRenderer.invoke('sites:start', id),
    stop: (id) => ipcRenderer.invoke('sites:stop', id),
    update: (id, data) => ipcRenderer.invoke('sites:update', { id, data }),
    browseFolder: () => ipcRenderer.invoke('sites:browse-folder'),
    openFolder: (path) => ipcRenderer.invoke('sites:open-folder', path),
    openCode: (path) => ipcRenderer.invoke('sites:open-code', path),
    openTerminal: (path) => ipcRenderer.invoke('sites:open-terminal', path),
    getGitInfo: (path) => ipcRenderer.invoke('sites:git-info', path),
    suggestPort: () => ipcRenderer.invoke('sites:suggest-port')
  },

  // ── MySQL ──────────────────────────────────────────────────────────────────
  mysql: {
    connect: (config) => ipcRenderer.invoke('mysql:connect', config),
    disconnect: () => ipcRenderer.invoke('mysql:disconnect'),
    status: () => ipcRenderer.invoke('mysql:status'),
    databases: () => ipcRenderer.invoke('mysql:databases'),
    tables: (database) => ipcRenderer.invoke('mysql:tables', database),
    databaseColumns: (database) => ipcRenderer.invoke('mysql:database-columns', database),
    columns: (database, table) => ipcRenderer.invoke('mysql:columns', { database, table }),
    tableData: (database, table, limit, offset) =>
      ipcRenderer.invoke('mysql:table-data', { database, table, limit, offset }),
    updateRow: (database, table, primary, changes) =>
      ipcRenderer.invoke('mysql:update-row', { database, table, primary, changes }),
    insertRow: (database, table, values) =>
      ipcRenderer.invoke('mysql:insert-row', { database, table, values }),
    generateMockData: (database, table, count) =>
      ipcRenderer.invoke('mysql:generate-mock-data', { database, table, count }),
    deleteRow: (database, table, primary) =>
      ipcRenderer.invoke('mysql:delete-row', { database, table, primary }),
    query: (database, query) => ipcRenderer.invoke('mysql:query', { database, query }),
    createDb: (name, charset, collation) => ipcRenderer.invoke('mysql:create-db', { name, charset, collation }),
    createTable: (database, table, columns, options) => ipcRenderer.invoke('mysql:create-table', { database, table, columns, options }),
    serverSettings: () => ipcRenderer.invoke('mysql:server-settings'),
    applySessionSettings: (settings) => ipcRenderer.invoke('mysql:apply-session-settings', settings),
    setDatabaseDefaults: (database, charset, collation) => ipcRenderer.invoke('mysql:set-database-defaults', { database, charset, collation }),
    setServerLimits: (maxConnections, maxAllowedPacket) => ipcRenderer.invoke('mysql:set-server-limits', { maxConnections, maxAllowedPacket }),
    changeOwnPassword: (currentPassword, newPassword) => ipcRenderer.invoke('mysql:change-password', { currentPassword, newPassword }),
    dropDb: (name) => ipcRenderer.invoke('mysql:drop-db', name),
    renameDb: (oldName, newName) => ipcRenderer.invoke('mysql:rename-db', { oldName, newName }),
    tableStructure: (database, table) => ipcRenderer.invoke('mysql:table-structure', { database, table }),
    tableInfo: (database, table) => ipcRenderer.invoke('mysql:table-info', { database, table }),
    dbInfo: (database) => ipcRenderer.invoke('mysql:db-info', database),
    truncateTable: (database, table) => ipcRenderer.invoke('mysql:truncate-table', { database, table }),
    dropTable: (database, table) => ipcRenderer.invoke('mysql:drop-table', { database, table }),
    addColumn: (database, table, column) => ipcRenderer.invoke('mysql:add-column', { database, table, column }),
    dropColumn: (database, table, column) => ipcRenderer.invoke('mysql:drop-column', { database, table, column }),
    modifyColumn: (database, table, oldColumn, column) => ipcRenderer.invoke('mysql:modify-column', { database, table, oldColumn, column }),
    dropIndex: (database, table, indexName) => ipcRenderer.invoke('mysql:drop-index', { database, table, indexName }),
    renameTable: (database, oldName, newName) => ipcRenderer.invoke('mysql:rename-table', { database, oldName, newName }),
    importSQL: (options) => ipcRenderer.invoke('mysql:import-sql', options),
    loadSQLFile: () => ipcRenderer.invoke('mysql:load-sql-file'),
    exportDatabase: (database) => ipcRenderer.invoke('mysql:export-database', database),
    serverVars: () => ipcRenderer.invoke('mysql:server-vars'),
    tableRelationships: (database, table) => ipcRenderer.invoke('mysql:table-relationships', { database, table }),
    addForeignKey: (database, table, fk) => ipcRenderer.invoke('mysql:add-foreign-key', { database, table, fk }),
    dropForeignKey: (database, table, constraintName) => ipcRenderer.invoke('mysql:drop-foreign-key', { database, table, constraintName }),
    erDiagram: (database) => ipcRenderer.invoke('mysql:er-diagram', database)
  },

  // ── MySQL / MariaDB Installer ──────────────────────────────────────────────
  mysqlInstaller: {
    getInfo: () => ipcRenderer.invoke('mysql-installer:info'),
    getVersions: (force = false) => ipcRenderer.invoke('mysql-installer:versions', force),
    openConfig: () => ipcRenderer.invoke('mysql-installer:open-config'),
    download: (version = null) => ipcRenderer.invoke('mysql-installer:download', version),
    update: (options) => ipcRenderer.invoke('mysql-installer:update', options),
    start: () => ipcRenderer.invoke('mysql-installer:start'),
    stop: () => ipcRenderer.invoke('mysql-installer:stop'),
    restart: () => ipcRenderer.invoke('mysql-installer:restart'),
    onInstallProgress: (callback) => {
      const dlHandler = (event, data) => callback('download', data);
      const stHandler = (event, data) => callback('status', data);
      ipcRenderer.on('mysql-installer:download-progress', dlHandler);
      ipcRenderer.on('mysql-installer:install-status', stHandler);
      return () => {
        ipcRenderer.removeListener('mysql-installer:download-progress', dlHandler);
        ipcRenderer.removeListener('mysql-installer:install-status', stHandler);
      };
    }
  },

  // ── Local phpMyAdmin ──────────────────────────────────────────────────────
  phpMyAdmin: {
    status: () => ipcRenderer.invoke('phpmyadmin:status'),
    paths: () => ipcRenderer.invoke('phpmyadmin:paths'),
    openFolder: () => ipcRenderer.invoke('phpmyadmin:open-folder'),
    openConfig: () => ipcRenderer.invoke('phpmyadmin:open-config'),
    open: () => ipcRenderer.invoke('phpmyadmin:open'),
    stop: () => ipcRenderer.invoke('phpmyadmin:stop')
  },

  // ── PHP ────────────────────────────────────────────────────────────────────
  php: {
    version: () => ipcRenderer.invoke('php:version'),
    info: () => ipcRenderer.invoke('php:info'),
    openIni: (iniPath) => ipcRenderer.invoke('php:open-ini', { iniPath }),
    browseBinary: () => ipcRenderer.invoke('php:browse-binary'),
    browseCheckFolder: () => ipcRenderer.invoke('php:browse-check-folder'),
    browseEntryFile: (rootFolder) => ipcRenderer.invoke('php:browse-entry-file', rootFolder),
    checkFiles: (folderPath) => ipcRenderer.invoke('php:check-files', folderPath),
    scanVersions: () => ipcRenderer.invoke('php:scan-versions'),
    listExtensions: () => ipcRenderer.invoke('php:list-extensions'),
    toggleExtension: (name, enable) => ipcRenderer.invoke('php:toggle-extension', { name, enable }),
    getCatalog: () => ipcRenderer.invoke('php:get-catalog'),
    securityReport: () => ipcRenderer.invoke('php:security-report'),
    downloadVersion: (version) => ipcRenderer.invoke('php:download-version', version),
    onInstallProgress: (callback) => {
      const dlHandler = (event, data) => callback('download', data);
      const stHandler = (event, data) => callback('status', data);
      ipcRenderer.on('php:download-progress', dlHandler);
      ipcRenderer.on('php:install-status', stHandler);
      return () => {
        ipcRenderer.removeListener('php:download-progress', dlHandler);
        ipcRenderer.removeListener('php:install-status', stHandler);
      };
    }
  },

  // ── NGINX ──────────────────────────────────────────────────────────────────
  nginx: {
    getInfo: () => ipcRenderer.invoke('nginx:info'),
    download: () => ipcRenderer.invoke('nginx:download'),
    start: () => ipcRenderer.invoke('nginx:start'),
    stop: () => ipcRenderer.invoke('nginx:stop'),
    reload: () => ipcRenderer.invoke('nginx:reload'),
    onInstallProgress: (callback) => {
      const dlHandler = (event, data) => callback('download', data);
      const stHandler = (event, data) => callback('status', data);
      ipcRenderer.on('nginx:download-progress', dlHandler);
      ipcRenderer.on('nginx:install-status', stHandler);
      return () => {
        ipcRenderer.removeListener('nginx:download-progress', dlHandler);
        ipcRenderer.removeListener('nginx:install-status', stHandler);
      };
    }
  },

  // ── SSL / HTTPS ────────────────────────────────────────────────────────────
  ssl: {
    status: () => ipcRenderer.invoke('ssl:status'),
    ensure: () => ipcRenderer.invoke('ssl:ensure'),
    ensureTrusted: () => ipcRenderer.invoke('ssl:ensure-trusted')
  },

  // ── Public Tunnel Tools (Share to Web) ─────────────────────────────────────
  ngrok: {
    getInfo: () => ipcRenderer.invoke('ngrok:info'),
    install: () => ipcRenderer.invoke('ngrok:install'),
    tokenStatus: () => ipcRenderer.invoke('ngrok:token-status'),
    saveToken: (token) => ipcRenderer.invoke('ngrok:save-token', token),
    clearToken: () => ipcRenderer.invoke('ngrok:clear-token'),
    onInstallProgress: (callback) => {
      const dlHandler = (event, data) => callback('download', data);
      const stHandler = (event, data) => callback('status', data);
      ipcRenderer.on('ngrok:download-progress', dlHandler);
      ipcRenderer.on('ngrok:install-status', stHandler);
      return () => {
        ipcRenderer.removeListener('ngrok:download-progress', dlHandler);
        ipcRenderer.removeListener('ngrok:install-status', stHandler);
      };
    }
  },
  tunnel: {
    status: (siteId) => ipcRenderer.invoke('tunnel:status', siteId),
    start: (siteId, port, options) => ipcRenderer.invoke('tunnel:start', { siteId, port, options }),
    stop: (siteId) => ipcRenderer.invoke('tunnel:stop', siteId)
  },

  // ── Virtual Hosts (.dev) ───────────────────────────────────────────────────
  vhosts: {
    list: () => ipcRenderer.invoke('vhosts:list'),
    sync: (domains) => ipcRenderer.invoke('vhosts:sync', domains),
    getDomain: (siteName, tld) => ipcRenderer.invoke('vhosts:get-domain', { siteName, tld })
  },

  // ── Framework Scaffolding ──────────────────────────────────────────────────
  frameworks: {
    inspectLaravelTarget: (targetDir) => ipcRenderer.invoke('frameworks:inspect-laravel-target', targetDir),
    inspectProjectTarget: (targetDir) => ipcRenderer.invoke('frameworks:inspect-project-target', targetDir),
    installProjectDependencies: (targetDir, php) => ipcRenderer.invoke('frameworks:install-project-dependencies', { targetDir, php }),
    cancelInstallation: (targetDir) => ipcRenderer.invoke('frameworks:cancel-installation', targetDir),
    scaffold: (framework, targetDir, options) =>
      ipcRenderer.invoke('frameworks:scaffold', { framework, targetDir, options })
  },

  // ── Laravel Artisan ───────────────────────────────────────────────────────
  laravel: {
    run: (siteId, action) => ipcRenderer.invoke('laravel:run', { siteId, action }),
    stop: (jobId) => ipcRenderer.invoke('laravel:stop', jobId)
  },

  // ── PHP CLI scripts for registered sites ─────────────────────────────────
  siteCli: {
    list: (siteId) => ipcRenderer.invoke('site-cli:list', siteId),
    create: (siteId, relativePath) => ipcRenderer.invoke('site-cli:create', { siteId, relativePath }),
    run: (siteId, relativePath) => ipcRenderer.invoke('site-cli:run', { siteId, relativePath }),
    stop: (jobId) => ipcRenderer.invoke('site-cli:stop', jobId)
  },

  // ── Mail Catcher (SMTP) ────────────────────────────────────────────────────
  mail: {
    status: () => ipcRenderer.invoke('mail:status'),
    list: () => ipcRenderer.invoke('mail:list'),
    get: (id) => ipcRenderer.invoke('mail:get', id),
    clear: () => ipcRenderer.invoke('mail:clear'),
    start: () => ipcRenderer.invoke('mail:start'),
    stop: () => ipcRenderer.invoke('mail:stop')
  },

  // ── Logs ───────────────────────────────────────────────────────────────────
  logs: {
    list: (source) => ipcRenderer.invoke('logs:list', source),
    streams: () => ipcRenderer.invoke('logs:streams'),
    clear: () => ipcRenderer.invoke('logs:clear'),
    add: (entry) => ipcRenderer.invoke('logs:add', entry),
    reportAppError: (data) => ipcRenderer.invoke('logs:report-app-error', data)
  },

  // ── Export / File Dialogs ──────────────────────────────────────────────────
  export: {
    saveFile: (data) => ipcRenderer.invoke('export:save-file', data)
  },

  sqlDocument: {
    write: (filePath, content) => ipcRenderer.invoke('sql-document:write', { filePath, content }),
    saveDraft: (content) => ipcRenderer.invoke('sql-document:save-draft', content),
    loadDraft: () => ipcRenderer.invoke('sql-document:load-draft'),
    clearDraft: () => ipcRenderer.invoke('sql-document:clear-draft'),
    onBeforeClose: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('app:before-close', listener);
      return () => ipcRenderer.removeListener('app:before-close', listener);
    },
    closeReady: (result) => ipcRenderer.invoke('app:close-ready', result)
  },

  // ── Ports & Process Termination ────────────────────────────────────────────
  ports: {
    list: () => ipcRenderer.invoke('port:list'),
    kill: (port) => ipcRenderer.invoke('port:kill', port),
    killPid: (pid, processName, port) => ipcRenderer.invoke('port:kill-pid', { pid, processName, port })
  },

  // ── Services ───────────────────────────────────────────────────────────────
  services: {
    list: () => ipcRenderer.invoke('services:list'),
    start: (id, options) => ipcRenderer.invoke('services:start', id, options),
    stop: (id, options) => ipcRenderer.invoke('services:stop', id, options),
    restart: (id, options) => ipcRenderer.invoke('services:restart', id, options),
    startAll: () => ipcRenderer.invoke('services:start-all'),
    stopAll: () => ipcRenderer.invoke('services:stop-all'),
    grantPermission: (serviceName) => ipcRenderer.invoke('services:grant-permission', serviceName),
    healthCheck: () => ipcRenderer.invoke('services:health-check'),
    smartRepair: (target) => ipcRenderer.invoke('services:smart-repair', target),
    reinstall: (id) => ipcRenderer.invoke('services:reinstall', id)
  },

  // ── NVIDIA NIM Developer Copilot ──────────────────────────────────────────
  ai: {
    status: () => ipcRenderer.invoke('ai:status'),
    saveKey: (apiKey) => ipcRenderer.invoke('ai:save-key', apiKey),
    clearKey: () => ipcRenderer.invoke('ai:clear-key'),
    complete: (request) => ipcRenderer.invoke('ai:complete', request)
  },

  // ── Config ─────────────────────────────────────────────────────────────────
  config: {
    save: (config) => ipcRenderer.invoke('config:save', config),
    load: () => ipcRenderer.invoke('config:load')
  },

  networkProxy: {
    localBypassStatus: () => ipcRenderer.invoke('network-proxy:local-bypass-status'),
    applyLocalBypass: () => ipcRenderer.invoke('network-proxy:apply-local-bypass')
  },

  // ── App updates ────────────────────────────────────────────────────────────
  updater: {
    version: () => ipcRenderer.invoke('updater:version'),
    check: () => ipcRenderer.invoke('updater:check'),
    download: () => ipcRenderer.invoke('updater:download'),
    install: () => ipcRenderer.invoke('updater:install'),
    onStatus: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('updater:status', listener);
      return () => ipcRenderer.removeListener('updater:status', listener);
    }
  },

  // ── Shell ──────────────────────────────────────────────────────────────────
  shell: {
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
    openPath: (path) => ipcRenderer.invoke('shell:open-path', path)
  },

  // ── Node.js Ecosystem ──────────────────────────────────────────────────────
  nodeEcosystem: {
    projects: () => ipcRenderer.invoke('node-ecosystem:projects'),
    browseProject: () => ipcRenderer.invoke('node-ecosystem:browse-project'),
    addProject: (data) => ipcRenderer.invoke('node-ecosystem:add-project', data),
    updateProject: (id, changes) => ipcRenderer.invoke('node-ecosystem:update-project', id, changes),
    removeProject: (id) => ipcRenderer.invoke('node-ecosystem:remove-project', id),
    scanProject: (projectPath) => ipcRenderer.invoke('node-ecosystem:scan-project', projectPath),
    availableRuntimes: () => ipcRenderer.invoke('node-ecosystem:runtime-available'),
    installedRuntimes: () => ipcRenderer.invoke('node-ecosystem:runtime-installed'),
    installRuntime: (version) => ipcRenderer.invoke('node-ecosystem:runtime-install', version),
    deleteRuntime: (version) => ipcRenderer.invoke('node-ecosystem:runtime-delete', version),
    setGlobalRuntime: (version) => ipcRenderer.invoke('node-ecosystem:runtime-global', version),
    scaffold: (data) => ipcRenderer.invoke('node-ecosystem:scaffold', data),
    customTemplates: () => ipcRenderer.invoke('node-ecosystem:templates'),
    saveCustomTemplate: (data) => ipcRenderer.invoke('node-ecosystem:template-save', data),
    removeCustomTemplate: (id) => ipcRenderer.invoke('node-ecosystem:template-remove', id),
    searchNpm: (query) => ipcRenderer.invoke('node-ecosystem:npm-search', query),
    manageNpm: (data) => ipcRenderer.invoke('node-ecosystem:npm-manage', data),
    installComponent: (projectId, componentId) => ipcRenderer.invoke('node-ecosystem:component-install', projectId, componentId),
    start: (id) => ipcRenderer.invoke('node-ecosystem:start', id),
    runScript: (id, scriptName) => ipcRenderer.invoke('node-ecosystem:run-script', id, scriptName),
    openPreview: (id) => ipcRenderer.invoke('node-ecosystem:open-preview', id),
    stop: (id) => ipcRenderer.invoke('node-ecosystem:stop', id),
    status: (id) => ipcRenderer.invoke('node-ecosystem:status-one', id),
    logs: (id) => ipcRenderer.invoke('node-ecosystem:logs', id),
    clearLogs: (id) => ipcRenderer.invoke('node-ecosystem:logs-clear', id),
    sendInput: (id, inputText) => ipcRenderer.invoke('node-ecosystem:send-input', id, inputText),
    resources: (id) => ipcRenderer.invoke('node-ecosystem:resources', id),
    portStatus: (port) => ipcRenderer.invoke('node-ecosystem:port-status', port),
    killPort: (port) => ipcRenderer.invoke('node-ecosystem:port-kill', port),
    setupVhost: (id, options) => ipcRenderer.invoke('node-ecosystem:vhost', id, options),
    startTunnel: (id) => ipcRenderer.invoke('node-ecosystem:tunnel-start', id),
    stopTunnel: (id) => ipcRenderer.invoke('node-ecosystem:tunnel-stop', id),
    readEnv: (id) => ipcRenderer.invoke('node-ecosystem:env-read', id),
    writeEnv: (id, entries) => ipcRenderer.invoke('node-ecosystem:env-write', id, entries),
    createEnv: (id) => ipcRenderer.invoke('node-ecosystem:env-create', id),
    injectDatabase: (id, config) => ipcRenderer.invoke('node-ecosystem:env-database', id, config),
    startMail: (port) => ipcRenderer.invoke('node-ecosystem:mail-start', port),
    listMail: () => ipcRenderer.invoke('node-ecosystem:mail-list'),
    clearMail: () => ipcRenderer.invoke('node-ecosystem:mail-clear'),
    stopMail: () => ipcRenderer.invoke('node-ecosystem:mail-stop'),
    backup: (id) => ipcRenderer.invoke('node-ecosystem:backup', id),
    openCode: (id) => ipcRenderer.invoke('node-ecosystem:open-code', id),
    openTerminal: (id) => ipcRenderer.invoke('node-ecosystem:open-terminal', id),
    openExplorer: (id) => ipcRenderer.invoke('node-ecosystem:open-explorer', id),
    onLog: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:log', listener); return () => ipcRenderer.removeListener('node-ecosystem:log', listener); },
    onTaskLog: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:task-log', listener); return () => ipcRenderer.removeListener('node-ecosystem:task-log', listener); },
    onStatus: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:status', listener); return () => ipcRenderer.removeListener('node-ecosystem:status', listener); },
    onRuntimeProgress: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:runtime-progress', listener); return () => ipcRenderer.removeListener('node-ecosystem:runtime-progress', listener); },
    onScaffoldProgress: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node:scaffold-progress', listener); return () => ipcRenderer.removeListener('node:scaffold-progress', listener); },
    onTunnelUrl: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:tunnel-url', listener); return () => ipcRenderer.removeListener('node-ecosystem:tunnel-url', listener); },
    onMail: (callback) => { const listener = (_event, data) => callback(data); ipcRenderer.on('node-ecosystem:mail', listener); return () => ipcRenderer.removeListener('node-ecosystem:mail', listener); }
  },

  // ── Theme ──────────────────────────────────────────────────────────────────
  theme: {
    set: (themeName) => ipcRenderer.invoke('theme:set', themeName)
  },

  // ── Window Controls ────────────────────────────────────────────────────────
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close')
  },

  // ── Events (IPC → Renderer) ────────────────────────────────────────────────
  on: (channel, callback) => {
    const validChannels = ['php:log', 'php:install-progress', 'site:stopped', 'webview:navigate', 'mail:new', 'log:entry', 'laravel:output', 'site-cli:output', 'frameworks:progress', 'phpmyadmin:progress'];
    if (validChannels.includes(channel)) {
      const listener = (event, ...args) => callback(...args);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    }
  },

  removeAllListeners: (channel) => {
    const validChannels = ['php:log', 'php:install-progress', 'site:stopped', 'webview:navigate', 'mail:new', 'log:entry', 'laravel:output', 'site-cli:output', 'frameworks:progress', 'phpmyadmin:progress'];
    if (validChannels.includes(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  }
});
