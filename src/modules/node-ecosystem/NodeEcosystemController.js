'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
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
    if (this.recoveredInterruptedCreation) this._saveState();
    this.registeredChannels = [];
  }

  _defaultState() { return { version: 2, projects: [], customTemplates: [] }; }

  _loadState() {
    if (!fs.existsSync(this.statePath)) return this._defaultState();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
      for (const project of projects) {
        if (project.status === 'creating') {
          project.status = 'error';
          project.creationError = 'Project creation was interrupted before completion. Remove it and try again.';
          project.updatedAt = new Date().toISOString();
          this.recoveredInterruptedCreation = true;
        }
      }
      return { version: 2, projects, customTemplates: Array.isArray(parsed.customTemplates) ? parsed.customTemplates : [] };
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
    return this.state.projects.map(project => {
      try { this._refreshProjectMetadata(project); } catch (_) {}
      return {
        ...project,
        runtime: this.processRunner.getStatus(project.id),
        tunnel: this.networkManager.tunnels.get(project.id)?.url || null
      };
    });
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
      dependencies: scanned.dependencies,
      components: scanned.components,
      packageManager: scanned.packageManager,
      port: Number(overrides.port) || scanned.defaultPort,
      nodeVersion: overrides.nodeVersion || this.runtimeManager.listInstalledVersions()[0]?.version || '',
      startScript: overrides.startScript || scanned.recommendedScript || 'start',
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

  _createOptimisticProject(data, targetDir) {
    const name = String(data.name || '').trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error('Project name may contain only letters, numbers, dots, underscores, and hyphens.');
    const projectPath = path.join(path.resolve(targetDir), name);
    const duplicate = this.state.projects.find(project => path.resolve(project.path).toLowerCase() === projectPath.toLowerCase());
    if (duplicate) throw new Error('This project folder is already registered.');
    if (fs.existsSync(projectPath) && fs.readdirSync(projectPath).length) throw new Error('Target project folder is not empty.');
    const project = {
      id: crypto.randomUUID(),
      name,
      path: projectPath,
      framework: 'Detecting...',
      scripts: [],
      dependencies: [],
      components: [],
      packageManager: 'npm',
      port: Number(data.port) || 3000,
      nodeVersion: data.nodeVersion || '',
      startScript: '',
      autoRestart: true,
      domain: name.replace(/[^a-z0-9-]/gi, '-').toLowerCase(),
      enableSSL: false,
      status: 'creating',
      creationTemplate: data.template || 'custom',
      creationLogs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.state.projects.push(project);
    this._saveState();
    this._send('node:scaffold-progress', { projectId: project.id, phase: 'created', status: 'creating', project: { ...project } });
    return project;
  }

  _recordScaffoldProgress(project, entry, phase = 'progress') {
    const log = {
      level: entry.level || 'info',
      message: String(entry.message || ''),
      timestamp: entry.timestamp || new Date().toISOString()
    };
    project.creationLogs = [...(project.creationLogs || []), log].slice(-12);
    project.updatedAt = new Date().toISOString();
    this._send('node:scaffold-progress', { projectId: project.id, phase, status: project.status, log, project: { ...project } });
    this._emitTaskLog(project.id, log);
  }

  async scaffoldProject(data, targetDir) {
    let project;
    try { project = this._createOptimisticProject(data, targetDir); }
    catch (error) { return { success: false, error: error.message }; }
    const onProgress = entry => this._recordScaffoldProgress(project, entry);
    let result;
    try {
      if (data.template === 'custom' || data.repositoryUrl) {
        result = await this.projectScanner.importFromRepository(data.repositoryUrl, data.name, targetDir, onProgress);
      } else {
        result = await this.projectScanner.scaffoldNewProject(data.template, data.name, targetDir, data.nodeVersion, onProgress);
      }
    } catch (error) {
      result = { success: false, error: error.message || 'Project creation failed unexpectedly.' };
    }
    if (!result.success) {
      project.status = 'error';
      project.creationError = result.error || 'Project creation failed.';
      project.updatedAt = new Date().toISOString();
      this._recordScaffoldProgress(project, { level: 'error', message: project.creationError }, 'error');
      this._saveState();
      return { ...result, projectId: project.id, project: { ...project } };
    }
    const scanned = result.project || this.projectScanner.scanProject(result.projectPath);
    Object.assign(project, {
      name: scanned.name || project.name,
      path: result.projectPath,
      framework: scanned.framework,
      scripts: scanned.scripts,
      dependencies: scanned.dependencies,
      components: scanned.components,
      packageManager: scanned.packageManager,
      port: Number(data.port) || scanned.defaultPort,
      startScript: scanned.recommendedScript || '',
      status: 'stopped',
      creationError: null,
      creationLogs: [],
      updatedAt: new Date().toISOString()
    });
    if ((data.template === 'custom' || data.repositoryUrl) && data.saveCustomTemplate) {
      this.saveCustomTemplate({ name: data.templateName || data.name, url: data.repositoryUrl });
    }
    this._saveState();
    this._send('node:scaffold-progress', { projectId: project.id, phase: 'ready', status: 'stopped', project: { ...project } });
    return { ...result, projectId: project.id, registration: { success: true, project: { ...project } } };
  }

  listCustomTemplates() { return [...(this.state.customTemplates || [])]; }

  saveCustomTemplate(data = {}) {
    const name = String(data.name || '').trim();
    if (!name || name.length > 80) return { success: false, error: 'Template name is required and must be 80 characters or fewer.' };
    let url;
    try { url = this.projectScanner._validateRepositoryUrl(data.url); }
    catch (error) { return { success: false, error: error.message }; }
    const templates = this.state.customTemplates || (this.state.customTemplates = []);
    const existing = templates.find(template => template.url.toLowerCase() === url.toLowerCase());
    if (existing) {
      existing.name = name;
      existing.updatedAt = new Date().toISOString();
      this._saveState();
      return { success: true, template: existing, updated: true };
    }
    const template = { id: crypto.randomUUID(), name, url, createdAt: new Date().toISOString() };
    templates.push(template);
    this._saveState();
    return { success: true, template };
  }

  removeCustomTemplate(id) {
    const before = (this.state.customTemplates || []).length;
    this.state.customTemplates = (this.state.customTemplates || []).filter(template => template.id !== id);
    this._saveState();
    return { success: this.state.customTemplates.length < before };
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
    const target = this.state.projects.find(project => project.id === id);
    if (target?.status === 'creating') return { success: false, error: 'Wait for project creation to finish before removing this card.' };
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

  _emitTaskLog(projectId, entry) {
    this._send('node-ecosystem:task-log', {
      projectId,
      level: entry.level || 'info',
      message: entry.message || '',
      timestamp: entry.timestamp || new Date().toISOString()
    });
  }

  _refreshProjectMetadata(project) {
    const scanned = this.projectScanner.scanProject(project.path);
    project.name = scanned.name;
    project.framework = scanned.framework;
    project.scripts = scanned.scripts;
    project.dependencies = scanned.dependencies;
    project.components = scanned.components;
    project.packageManager = scanned.packageManager;
    if (!project.scripts.some(script => script.name === project.startScript)) project.startScript = scanned.recommendedScript;
    return scanned;
  }

  async _prepareProject(project, scanned) {
    const log = entry => this._emitTaskLog(project.id, entry);
    if (scanned.hasDependencies && !scanned.hasNodeModules) {
      log({ level: 'system', message: 'node_modules is missing. Installing project dependencies first...' });
      const install = await this.projectScanner.manageNpmPackages(project.path, 'installAll', '', false, project.nodeVersion, log);
      if (!install.success) return { success: false, error: `Dependency installation failed: ${install.error}` };
      log({ level: 'system', message: 'Project dependencies installed successfully.' });
    }
    if (project.startScript === 'preview') {
      if (!scanned.scripts.some(script => script.name === 'build')) {
        return { success: false, error: 'Preview requires a production build, but package.json has no build script. Select the dev script instead.' };
      }
      log({ level: 'system', message: 'Building the latest production bundle before starting preview...' });
      const build = await this.projectScanner.runProjectScript(project.path, 'build', project.nodeVersion, log);
      if (!build.success) return { success: false, error: `Preview build failed: ${build.error}` };
      log({ level: 'system', message: 'Production build completed. Starting preview server...' });
    }
    return { success: true };
  }

  _waitForPort(projectId, port, timeoutMs = 30000) {
    const startedAt = Date.now();
    return new Promise(resolve => {
      const check = () => {
        const processStatus = this.processRunner.getStatus(projectId);
        if (processStatus.status === 'crash-loop' || processStatus.status === 'stopped') return resolve(false);
        if (!processStatus.running && Date.now() - startedAt >= timeoutMs) return resolve(false);
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let settled = false;
        const finish = ready => {
          if (settled) return;
          settled = true;
          socket.destroy();
          if (ready) return resolve(true);
          if (Date.now() - startedAt >= timeoutMs) return resolve(false);
          const timer = setTimeout(check, 200);
          timer.unref?.();
        };
        socket.setTimeout(500);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
      };
      check();
    });
  }

  async startProject(id) {
    let project;
    try { project = this._project(id); } catch (error) { return { success: false, error: error.message }; }
    if (project.status === 'creating') return { success: false, error: 'Project creation is still in progress.' };
    if (project.status === 'error') return { success: false, error: project.creationError || 'Project creation did not complete.' };
    if (!project.nodeVersion) return { success: false, error: 'Select and install a Node.js version first.' };
    if (this.processRunner.getStatus(id).running) {
      return { success: true, alreadyRunning: true, port: project.port, url: `http://127.0.0.1:${project.port}` };
    }
    let scanned;
    try { scanned = this._refreshProjectMetadata(project); }
    catch (error) { return { success: false, error: error.message }; }
    if (!project.startScript) return { success: false, error: 'No runnable package.json script was found.' };
    const portStatus = await this.networkManager.checkPortStatus(project.port);
    if (!portStatus.success) return portStatus;
    if (portStatus.occupied) return { success: false, error: `Port ${project.port} is occupied by PID ${portStatus.pids.join(', ') || 'unknown'}. Use the Network tab to inspect or free it.` };
    const prepared = await this._prepareProject(project, scanned);
    if (!prepared.success) {
      this._emitTaskLog(id, { level: 'error', message: prepared.error });
      return prepared;
    }
    const selected = scanned.scripts.find(script => script.name === project.startScript);
    const isVite = /(?:^|\s)(?:vite)(?:\s|$)/i.test(selected?.command || '') || /vite/i.test(project.framework || '');
    const scriptArgs = isVite ? ['--host', '127.0.0.1', '--port', String(project.port), '--strictPort'] : [];
    const started = await this.processRunner.startApp({
      projectId: id, projectPath: project.path, script: project.startScript, scriptArgs, nodeVersion: project.nodeVersion,
      port: project.port, autoRestart: project.autoRestart
    }, log => this._send('node-ecosystem:log', log), status => this._send('node-ecosystem:status', status));
    if (!started.success) return started;
    const ready = await this._waitForPort(id, project.port);
    if (!ready) {
      const recent = this.processRunner.getLogs(id).slice(-8).map(entry => entry.message).filter(Boolean);
      await this.processRunner.stopApp(id);
      const detail = recent.find(message => /error|does not exist|failed|cannot|missing/i.test(message)) || recent.at(-1);
      return { success: false, error: detail ? `Server did not become ready: ${detail}` : `Server did not listen on port ${project.port} within 30 seconds.` };
    }
    const url = `http://127.0.0.1:${project.port}`;
    this._emitTaskLog(id, { level: 'system', message: `Application is ready at ${url}` });
    return { ...started, ready: true, url };
  }

  _isServerScript(scriptName, command = '') {
    const name = String(scriptName || '').toLowerCase();
    const value = String(command || '').toLowerCase();
    if (/^(dev|start|serve|preview|watch|server|web|api)(:|$)/.test(name)) return true;
    if (/\b(vite|next|nuxt)\s+(build|export|generate|lint|typecheck)\b/.test(value)) return false;
    return /\b(vite|nodemon|webpack\s+serve|react-scripts\s+start|next\s+(dev|start)|nuxt\s+dev|node\s+--watch)\b/.test(value);
  }

  async runProjectScript(id, scriptName) {
    let project;
    try { project = this._project(id); } catch (error) { return { success: false, error: error.message }; }
    const scanned = this._refreshProjectMetadata(project);
    const selectedScript = scanned.scripts.find(script => script.name === scriptName);
    if (!selectedScript) return { success: false, error: `Script "${scriptName}" was not found in package.json.` };
    if (this._isServerScript(scriptName, selectedScript.command)) {
      if (this.processRunner.getStatus(id).running) {
        const stopped = await this.processRunner.stopApp(id);
        if (!stopped.success) return stopped;
      }
      this.updateProject(id, { startScript: scriptName });
      return this.startProject(id);
    }
    const result = await this.projectScanner.runProjectScript(project.path, scriptName, project.nodeVersion, entry => this._emitTaskLog(id, entry));
    return result.success ? { success: true, project: scanned } : result;
  }

  async openProjectPreview(id) {
    let project;
    try { project = this._project(id); } catch (error) { return { success: false, error: error.message }; }
    if (!this.processRunner.getStatus(id).running) return { success: false, error: 'Start the application before opening its preview.' };
    const ready = await this._waitForPort(id, project.port, 3000);
    if (!ready) return { success: false, error: `The application is not responding on port ${project.port}.` };
    const url = `http://127.0.0.1:${project.port}`;
    const error = await this.shell.openExternal(url);
    return error ? { success: false, error } : { success: true, url };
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
      return this.scaffoldProject(data, targetDir);
    }));
    this._handle('node-ecosystem:templates', safe(() => this.listCustomTemplates()));
    this._handle('node-ecosystem:template-save', safe((_event, data) => this.saveCustomTemplate(data)));
    this._handle('node-ecosystem:template-remove', safe((_event, id) => this.removeCustomTemplate(id)));
    this._handle('node-ecosystem:npm-search', safe((_event, query) => this.projectScanner.searchNpmRegistry(query)));
    this._handle('node-ecosystem:npm-manage', safe(async (_event, data) => {
      const project = this._project(data.projectId);
      return this.projectScanner.manageNpmPackages(project.path, data.action, data.packageName, data.isDev, project.nodeVersion, log => this._send('node-ecosystem:task-log', { ...log, projectId: project.id }));
    }));
    this._handle('node-ecosystem:component-install', safe(async (_event, projectId, componentId) => {
      const project = this._project(projectId);
      return this.projectScanner.installProjectComponent(project.path, componentId, project.nodeVersion, log => this._emitTaskLog(project.id, log));
    }));

    this._handle('node-ecosystem:start', safe((_event, id) => this.startProject(id)));
    this._handle('node-ecosystem:run-script', safe((_event, id, scriptName) => this.runProjectScript(id, scriptName)));
    this._handle('node-ecosystem:open-preview', safe((_event, id) => this.openProjectPreview(id)));
    this._handle('node-ecosystem:stop', safe((_event, id) => this.processRunner.stopApp(id)));
    this._handle('node-ecosystem:status-one', safe((_event, id) => this.processRunner.getStatus(id)));
    this._handle('node-ecosystem:logs', safe((_event, id) => this.processRunner.getLogs(id)));
    this._handle('node-ecosystem:logs-clear', safe((_event, id) => this.processRunner.clearLogs(id)));
    this._handle('node-ecosystem:send-input', safe((_event, id, inputText) => this.processRunner.sendInput(id, inputText)));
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
