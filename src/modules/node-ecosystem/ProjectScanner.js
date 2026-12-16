'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');

function stripAnsi(value) {
  return String(value || '')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

const COMPONENT_CATALOG = Object.freeze([
  { id: 'tailwind', name: 'Tailwind CSS', description: 'Utility-first styling', packages: ['tailwindcss'], vitePackages: ['tailwindcss', '@tailwindcss/vite'], nextPackages: ['tailwindcss', '@tailwindcss/postcss', 'postcss'], dev: true, frameworks: ['React/Vite', 'Vite', 'Vue/Nuxt', 'Next.js'] },
  { id: 'typescript', name: 'TypeScript', description: 'Static type checking', packages: ['typescript', '@types/node'], reactPackages: ['typescript', '@types/node', '@types/react', '@types/react-dom'], dev: true },
  { id: 'eslint', name: 'ESLint', description: 'JavaScript and TypeScript linting', packages: ['eslint'], dev: true },
  { id: 'prettier', name: 'Prettier', description: 'Consistent code formatting', packages: ['prettier'], dev: true },
  { id: 'vitest', name: 'Vitest', description: 'Fast unit testing for Vite projects', packages: ['vitest'], dev: true, frameworks: ['React/Vite', 'Vite', 'Vue/Nuxt'] },
  { id: 'react-router', name: 'React Router', description: 'Client-side routing', packages: ['react-router-dom'], dev: false, frameworks: ['React/Vite', 'React'] },
  { id: 'tanstack-query', name: 'TanStack Query', description: 'Server-state and data fetching', packages: ['@tanstack/react-query'], dev: false, frameworks: ['React/Vite', 'React', 'Next.js'] },
  { id: 'axios', name: 'Axios', description: 'HTTP client', packages: ['axios'], dev: false },
  { id: 'zustand', name: 'Zustand', description: 'Lightweight application state', packages: ['zustand'], dev: false, frameworks: ['React/Vite', 'React', 'Next.js'] },
  { id: 'lucide-react', name: 'Lucide Icons', description: 'React icon components', packages: ['lucide-react'], dev: false, frameworks: ['React/Vite', 'React', 'Next.js'] }
]);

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

  _componentPackages(component, framework, dependencies) {
    if (component.id === 'tailwind') {
      if (/vite/i.test(framework)) return component.vitePackages;
      if (framework === 'Next.js') return component.nextPackages;
    }
    if (component.id === 'typescript' && (dependencies.react || /react|next/i.test(framework))) return component.reactPackages;
    return component.packages;
  }

  _buildComponentInventory(framework, packageJson) {
    const production = packageJson.dependencies || {};
    const development = packageJson.devDependencies || {};
    const all = { ...production, ...development };
    return COMPONENT_CATALOG
      .filter(component => !component.frameworks || component.frameworks.includes(framework))
      .map(component => {
        const packages = this._componentPackages(component, framework, all);
        const installedPackages = packages.filter(name => Object.prototype.hasOwnProperty.call(all, name));
        return {
          id: component.id,
          name: component.name,
          description: component.description,
          packages,
          dev: component.dev,
          installed: installedPackages.length === packages.length,
          partial: installedPackages.length > 0 && installedPackages.length < packages.length,
          installedPackages,
          versions: Object.fromEntries(installedPackages.map(name => [name, all[name]]))
        };
      });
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
      dependencies: [
        ...Object.entries(packageJson.dependencies || {}).map(([name, version]) => ({ name, version, type: 'production' })),
        ...Object.entries(packageJson.devDependencies || {}).map(([name, version]) => ({ name, version, type: 'development' }))
      ].sort((a, b) => a.name.localeCompare(b.name)),
      components: this._buildComponentInventory(framework, packageJson),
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

  _runExternal(executable, args, cwd, onLog) {
    return new Promise(resolve => {
      let settled = false;
      const child = spawn(executable, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const emit = (level, chunk) => stripAnsi(chunk).split(/\r?\n/).filter(Boolean).forEach(message => onLog?.({ level, message, timestamp: new Date().toISOString() }));
      child.stdout?.on('data', chunk => emit('info', chunk));
      child.stderr?.on('data', chunk => emit('info', chunk));
      child.once('error', error => {
        if (settled) return;
        settled = true;
        resolve({ success: false, error: error.message, code: error.code || null });
      });
      child.once('close', code => {
        if (settled) return;
        settled = true;
        resolve(code === 0 ? { success: true } : { success: false, error: `${executable} exited with code ${code}.`, exitCode: code });
      });
    });
  }

  _validateRepositoryUrl(repositoryUrl) {
    const value = String(repositoryUrl || '').trim();
    if (!value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Enter a valid Git repository URL.');
    if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_.\/-]+(?:\.git)?$/i.test(value)) return value;
    let parsed;
    try { parsed = new URL(value); } catch (_) { throw new Error('Repository URL must use HTTPS, SSH, or the git@host:path format.'); }
    if (!['https:', 'ssh:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
      throw new Error('Repository URL must use HTTPS or SSH and must not contain embedded credentials.');
    }
    return parsed.toString();
  }

  _githubArchiveUrl(repositoryUrl) {
    try {
      const parsed = new URL(repositoryUrl);
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return null;
      const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (parts.length !== 2) return null;
      const owner = parts[0];
      const repository = parts[1].replace(/\.git$/i, '');
      if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository)) return null;
      return `https://github.com/${owner}/${repository}/archive/HEAD.zip`;
    } catch (_) { return null; }
  }

  _downloadArchive(url, destination, onLog, redirects = 0) {
    if (redirects > 5) return Promise.resolve({ success: false, error: 'Repository archive redirected too many times.' });
    let parsed;
    try { parsed = new URL(url); } catch (_) { return Promise.resolve({ success: false, error: 'Repository archive URL is invalid.' }); }
    if (parsed.protocol !== 'https:') return Promise.resolve({ success: false, error: 'Repository archive downloads require HTTPS.' });
    return new Promise(resolve => {
      let settled = false;
      const finish = result => { if (!settled) { settled = true; resolve(result); } };
      const request = this.https.get(parsed.toString(), { headers: { 'User-Agent': 'C-Script-LocalHost-Panel', Accept: 'application/zip' } }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          let redirected;
          try { redirected = new URL(response.headers.location, url).toString(); }
          catch (_) { return finish({ success: false, error: 'Repository archive returned an invalid redirect URL.' }); }
          return this._downloadArchive(redirected, destination, onLog, redirects + 1).then(finish);
        }
        if (response.statusCode !== 200) {
          response.resume();
          return finish({ success: false, error: `Repository archive download returned HTTP ${response.statusCode}.` });
        }
        const total = Number(response.headers['content-length']) || 0;
        const maximum = 500 * 1024 * 1024;
        if (total > maximum) { response.resume(); return finish({ success: false, error: 'Repository archive exceeds the 500 MB safety limit.' }); }
        let received = 0;
        const output = fs.createWriteStream(destination, { flags: 'wx' });
        response.on('data', chunk => {
          received += chunk.length;
          if (received > maximum) {
            const error = new Error('Repository archive exceeds the 500 MB safety limit.');
            response.destroy(error);
            output.destroy(error);
            return;
          }
          if (!total || received === chunk.length || received === total || received % (5 * 1024 * 1024) < chunk.length) {
            onLog?.({ level: 'info', message: total ? `Downloading repository archive: ${Math.round(received / total * 100)}%` : `Downloaded ${Math.round(received / 1024 / 1024)} MB`, timestamp: new Date().toISOString() });
          }
        });
        response.once('error', error => finish({ success: false, error: error.message }));
        response.pipe(output);
        output.once('finish', () => output.close(error => finish(error ? { success: false, error: error.message } : { success: true })));
        output.once('error', error => finish({ success: false, error: error.message }));
      });
      request.setTimeout(60000, () => request.destroy(new Error('Repository archive download timed out.')));
      request.once('error', error => finish({ success: false, error: error.message }));
    });
  }

  async _importGithubArchive(repositoryUrl, projectPath, onLog) {
    const archiveUrl = this._githubArchiveUrl(repositoryUrl);
    if (!archiveUrl) return { success: false, error: 'Git is unavailable and ZIP fallback is supported for public GitHub repository links only.' };
    const parent = path.dirname(projectPath);
    const token = `${process.pid}-${Date.now()}`;
    const archivePath = path.join(parent, `.cscript-import-${token}.zip`);
    const stagePath = path.join(parent, `.cscript-import-${token}`);
    try {
      onLog?.({ level: 'system', message: 'Git is unavailable or clone failed. Downloading the public GitHub ZIP archive...', timestamp: new Date().toISOString() });
      const downloaded = await this._downloadArchive(archiveUrl, archivePath, onLog);
      if (!downloaded.success) return downloaded;
      fs.mkdirSync(stagePath, { recursive: true });
      const zip = new AdmZip(archivePath);
      let expandedBytes = 0;
      for (const entry of zip.getEntries()) {
        const normalized = entry.entryName.replace(/\\/g, '/');
        if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')) throw new Error('Repository archive contains an unsafe path.');
        expandedBytes += Number(entry.header?.size) || 0;
        if (expandedBytes > 1024 * 1024 * 1024) throw new Error('Repository archive exceeds the 1 GB extracted-size safety limit.');
      }
      zip.extractAllTo(stagePath, true);
      const entries = fs.readdirSync(stagePath, { withFileTypes: true });
      const source = entries.length === 1 && entries[0].isDirectory() ? path.join(stagePath, entries[0].name) : stagePath;
      if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });
      fs.renameSync(source, projectPath);
      onLog?.({ level: 'system', message: 'Repository archive extracted successfully.', timestamp: new Date().toISOString() });
      return { success: true, method: 'zip' };
    } catch (error) {
      return { success: false, error: `Could not import repository archive: ${error.message}` };
    } finally {
      try { fs.rmSync(archivePath, { force: true }); } catch (_) {}
      try { fs.rmSync(stagePath, { recursive: true, force: true }); } catch (_) {}
    }
  }

  async importFromRepository(repositoryUrl, name, targetDir, onLog) {
    let url;
    try { url = this._validateRepositoryUrl(repositoryUrl); }
    catch (error) { return { success: false, error: error.message };
    }
    const safeName = String(name || '').trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(safeName)) return { success: false, error: 'Project name may contain only letters, numbers, dots, underscores, and hyphens.' };
    const parent = path.resolve(targetDir);
    const projectPath = path.join(parent, safeName);
    fs.mkdirSync(parent, { recursive: true });
    if (fs.existsSync(projectPath) && fs.readdirSync(projectPath).length) return { success: false, error: 'Target project folder is not empty.' };
    try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch (_) {}
    onLog?.({ level: 'system', message: `Importing repository into ${projectPath}`, timestamp: new Date().toISOString() });
    // Argument arrays preserve Windows paths containing spaces without unsafe shell interpolation.
    let imported = await this._runExternal('git', ['clone', '--progress', '--depth', '1', '--', url, projectPath], parent, onLog);
    if (!imported.success) {
      try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch (_) {}
      imported = await this._importGithubArchive(url, projectPath, onLog);
    } else imported.method = 'git';
    if (!imported.success) return imported;
    try {
      const project = this.scanProject(projectPath);
      return { success: true, projectPath, project, method: imported.method };
    } catch (error) {
      return { success: false, error: `Repository imported, but no valid Node.js project was detected: ${error.message}`, projectPath };
    }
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

  async installProjectComponent(projectPath, componentId, nodeVersion, onLog) {
    const root = path.resolve(projectPath);
    const { packageJson } = this._readPackage(root);
    const scanned = this.scanProject(root);
    const component = COMPONENT_CATALOG.find(item => item.id === componentId);
    if (!component || (component.frameworks && !component.frameworks.includes(scanned.framework))) {
      return { success: false, error: 'This component is not available for the detected project framework.' };
    }
    const all = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };
    const packages = this._componentPackages(component, scanned.framework, all);
    const missing = packages.filter(name => !Object.prototype.hasOwnProperty.call(all, name));
    if (!missing.length) return { success: true, alreadyInstalled: true, project: scanned };
    const args = ['install', ...missing, ...(component.dev ? ['--save-dev'] : [])];
    const result = await this._runNodeTool(nodeVersion, root, args, onLog);
    if (!result.success) return result;
    return {
      success: true,
      component: { id: component.id, name: component.name, packages: missing },
      project: this.scanProject(root)
    };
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
