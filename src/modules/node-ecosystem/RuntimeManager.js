'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { execFile } = require('child_process');
const AdmZip = require('adm-zip');

class RuntimeManager {
  constructor(options = {}) {
    this.appRoot = path.resolve(options.appRoot || path.join(os.homedir(), '.c-script'));
    this.nodeRoot = path.join(this.appRoot, 'bin', 'node');
    this.bunRoot = path.join(this.appRoot, 'bin', 'bun');
    this.https = options.https || https;
    fs.mkdirSync(this.nodeRoot, { recursive: true });
  }

  _normalizeVersion(version) {
    const value = String(version || '').trim();
    if (!/^v?\d+\.\d+\.\d+$/.test(value)) throw new Error('Invalid Node.js version.');
    return value.startsWith('v') ? value : `v${value}`;
  }

  _request(url, responseType = 'json', redirects = 0) {
    if (redirects > 5) return Promise.reject(new Error('Too many redirects.'));
    return new Promise((resolve, reject) => {
      const request = this.https.get(url, { headers: { 'User-Agent': 'C-Script-LocalHost-Panel' } }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          return this._request(new URL(response.headers.location, url).toString(), responseType, redirects + 1).then(resolve, reject);
        }
        if (response.statusCode !== 200) {
          response.resume();
          return reject(new Error(`Node.js service returned HTTP ${response.statusCode}.`));
        }
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if (responseType === 'buffer') return resolve(buffer);
          try { resolve(JSON.parse(buffer.toString('utf8'))); }
          catch (error) { reject(new Error(`Invalid Node.js version response: ${error.message}`)); }
        });
      });
      request.setTimeout(20000, () => request.destroy(new Error('Node.js request timed out.')));
      request.on('error', reject);
    });
  }

  async fetchAvailableVersions() {
    const releases = await this._request('https://nodejs.org/dist/index.json');
    return releases
      .filter(item => /^v\d+\.\d+\.\d+$/.test(item.version) && (item.lts || item.security === false))
      .map(item => ({
        version: item.version,
        lts: item.lts || false,
        current: !item.lts,
        date: item.date,
        npm: item.npm || null,
        security: Boolean(item.security),
        files: item.files || []
      }))
      .filter(item => item.files.includes('win-x64-zip'));
  }

  _download(url, destination, onProgress) {
    return new Promise((resolve, reject) => {
      const perform = (targetUrl, redirects = 0) => {
        if (redirects > 5) return reject(new Error('Too many download redirects.'));
        const request = this.https.get(targetUrl, { headers: { 'User-Agent': 'C-Script-LocalHost-Panel' } }, response => {
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            response.resume();
            return perform(new URL(response.headers.location, targetUrl).toString(), redirects + 1);
          }
          if (response.statusCode !== 200) {
            response.resume();
            return reject(new Error(`Node.js download failed with HTTP ${response.statusCode}.`));
          }
          const total = Number(response.headers['content-length']) || 0;
          let received = 0;
          const stream = fs.createWriteStream(destination, { flags: 'wx' });
          response.on('data', chunk => {
            received += chunk.length;
            onProgress?.({ receivedBytes: received, totalBytes: total, percent: total ? Math.round(received / total * 100) : null });
          });
          response.pipe(stream);
          stream.on('finish', () => stream.close(() => resolve(destination)));
          stream.on('error', error => {
            response.destroy();
            try { fs.unlinkSync(destination); } catch (_) {}
            reject(error);
          });
        });
        request.setTimeout(60000, () => request.destroy(new Error('Node.js download timed out.')));
        request.on('error', error => {
          try { fs.unlinkSync(destination); } catch (_) {}
          reject(error);
        });
      };
      perform(url);
    });
  }

  async installVersion(version, onProgress) {
    const normalized = this._normalizeVersion(version);
    const finalDir = path.join(this.nodeRoot, normalized);
    if (fs.existsSync(path.join(finalDir, 'node.exe'))) return { success: true, version: normalized, path: finalDir, alreadyInstalled: true };
    const zipPath = path.join(os.tmpdir(), `cscript-node-${normalized}-${Date.now()}.zip`);
    const stageDir = path.join(this.nodeRoot, `.install-${normalized}-${Date.now()}`);
    const url = `https://nodejs.org/dist/${normalized}/node-${normalized}-win-x64.zip`;
    try {
      onProgress?.({ stage: 'download', message: `Downloading Node.js ${normalized}...`, percent: 0 });
      await this._download(url, zipPath, progress => onProgress?.({ stage: 'download', message: `Downloading Node.js ${normalized}...`, ...progress }));
      onProgress?.({ stage: 'extract', message: `Extracting Node.js ${normalized}...`, percent: 100 });
      fs.mkdirSync(stageDir, { recursive: true });
      new AdmZip(zipPath).extractAllTo(stageDir, true);
      const expectedFolder = path.join(stageDir, `node-${normalized}-win-x64`);
      const extractedRoot = fs.existsSync(expectedFolder)
        ? expectedFolder
        : path.join(stageDir, fs.readdirSync(stageDir).find(name => fs.existsSync(path.join(stageDir, name, 'node.exe'))) || '');
      if (!extractedRoot || !fs.existsSync(path.join(extractedRoot, 'node.exe'))) throw new Error('Downloaded Node.js archive did not contain node.exe.');
      const verification = await this._exec(path.join(extractedRoot, 'node.exe'), ['--version']);
      if (!verification.success || verification.stdout.trim() !== normalized) throw new Error('Downloaded Node.js executable failed version verification.');
      if (fs.existsSync(finalDir)) fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(extractedRoot, finalDir);
      onProgress?.({ stage: 'complete', message: `Node.js ${normalized} installed.`, percent: 100 });
      return { success: true, version: normalized, path: finalDir };
    } catch (error) {
      return { success: false, error: error.message };
    } finally {
      try { fs.unlinkSync(zipPath); } catch (_) {}
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  _exec(file, args, options = {}) {
    return new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 20000, ...options }, (error, stdout, stderr) => resolve({
      success: !error,
      stdout: String(stdout || ''),
      stderr: String(stderr || error?.message || '')
    })));
  }

  listInstalledVersions() {
    try {
      return fs.readdirSync(this.nodeRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name) && fs.existsSync(path.join(this.nodeRoot, entry.name, 'node.exe')))
        .map(entry => ({ version: entry.name, path: path.join(this.nodeRoot, entry.name) }))
        .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
    } catch (_) { return []; }
  }

  deleteVersion(version) {
    const normalized = this._normalizeVersion(version);
    const target = path.join(this.nodeRoot, normalized);
    if (!fs.existsSync(target)) return { success: true, alreadyMissing: true };
    fs.rmSync(target, { recursive: true, force: true });
    return { success: !fs.existsSync(target) };
  }

  getScopedEnv(version, baseEnv = process.env) {
    const normalized = this._normalizeVersion(version);
    const nodeDir = path.join(this.nodeRoot, normalized);
    if (!fs.existsSync(path.join(nodeDir, 'node.exe'))) throw new Error(`Node.js ${normalized} is not installed.`);
    const paths = [
      nodeDir,
      path.join(nodeDir, 'node_modules', 'npm', 'bin'),
      this.bunRoot,
      path.join(os.homedir(), '.bun', 'bin')
    ].filter(item => item && fs.existsSync(item));
    const existing = String(baseEnv.PATH || baseEnv.Path || '').split(path.delimiter).filter(Boolean);
    const seen = new Set();
    const scopedPath = [...paths, ...existing].filter(item => {
      const key = path.resolve(item).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).join(path.delimiter);
    return {
      ...baseEnv,
      PATH: scopedPath,
      Path: scopedPath,
      NODE_HOME: nodeDir,
      COREPACK_HOME: path.join(this.appRoot, 'data', 'corepack'),
      npm_config_prefix: path.join(this.appRoot, 'data', 'npm-global')
    };
  }

  async setGlobalSystemNode(version) {
    if (process.platform !== 'win32') return { success: false, error: 'Global User PATH management is available on Windows only.' };
    const normalized = this._normalizeVersion(version);
    const nodeDir = path.join(this.nodeRoot, normalized);
    if (!fs.existsSync(path.join(nodeDir, 'node.exe'))) return { success: false, error: `Node.js ${normalized} is not installed.` };
    const escapedRoot = this.nodeRoot.replace(/'/g, "''");
    const escapedTarget = nodeDir.replace(/'/g, "''");
    const script = `$root='${escapedRoot}';$target='${escapedTarget}';$items=([Environment]::GetEnvironmentVariable('Path','User') -split ';') | Where-Object { $_ -and -not $_.TrimEnd('\\').StartsWith($root.TrimEnd('\\'),[StringComparison]::OrdinalIgnoreCase) };$new=@($target)+$items;[Environment]::SetEnvironmentVariable('Path',($new -join ';'),'User')`;
    const result = await this._exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    return result.success ? { success: true, version: normalized, path: nodeDir } : { success: false, error: result.stderr };
  }

  getExecutable(version, tool = 'node') {
    const env = this.getScopedEnv(version);
    const nodeDir = env.NODE_HOME;
    const known = {
      node: path.join(nodeDir, 'node.exe'),
      npm: path.join(nodeDir, 'npm.cmd'),
      npx: path.join(nodeDir, 'npx.cmd'),
      corepack: path.join(nodeDir, 'corepack.cmd'),
      yarn: path.join(nodeDir, 'yarn.cmd'),
      pnpm: path.join(nodeDir, 'pnpm.cmd'),
      bun: fs.existsSync(path.join(this.bunRoot, 'bun.exe')) ? path.join(this.bunRoot, 'bun.exe') : path.join(os.homedir(), '.bun', 'bin', 'bun.exe')
    };
    return known[tool] || path.join(nodeDir, tool);
  }
}

module.exports = RuntimeManager;
