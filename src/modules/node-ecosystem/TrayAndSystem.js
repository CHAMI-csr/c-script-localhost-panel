'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

class TrayAndSystem {
  constructor(options = {}) {
    this.runtimeManager = options.runtimeManager;
    this.shell = options.shell || null;
    this.Menu = options.Menu || null;
  }

  _validProjectPath(projectPath) {
    const root = path.resolve(projectPath || '');
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('Project folder does not exist.');
    return root;
  }

  openInVSCode(projectPath) {
    try {
      const root = this._validProjectPath(projectPath);
      const child = spawn('code', ['.'], { cwd: root, windowsHide: true, detached: true, stdio: 'ignore', shell: process.platform === 'win32' });
      child.unref();
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  }

  openScopedTerminal(projectPath, nodeVersion) {
    try {
      const root = this._validProjectPath(projectPath);
      const env = this.runtimeManager.getScopedEnv(nodeVersion);
      if (process.platform === 'win32') {
        const child = spawn('cmd.exe', ['/d', '/k', `title C-Script Node ${nodeVersion}`], { cwd: root, env, windowsHide: false, detached: true, stdio: 'ignore', shell: false });
        child.unref();
      } else {
        const terminal = process.env.TERMINAL || 'x-terminal-emulator';
        const child = spawn(terminal, [], { cwd: root, env, detached: true, stdio: 'ignore' });
        child.unref();
      }
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  }

  async openInExplorer(projectPath) {
    try {
      const root = this._validProjectPath(projectPath);
      if (this.shell?.openPath) {
        const error = await this.shell.openPath(root);
        return error ? { success: false, error } : { success: true };
      }
      return new Promise(resolve => execFile(process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [root], { windowsHide: true }, error => resolve(error ? { success: false, error: error.message } : { success: true })));
    } catch (error) { return { success: false, error: error.message }; }
  }

  buildTrayMenu(runningApps, actions = {}) {
    const apps = Array.isArray(runningApps) ? runningApps : [];
    const template = [
      { label: 'Node Applications', enabled: false },
      ...(apps.length ? apps.map(app => ({
        label: `${app.name || app.projectId} · :${app.port || '?'}`,
        submenu: [
          { label: 'Open', click: () => actions.open?.(app) },
          { label: 'Open Console', click: () => actions.console?.(app) },
          { label: 'Restart', click: () => actions.restart?.(app) },
          { label: 'Stop', click: () => actions.stop?.(app) }
        ]
      })) : [{ label: 'No running Node apps', enabled: false }])
    ];
    return this.Menu?.buildFromTemplate ? this.Menu.buildFromTemplate(template) : template;
  }
}

module.exports = TrayAndSystem;
