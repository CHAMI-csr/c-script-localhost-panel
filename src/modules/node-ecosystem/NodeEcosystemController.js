'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const RuntimeManager = require('./RuntimeManager');
const ProjectScanner = require('./ProjectScanner');
const ProcessRunner = require('./ProcessRunner');
const NetworkAndProxyManager = require('./NetworkAndProxyManager');
const DevUtilities = require('./DevUtilities');
const TrayAndSystem = require('./TrayAndSystem');

class NodeEcosystemController {
  constructor(options = {}) {
    this.appRoot = path.resolve(options.appRoot || path.join(os.homedir(), '.c-script'));
    this.dataDir = path.join(this.appRoot, 'data');
    this.statePath = path.join(this.dataDir, 'node-projects.json');
    this.ipcMain = options.ipcMain;
    this.dialog = options.dialog;
    this.shell = options.shell;
    this.Menu = options.Menu;
    this.getWindow = options.getWindow || (() => null);
    this.runtimeManager = new RuntimeManager({ appRoot: this.appRoot });
    this.projectScanner = new ProjectScanner({ runtimeManager: this.runtimeManager });
    this.processRunner = new ProcessRunner({ runtimeManager: this.runtimeManager, maxLogs: 1000 });
    this.networkManager = new NetworkAndProxyManager({ appRoot: this.appRoot, cloudflaredPath: options.cloudflaredPath });
    this.devUtilities = new DevUtilities({ onEmail: email => this._send('node-ecosystem:mail', email) });
    this.trayAndSystem = new TrayAndSystem({ runtimeManager: this.runtimeManager, shell: this.shell, Menu: this.Menu });
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.state = this._loadState();
    this.registeredChannels = [];
  }

  _defaultState() { return { version: 1, projects: [] }; }

  _loadState() {
    if (!fs.existsSync(this.statePath)) return this._defaultState();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return { version: 1, projects: Array.isArray(parsed.projects) ? parsed.projects : [] };
    } catch (error) {
      const corrupt = `${this.statePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.statePath, corrupt); } catch (_) {}
      return this._defaultState();
    }
  }

  _saveState() {
    const temporary = `${this.statePath}.tmp-${process.pid}-${Date.now()}`;
    const content = `${JSON.stringify(this.state, null, 2)}\n`;
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, content, 'utf8');
      fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    try { fs.renameSync(temporary, this.statePath); }
    catch (error) {
      try { fs.unlinkSync(temporary); } catch (_) {}
      throw error;
    }
    return { success: true };
  }

  _send(channel, data) {
    const window = this.getWindow();
    if (window && !window.isDestroyed?.() && !window.webContents?.isDestroyed?.()) window.webContents.send(channel, data);
  }

  listProjects() {
    return this.state.projects.map(project => ({
      ...project,
      runtime: this.processRunner.getStatus(project.id),
      tunnel: this.networkManager.tunnels.get(project.id)?.url || null
    }));
  }

  addProject(projectPath, overrides = {}) {
    const scanned = this.projectScanner.scanProject(projectPath);
    const resolved = path.resolve(projectPath);
    const existing = this.state.projects.find(project => path.resolve(project.path).toLowerCase() === resolved.toLowerCase());
    if (existing) return { success: true, alreadyExists: true, project: existing };
    const project = {
      id: crypto.randomUUID(),
      name: scanned.name,
      path: resolved,
      framework: scanned.framework,
      scripts: scanned.scripts,
      packageManager: scanned.packageManager,
      port: Number(overrides.port) || scanned.defaultPort,
      nodeVersion: overrides.nodeVersion || this.runtimeManager.listInstalledVersions()[0]?.version || '',
      startScript: overrides.startScript || (scanned.scripts.some(item => item.name === 'dev') ? 'dev' : scanned.scripts[0]?.name || 'start'),
      autoRestart: overrides.autoRestart !== false,
      domain: overrides.domain || scanned.name.replace(/[^a-z0-9-]/gi, '-').toLowerCase(),
      enableSSL: Boolean(overrides.enableSSL),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.state.projects.push(project);
    this._saveState();
    return { success: true, project: { ...project, ...scanned } };
  }

  updateProject(id, changes = {}) {
    const project = this.state.projects.find(item => item.id === id);
    if (!project) return { success: false, error: 'Node project not found.' };
    const allowed = ['name', 'port', 'nodeVersion', 'startScript', 'autoRestart', 'domain', 'enableSSL'];
    for (const key of allowed) if (Object.prototype.hasOwnProperty.call(changes, key)) project[key] = changes[key];
    project.port = Number(project.port) || 3000;
    project.updatedAt = new Date().toISOString();
    this._saveState();
    return { success: true, project };
  }

  async removeProject(id) {
    await this.processRunner.stopApp(id);
    await this.networkManager.stopPublicTunnel(id);
    const before = this.state.projects.length;
    this.state.projects = this.state.projects.filter(project => project.id !== id);
    this._saveState();
    return { success: this.state.projects.length < before };
  }

  _project(id) {
    const project = this.state.projects.find(item => item.id === id);
    if (!project) throw new Error('Node project not found.');
    return project;
  }

  async startProject(id) {
    let project;
    try { project = this._project(id); } catch (error) { return { success: false, error: error.message }; }
    if (!project.nodeVersion) return { success: false, error: 'Select and install a Node.js version first.' };
    const portStatus = await this.networkManager.checkPortStatus(project.port);
    if (!portStatus.success) return portStatus;
    if (portStatus.occupied && !this.processRunner.getStatus(id).running) return { success: false, error: `Port ${project.port} is occupied by PID ${portStatus.pids.join(', ') || 'unknown'}. Use the Network tab to inspect or free it.` };
    return this.processRunner.startApp({
      projectId: id, projectPath: project.path, script: project.startScript, nodeVersion: project.nodeVersion,
      port: project.port, autoRestart: project.autoRestart
    }, log => this._send('node-ecosystem:log', log), status => this._send('node-ecosystem:status', status));
  }

  runningApps() {
    return this.state.projects.filter(project => this.processRunner.getStatus(project.id).running).map(project => ({ ...project, ...this.processRunner.getStatus(project.id) }));
  }

  buildTrayMenu(actions = {}) {
    return this.trayAndSystem.buildTrayMenu(this.runningApps(), actions);
  }

  _handle(channel, handler) {
    this.ipcMain.handle(channel, handler);
    this.registeredChannels.push(channel);
  }

  registerIpc() {
    if (!this.ipcMain || this.registeredChannels.length) return;
    const safe = handler => async (event, ...args) => {
      try { return await handler(event, ...args); }
      catch (error) { return { success: false, error: error.message }; }
    };
    this._handle('node-ecosystem:projects', safe(() => this.listProjects()));
    this._handle('node-ecosystem:browse-project', safe(async () => {
      const result = await this.dialog.showOpenDialog(this.getWindow(), { properties: ['openDirectory'] });
      return result.canceled ? { success: false, canceled: true } : this.addProject(result.filePaths[0]);
    }));
    this._handle('node-ecosystem:add-project', safe((_event, data) => this.addProject(data.path, data)));
    this._handle('node-ecosystem:update-project', safe((_event, id, changes) => this.updateProject(id, changes)));
    this._handle('node-ecosystem:remove-project', safe((_event, id) => this.removeProject(id)));
    this._handle('node-ecosystem:scan-project', safe((_event, projectPath) => ({ success: true, project: this.projectScanner.scanProject(projectPath) })));

    this._handle('node-ecosystem:runtime-available', safe(() => this.runtimeManager.fetchAvailableVersions()));
    this._handle('node-ecosystem:runtime-installed', safe(() => this.runtimeManager.listInstalledVersions()));
    this._handle('node-ecosystem:runtime-install', safe((_event, version) => this.runtimeManager.installVersion(version, progress => this._send('node-ecosystem:runtime-progress', progress))));
    this._handle('node-ecosystem:runtime-delete', safe((_event, version) => this.runtimeManager.deleteVersion(version)));
    this._handle('node-ecosystem:runtime-global', safe((_event, version) => this.runtimeManager.setGlobalSystemNode(version)));

    this._handle('node-ecosystem:scaffold', safe(async (_event, data) => {
      let targetDir = data.targetDir;
      if (!targetDir) {
        const result = await this.dialog.showOpenDialog(this.getWindow(), { properties: ['openDirectory', 'createDirectory'] });
        if (result.canceled) return { success: false, canceled: true };
        [targetDir] = result.filePaths;
      }
      const result = await this.projectScanner.scaffoldNewProject(data.template, data.name, targetDir, data.nodeVersion, log => this._send('node-ecosystem:task-log', log));
      if (result.success) result.registration = this.addProject(result.projectPath, { nodeVersion: data.nodeVersion });
      return result;
    }));
    this._handle('node-ecosystem:npm-search', safe((_event, query) => this.projectScanner.searchNpmRegistry(query)));
    this._handle('node-ecosystem:npm-manage', safe(async (_event, data) => {
      const project = this._project(data.projectId);
      return this.projectScanner.manageNpmPackages(project.path, data.action, data.packageName, data.isDev, project.nodeVersion, log => this._send('node-ecosystem:task-log', { ...log, projectId: project.id }));
    }));

    this._handle('node-ecosystem:start', safe((_event, id) => this.startProject(id)));
    this._handle('node-ecosystem:stop', safe((_event, id) => this.processRunner.stopApp(id)));
    this._handle('node-ecosystem:status-one', safe((_event, id) => this.processRunner.getStatus(id)));
    this._handle('node-ecosystem:logs', safe((_event, id) => this.processRunner.getLogs(id)));
    this._handle('node-ecosystem:logs-clear', safe((_event, id) => this.processRunner.clearLogs(id)));
    this._handle('node-ecosystem:resources', safe((_event, id) => this.processRunner.getAppResourceUsage(id)));

    this._handle('node-ecosystem:port-status', safe((_event, port) => this.networkManager.checkPortStatus(port)));
    this._handle('node-ecosystem:port-kill', safe((_event, port) => this.networkManager.killProcessOnPort(port)));
    this._handle('node-ecosystem:vhost', safe(async (_event, id, options) => {
      const project = this._project(id);
      const result = await this.networkManager.setupVirtualHost(options.domain || project.domain, options.port || project.port, Boolean(options.enableSSL));
      if (result.success) this.updateProject(id, { domain: result.domain.replace(/\.test$/, ''), port: options.port || project.port, enableSSL: Boolean(options.enableSSL) });
      return result;
    }));
    this._handle('node-ecosystem:tunnel-start', safe(async (_event, id) => {
      const project = this._project(id);
      return this.networkManager.startPublicTunnel(id, project.port, url => this._send('node-ecosystem:tunnel-url', { projectId: id, url }), message => this._send('node-ecosystem:task-log', { projectId: id, level: 'info', message, timestamp: new Date().toISOString() }));
    }));
    this._handle('node-ecosystem:tunnel-stop', safe((_event, id) => this.networkManager.stopPublicTunnel(id)));

    this._handle('node-ecosystem:env-read', safe((_event, id) => this.devUtilities.readEnvFile(this._project(id).path)));
    this._handle('node-ecosystem:env-write', safe((_event, id, entries) => this.devUtilities.writeEnvFile(this._project(id).path, entries)));
    this._handle('node-ecosystem:env-create', safe((_event, id) => this.devUtilities.createEnvFromExample(this._project(id).path)));
    this._handle('node-ecosystem:env-database', safe((_event, id, config) => this.devUtilities.injectDatabaseUrl(this._project(id).path, config)));
    this._handle('node-ecosystem:mail-start', safe((_event, port) => this.devUtilities.startLocalMailCatcher(port)));
    this._handle('node-ecosystem:mail-list', safe(() => this.devUtilities.listEmails()));
    this._handle('node-ecosystem:mail-clear', safe(() => this.devUtilities.clearEmails()));
    this._handle('node-ecosystem:mail-stop', safe(() => this.devUtilities.stopLocalMailCatcher()));
    this._handle('node-ecosystem:backup', safe(async (_event, id) => {
      const project = this._project(id);
      const result = await this.dialog.showSaveDialog(this.getWindow(), { defaultPath: `${project.name}-backup.zip`, filters: [{ name: 'Zip Archive', extensions: ['zip'] }] });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      return this.devUtilities.createProjectBackup(project.path, result.filePath);
    }));

    this._handle('node-ecosystem:open-code', safe((_event, id) => this.trayAndSystem.openInVSCode(this._project(id).path)));
    this._handle('node-ecosystem:open-terminal', safe((_event, id) => { const project = this._project(id); return this.trayAndSystem.openScopedTerminal(project.path, project.nodeVersion); }));
    this._handle('node-ecosystem:open-explorer', safe((_event, id) => this.trayAndSystem.openInExplorer(this._project(id).path)));
  }

  unregisterIpc() {
    for (const channel of this.registeredChannels) this.ipcMain.removeHandler(channel);
    this.registeredChannels = [];
  }

  async cleanupAllProcesses() {
    const [processes, tunnels, mail] = await Promise.all([
      this.processRunner.cleanupAllProcesses(),
      this.networkManager.cleanupAllTunnels(),
      this.devUtilities.stopLocalMailCatcher()
    ]);
    return { success: processes.success && tunnels.success && mail.success, processes, tunnels, mail };
  }
}

module.exports = NodeEcosystemController;
