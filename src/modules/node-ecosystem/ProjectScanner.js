'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

function stripAnsi(value) {
  return String(value || '')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

class ProjectScanner {
  constructor(options = {}) {
    this.runtimeManager = options.runtimeManager;
    this.https = options.https || https;
  }

  _readPackage(projectPath) {
    const packagePath = path.join(path.resolve(projectPath), 'package.json');
    if (!fs.existsSync(packagePath)) throw new Error('package.json was not found in this project.');
    try { return { packagePath, packageJson: JSON.parse(fs.readFileSync(packagePath, 'utf8')) }; }
    catch (error) { throw new Error(`Invalid package.json: ${error.message}`); }
  }

  scanProject(projectPath) {
    const root = path.resolve(projectPath);
    const { packagePath, packageJson } = this._readPackage(root);
    const dependencies = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };
    let framework = 'Plain Node';
    if (dependencies.next) framework = 'Next.js';
    else if (dependencies.nuxt) framework = 'Vue/Nuxt';
    else if (dependencies['@nestjs/core']) framework = 'NestJS';
    else if (dependencies.electron) framework = 'Electron';
    else if (dependencies.vue) framework = 'Vue/Nuxt';
    else if (dependencies.vite && dependencies.react) framework = 'React/Vite';
    else if (dependencies.vite) framework = 'Vite';
    else if (dependencies.express) framework = 'Express';
    else if (dependencies.react) framework = 'React';

    const scripts = Object.entries(packageJson.scripts || {}).map(([name, command]) => ({ name, command: String(command) }));
    const scriptText = scripts.map(item => item.command).join(' ');
    let defaultPort = Number(packageJson.cscript?.port) || null;
    if (!defaultPort) {
      const portMatch = scriptText.match(/(?:--port(?:=|\s+)|PORT=)(\d{2,5})/i);
      if (portMatch) defaultPort = Number(portMatch[1]);
    }
    if (!defaultPort) defaultPort = framework === 'Next.js' ? 3000 : framework.includes('Vite') || framework === 'Vue/Nuxt' ? 5173 : framework === 'Express' || framework === 'NestJS' ? 3000 : 3000;

    return {
      path: root,
      packagePath,
      name: packageJson.name || path.basename(root),
      version: packageJson.version || '0.0.0',
      framework,
      scripts,
      defaultPort,
      hasNodeModules: fs.existsSync(path.join(root, 'node_modules')),
      hasDependencies: Object.keys(dependencies).length > 0,
      recommendedScript: ['dev', 'start', 'serve', 'preview'].find(name => scripts.some(script => script.name === name)) || scripts[0]?.name || '',
      packageManager: fs.existsSync(path.join(root, 'pnpm-lock.yaml')) ? 'pnpm'
        : fs.existsSync(path.join(root, 'yarn.lock')) ? 'yarn'
          : fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock')) ? 'bun' : 'npm'
    };
  }

  _npmCli(version, npx = false) {
    if (!this.runtimeManager) throw new Error('Node runtime manager is unavailable.');
    const node = this.runtimeManager.getExecutable(version, 'node');
    const cli = path.join(this.runtimeManager.getScopedEnv(version).NODE_HOME, 'node_modules', 'npm', 'bin', npx ? 'npx-cli.js' : 'npm-cli.js');
    if (!fs.existsSync(node) || !fs.existsSync(cli)) throw new Error('The selected Node.js runtime does not include npm.');
    return { node, cli, env: this.runtimeManager.getScopedEnv(version) };
  }

  _runNodeTool(version, cwd, args, onLog, useNpx = false) {
    const { node, cli, env } = this._npmCli(version, useNpx);
    return new Promise(resolve => {
      const child = spawn(node, [cli, ...args], { cwd, env, windowsHide: true, shell: false });
      const emit = (level, chunk) => stripAnsi(chunk).split(/\r?\n/).filter(Boolean).forEach(message => onLog?.({ level, message, timestamp: new Date().toISOString() }));
      child.stdout.on('data', chunk => emit('info', chunk));
      child.stderr.on('data', chunk => emit('error', chunk));
      child.once('error', error => resolve({ success: false, error: error.message }));
      child.once('close', code => resolve(code === 0 ? { success: true } : { success: false, error: `Command exited with code ${code}.` }));
    });
  }

  async scaffoldNewProject(template, name, targetDir, nodeVersion, onLog) {
    const safeName = String(name || '').trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(safeName)) return { success: false, error: 'Project name may contain only letters, numbers, dots, underscores, and hyphens.' };
    const parent = path.resolve(targetDir);
    fs.mkdirSync(parent, { recursive: true });
    const projectPath = path.join(parent, safeName);
    if (fs.existsSync(projectPath) && fs.readdirSync(projectPath).length) return { success: false, error: 'Target project folder is not empty.' };
    const normalized = String(template || '').toLowerCase();
    let result;
    if (normalized === 'next' || normalized === 'nextjs') {
      result = await this._runNodeTool(nodeVersion, parent, ['--yes', 'create-next-app@latest', safeName, '--yes'], onLog, true);
    } else if (normalized.startsWith('vite')) {
      const viteTemplate = normalized.includes('vue') ? 'vue' : normalized.includes('vanilla') ? 'vanilla' : 'react';
      result = await this._runNodeTool(nodeVersion, parent, ['--yes', 'create-vite@latest', safeName, '--template', viteTemplate], onLog, true);
      if (result.success) result = await this._runNodeTool(nodeVersion, projectPath, ['install'], onLog);
    } else if (normalized === 'express') {
      fs.mkdirSync(path.join(projectPath, 'src'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({
        name: safeName.toLowerCase(), version: '1.0.0', private: true, main: 'src/index.js',
        scripts: { start: 'node src/index.js', dev: 'node --watch src/index.js' }, dependencies: { express: '^5.1.0' }
      }, null, 2) + '\n');
      fs.writeFileSync(path.join(projectPath, 'src', 'index.js'), "const express = require('express');\nconst app = express();\nconst port = Number(process.env.PORT) || 3000;\napp.get('/', (_req, res) => res.json({ message: 'C-Script Express app is running' }));\napp.listen(port, '127.0.0.1', () => console.log(`Express listening on http://127.0.0.1:${port}`));\n");
      fs.writeFileSync(path.join(projectPath, '.gitignore'), 'node_modules/\n.env\n');
      result = await this._runNodeTool(nodeVersion, projectPath, ['install'], onLog);
    } else return { success: false, error: 'Unsupported template. Choose Vite, Next.js, or Express.' };
    return result.success ? { success: true, projectPath, project: this.scanProject(projectPath) } : result;
  }

  searchNpmRegistry(query) {
    const value = String(query || '').trim();
    if (!value) return Promise.resolve({ success: true, objects: [], total: 0 });
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(value)}&size=25`;
    return new Promise(resolve => {
      const request = this.https.get(url, { headers: { Accept: 'application/json', 'User-Agent': 'C-Script-LocalHost-Panel' } }, response => {
        if (response.statusCode !== 200) { response.resume(); return resolve({ success: false, error: `npm registry returned HTTP ${response.statusCode}.` }); }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { if (body.length < 2 * 1024 * 1024) body += chunk; });
        response.on('end', () => {
          try { const data = JSON.parse(body); resolve({ success: true, objects: data.objects || [], total: data.total || 0 }); }
          catch (error) { resolve({ success: false, error: error.message }); }
        });
      });
      request.setTimeout(15000, () => request.destroy(new Error('npm registry request timed out.')));
      request.on('error', error => resolve({ success: false, error: error.message }));
    });
  }

  async runProjectScript(projectPath, scriptName, nodeVersion, onLog, scriptArgs = []) {
    const root = path.resolve(projectPath);
    const { packageJson } = this._readPackage(root);
    const name = String(scriptName || '').trim();
    if (!name || !Object.prototype.hasOwnProperty.call(packageJson.scripts || {}, name)) {
      return { success: false, error: `Script "${name}" was not found in package.json.` };
    }
    const args = ['run', name];
    if (Array.isArray(scriptArgs) && scriptArgs.length) args.push('--', ...scriptArgs.map(String));
    return this._runNodeTool(nodeVersion, root, args, onLog);
  }

  async manageNpmPackages(projectPath, action, pkgName, isDev, nodeVersion, onLog) {
    const root = path.resolve(projectPath);
    this._readPackage(root);
    const packageName = String(pkgName || '').trim();
    if (packageName && !/^(?:@[-\w.]+\/)?[-\w.]+(?:@[^\s]+)?$/.test(packageName)) return { success: false, error: 'Invalid npm package name.' };
    let args;
    switch (action) {
      case 'install': args = ['install', packageName, ...(isDev ? ['--save-dev'] : [])]; break;
      case 'uninstall': args = ['uninstall', packageName]; break;
      case 'update': args = packageName ? ['update', packageName] : ['update']; break;
      case 'installAll': args = ['install']; break;
      default: return { success: false, error: 'Unsupported package action.' };
    }
    const result = await this._runNodeTool(nodeVersion, root, args, onLog);
    return result.success ? { success: true, project: this.scanProject(root) } : result;
  }
}

module.exports = ProjectScanner;
