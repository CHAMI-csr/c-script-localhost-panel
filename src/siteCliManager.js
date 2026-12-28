'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EXCLUDED_DIRECTORIES = new Set(['.git', '.idea', '.vscode', 'node_modules', 'vendor', 'storage', 'cache', 'logs']);
const SCRIPT_HINT = /(?:^|[._-])(seed|seeder|setup|install|import|migrate|cli|command|task)(?:[._-]|$)/i;

class SiteCliManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.spawn = options.spawn || spawn;
    this.jobs = new Map();
    this.nextJobId = 1;
    this.maxOutputBytes = Number(options.maxOutputBytes) || 512 * 1024;
    this.timeoutMs = Number(options.timeoutMs) || 5 * 60 * 1000;
  }

  _root(site) {
    if (!site || typeof site.root !== 'string') throw new Error('Site was not found.');
    const root = fs.realpathSync(site.root);
    if (!fs.statSync(root).isDirectory()) throw new Error('The site folder is unavailable.');
    return root;
  }

  _relativePath(value) {
    const normalized = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || normalized.length > 240 || path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
      throw new Error('Enter a PHP script path relative to the site folder.');
    }
    const segments = normalized.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..')) throw new Error('The script path is invalid.');
    if (path.posix.extname(normalized).toLowerCase() !== '.php') throw new Error('CLI scripts must use the .php extension.');
    return segments.join(path.sep);
  }

  _scriptPath(site, relativePath, mustExist = true) {
    const root = this._root(site);
    const relative = this._relativePath(relativePath);
    const target = path.resolve(root, relative);
    const inside = target.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`);
    if (!inside) throw new Error('The CLI script must remain inside the site folder.');
    if (!mustExist) {
      let cursor = root;
      for (const segment of path.dirname(relative).split(path.sep).filter(part => part && part !== '.')) {
        cursor = path.join(cursor, segment);
        if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw new Error('CLI script folders cannot use symbolic links.');
      }
    }
    if (mustExist) {
      const realTarget = fs.realpathSync(target);
      if (!realTarget.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`) || !fs.statSync(realTarget).isFile()) {
        throw new Error('The CLI script is unavailable.');
      }
      return { root, target: realTarget, relative };
    }
    return { root, target, relative };
  }

  list(site) {
    let root;
    try { root = this._root(site); } catch (error) { return { success: false, error: error.message, scripts: [] }; }
    const scripts = [];
    const walk = (directory, depth) => {
      if (depth > 5 || scripts.length >= 200) return;
      let entries;
      try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
      for (const entry of entries) {
        if (scripts.length >= 200) break;
        if (entry.isSymbolicLink()) continue;
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) walk(absolute, depth + 1);
        } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.php') {
          const relative = path.relative(root, absolute).split(path.sep).join('/');
          if (SCRIPT_HINT.test(relative) || /^(scripts?|bin|database)[/\\]/i.test(relative)) scripts.push(relative);
        }
      }
    };
    walk(root, 0);
    return { success: true, scripts: scripts.sort((a, b) => a.localeCompare(b)), truncated: scripts.length >= 200 };
  }

  create(site, relativePath) {
    try {
      const { target, relative } = this._scriptPath(site, relativePath, false);
      if (fs.existsSync(target)) return { success: false, error: 'A file already exists at this script path.' };
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const label = path.basename(relative, '.php').replace(/[-_]+/g, ' ');
      const content = `<?php\n\ndeclare(strict_types=1);\n\nif (PHP_SAPI !== 'cli') {\n    http_response_code(403);\n    exit('This script can only be executed from the command line (CLI).');\n}\n\n// ${label || 'Site CLI script'}\n// Bootstrap your application here when needed, then add the seed/setup logic below.\n\necho "CLI script completed.\\n";\n`;
      fs.writeFileSync(target, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return { success: true, script: relative.split(path.sep).join('/') };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  run(site, relativePath, phpManager) {
    let resolved;
    try { resolved = this._scriptPath(site, relativePath, true); }
    catch (error) { return Promise.resolve({ success: false, error: error.message }); }
    const binary = phpManager ? phpManager.getBinaryForSite(site) : 'php';
    const id = `site_cli_${this.nextJobId++}`;
    let child;
    try {
      child = this.spawn(binary, [resolved.target], {
        cwd: resolved.root,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) { return Promise.resolve({ success: false, error: error.message }); }
    const job = { id, siteId: site.id, script: resolved.relative.split(path.sep).join('/'), child, outputBytes: 0, closed: false };
    this.jobs.set(id, job);
    const send = (stream, output, extra = {}) => this.emit('output', { jobId: id, siteId: site.id, script: job.script, stream, output, ...extra });
    const output = (stream, chunk) => {
      const text = chunk.toString();
      job.outputBytes += Buffer.byteLength(text);
      if (job.outputBytes > this.maxOutputBytes) {
        if (!job.outputLimitReached) {
          job.outputLimitReached = true;
          send('stderr', '\nOutput limit reached; process stopped.\n');
          this.stop(id);
        }
        return;
      }
      send(stream, text);
    };
    child.stdout?.on('data', chunk => output('stdout', chunk));
    child.stderr?.on('data', chunk => output('stderr', chunk));
    child.once('error', error => send('stderr', `${error.message}\n`));
    const timer = setTimeout(() => {
      if (!job.closed) {
        send('stderr', '\nCLI script timed out after five minutes.\n');
        this.stop(id);
      }
    }, this.timeoutMs);
    timer.unref?.();
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      job.closed = true;
      this.jobs.delete(id);
      send('status', code === 0 ? '\nScript completed successfully.\n' : `\nScript exited (${signal || code}).\n`, { done: true, code });
    });
    return Promise.resolve({ success: true, jobId: id, running: true, script: job.script });
  }

  stop(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.closed) return { success: false, error: 'CLI script is not running.' };
    job.closed = true;
    try { job.child.kill('SIGTERM'); } catch (_) {}
    const timer = setTimeout(() => { if (job.child.exitCode === null) try { job.child.kill('SIGKILL'); } catch (_) {} }, 3000);
    timer.unref?.();
    return { success: true };
  }

  async stopAll() {
    const jobs = [...this.jobs.values()];
    jobs.forEach(job => this.stop(job.id));
    await Promise.all(jobs.map(job => new Promise(resolve => {
      if (job.child.exitCode !== null || job.child.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 5000);
      timer.unref?.();
      job.child.once('close', () => { clearTimeout(timer); resolve(); });
    })));
  }
}

module.exports = SiteCliManager;
