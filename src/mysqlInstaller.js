/**
 * MysqlInstaller - Standalone MySQL / MariaDB Downloader & Service Manager
 * Detects existing Windows MySQL services (e.g. MySQL80) and provides
 * a 1-click standalone downloader for portable MariaDB / MySQL.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const https = require('https');
const { spawn, exec, execFile } = require('child_process');
const { EventEmitter } = require('events');

const MARIADB_VERSION = '11.4.3';
const MARIADB_ARCHIVE_URL = 'https://archive.mariadb.org/';
const VERSION_CACHE_MS = 6 * 60 * 60 * 1000;
const MARIADB_DOWNLOAD_URL = version => `${MARIADB_ARCHIVE_URL}mariadb-${version}/winx64-packages/mariadb-${version}-winx64.zip`;
const MARIADB_DOWNLOAD_API_URL = version => `https://downloads.mariadb.org/rest-api/mariadb/${version}/mariadb-${version}-winx64.zip`;
const FALLBACK_VERSIONS = [{ version: MARIADB_VERSION, branch: '11.4', label: `MariaDB ${MARIADB_VERSION} LTS` }];

class MysqlInstaller extends EventEmitter {
  constructor() {
    super();
    this.userProfile = process.env.USERPROFILE || os.homedir() || '';
    const appData = process.env.APPDATA || (this.userProfile ? path.join(this.userProfile, 'AppData', 'Roaming') : '');
    this.baseDir = path.join(appData, 'c-script-localhost', 'mysql');
    this.binDir = path.join(this.baseDir, 'bin');
    this.exePath = path.join(this.binDir, 'mysqld.exe');
    this.mariadbExe = path.join(this.binDir, 'mariadbd.exe');
    this.dataDir = path.join(this.baseDir, 'data');
    this.confPath = path.join(this.baseDir, 'my.ini');
    this.ownedProcess = null;
    this.ownedWindowsService = null;
    this.backupDir = path.join(this.baseDir, 'backups');
    this._versionCache = null;
    this._downloadUrlCache = new Map();

    this._ensureDir(this.baseDir);
  }

  _ensureDir(dir) {
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    }
  }

  /**
   * Check if standalone MySQL/MariaDB binary is installed in AppData
   */
  isStandaloneInstalled() {
    return fs.existsSync(this.exePath) || fs.existsSync(this.mariadbExe);
  }

  getEffectiveExe() {
    if (fs.existsSync(this.exePath)) return this.exePath;
    if (fs.existsSync(this.mariadbExe)) return this.mariadbExe;
    return null;
  }

  _compareVersions(a, b) {
    const left = String(a || '').split('.').map(Number);
    const right = String(b || '').split('.').map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const difference = (left[i] || 0) - (right[i] || 0);
      if (difference) return difference;
    }
    return 0;
  }

  _capture(file, args = [], options = {}) {
    return new Promise(resolve => {
      execFile(file, args, { windowsHide: true, timeout: 15000, ...options }, (error, stdout, stderr) => resolve({
        success: !error,
        output: String(stdout || stderr || error?.message || '').trim(),
        error: error?.message || null
      }));
    });
  }

  async getInstalledVersion(exePath = this.getEffectiveExe()) {
    if (!exePath || !fs.existsSync(exePath)) return null;
    const result = await this._capture(exePath, ['--version']);
    const match = result.output.match(/(?:Distrib\s+|Ver\s+)?(\d+\.\d+\.\d+)(?:-MariaDB)?/i);
    return match ? match[1] : null;
  }

  _fetchText(url) {
    return new Promise((resolve, reject) => {
      const request = https.get(url, { headers: { 'User-Agent': 'C-Script-LocalHost-Panel' } }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          return this._fetchText(new URL(response.headers.location, url).toString()).then(resolve, reject);
        }
        if (response.statusCode !== 200) {
          response.resume();
          return reject(new Error(`MariaDB version service returned HTTP ${response.statusCode}`));
        }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          if (body.length < 2 * 1024 * 1024) body += chunk;
        });
        response.on('end', () => resolve(body));
      });
      request.setTimeout(12000, () => request.destroy(new Error('MariaDB version check timed out')));
      request.on('error', reject);
    });
  }

  async _resolveDownloadUrl(version) {
    if (this._downloadUrlCache?.has(version)) return this._downloadUrlCache.get(version);
    const directoryUrl = `${MARIADB_ARCHIVE_URL}mariadb-${version}/winx64-packages/`;
    const html = await this._fetchText(directoryUrl);
    const expected = `mariadb-${version}-winx64.zip`;
    const hrefs = [...html.matchAll(/href=["']([^"']+\.zip)["']/gi)].map(match => match[1]);
    const href = hrefs.find(value => decodeURIComponent(value).toLowerCase().endsWith(expected.toLowerCase()));
    if (!href) throw new Error(`MariaDB ${version} does not provide an official Windows x64 ZIP package.`);
    const resolved = new URL(href, directoryUrl).toString();
    if (!this._downloadUrlCache) this._downloadUrlCache = new Map();
    this._downloadUrlCache.set(version, resolved);
    return resolved;
  }

  async _getDownloadCandidates(version) {
    const candidates = [];
    try { candidates.push(await this._resolveDownloadUrl(version)); } catch (_) {}
    candidates.push(MARIADB_DOWNLOAD_URL(version), MARIADB_DOWNLOAD_API_URL(version));
    return [...new Set(candidates)];
  }

  _probeDownloadUrl(url, redirects = 0) {
    if (redirects > 8) return Promise.resolve(false);
    try {
      if (new URL(url).protocol !== 'https:') return Promise.resolve(false);
    } catch (_) { return Promise.resolve(false); }
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const request = https.get(url, {
        headers: {
          'User-Agent': 'C-Script-LocalHost-Panel',
          Accept: 'application/zip,application/octet-stream;q=0.9,*/*;q=0.1'
        }
      }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          const redirectUrl = new URL(response.headers.location, url).toString();
          return this._probeDownloadUrl(redirectUrl, redirects + 1).then(finish);
        }
        if (response.statusCode !== 200 && response.statusCode !== 206) {
          response.resume();
          return finish(false);
        }
        let signature = Buffer.alloc(0);
        response.on('data', chunk => {
          if (signature.length < 4) signature = Buffer.concat([signature, chunk]).subarray(0, 4);
          if (signature.length === 4) {
            const isZip = signature[0] === 0x50 && signature[1] === 0x4b;
            response.destroy();
            finish(isZip);
          }
        });
        response.on('end', () => finish(signature.length >= 2 && signature[0] === 0x50 && signature[1] === 0x4b));
        response.on('error', () => finish(false));
      });
      request.setTimeout(12000, () => request.destroy(new Error('MariaDB package probe timed out.')));
      request.on('error', () => finish(false));
    });
  }

  async _findWorkingDownloadUrl(version) {
    if (this._downloadUrlCache?.has(`working:${version}`)) return this._downloadUrlCache.get(`working:${version}`);
    for (const url of await this._getDownloadCandidates(version)) {
      let working = false;
      try { working = await this._probeDownloadUrl(url); } catch (_) {}
      if (!working) continue;
      if (!this._downloadUrlCache) this._downloadUrlCache = new Map();
      this._downloadUrlCache.set(`working:${version}`, url);
      return url;
    }
    return null;
  }

  async _downloadMariaDb(version, destination) {
    const candidates = await this._getDownloadCandidates(version);
    const verified = await this._findWorkingDownloadUrl(version);
    const ordered = verified ? [verified, ...candidates.filter(url => url !== verified)] : candidates;
    const failures = [];
    for (const url of ordered) {
      try {
        await this._downloadFile(url, destination);
        return url;
      } catch (error) {
        failures.push(error.message);
        try { if (fs.existsSync(destination)) fs.unlinkSync(destination); } catch (_) {}
      }
    }
    throw new Error(`No working official Windows x64 ZIP package was found for MariaDB ${version}. Refresh versions and select one marked Windows x64. ${failures.join(' | ')}`);
  }

  async getAvailableVersions(force = false) {
    if (!force && this._versionCache && Date.now() - this._versionCache.time < VERSION_CACHE_MS) {
      return this._versionCache.value;
    }
    try {
      const html = await this._fetchText(MARIADB_ARCHIVE_URL);
      const found = [...html.matchAll(/href=["']mariadb-(\d+\.\d+\.\d+)\/["']/gi)].map(match => match[1]);
      const versionsByBranch = new Map();
      for (const version of [...new Set(found)]) {
        const [major, minor] = version.split('.').map(Number);
        if (major < 11 || (major === 11 && minor < 4)) continue;
        const branch = `${major}.${minor}`;
        if (!versionsByBranch.has(branch)) versionsByBranch.set(branch, []);
        versionsByBranch.get(branch).push(version);
      }
      const branches = [...versionsByBranch.entries()]
        .sort(([leftBranch], [rightBranch]) => this._compareVersions(`${rightBranch}.0`, `${leftBranch}.0`))
        .slice(0, 8);
      const versions = [];
      // Archive indexes sometimes publish a release directory before its Windows
      // package exists (for example 13.3.0). Only advertise versions whose final
      // download resolves to a real ZIP, falling back to an earlier patch in the
      // same branch when necessary.
      for (const [branch, branchVersions] of branches) {
        branchVersions.sort((a, b) => this._compareVersions(b, a));
        for (const version of branchVersions.slice(0, 3)) {
          const downloadUrl = await this._findWorkingDownloadUrl(version);
          if (!downloadUrl) continue;
          versions.push({ version, branch, label: `MariaDB ${version} · Windows x64`, downloadUrl });
          break;
        }
        if (versions.length >= 8) break;
      }
      versions.sort((a, b) => this._compareVersions(b.version, a.version));
      if (!versions.length) throw new Error('No verified stable MariaDB Windows x64 packages were found');
      const value = { success: true, versions, latestVersion: versions[0].version, source: 'official', error: null };
      this._versionCache = { time: Date.now(), value };
      return value;
    } catch (error) {
      const value = { success: true, versions: FALLBACK_VERSIONS, latestVersion: MARIADB_VERSION, source: 'fallback', error: error.message };
      this._versionCache = { time: Date.now(), value };
      return value;
    }
  }

  /**
   * Check if Port 3306 is open and listening
   */
  checkPort(port = 3306) {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(800);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.connect(port, '127.0.0.1');
    });
  }

  /**
   * Detect installed Windows MySQL/MariaDB service (e.g. MySQL80)
   */
  async getWindowsService() {
    return new Promise((resolve) => {
      exec(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Service | Where-Object { $_.Name -match \'mysql|mariadb\' -or $_.DisplayName -match \'mysql\' } | Select-Object -First 1 Name, DisplayName, PathName, State | ConvertTo-Json"',
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout || !stdout.trim()) {
            return resolve(null);
          }
          try {
            const data = JSON.parse(stdout);
            resolve({
              name: data.Name,
              displayName: data.DisplayName,
              state: data.State,
              pathName: data.PathName,
              isRunning: String(data.State || '').toLowerCase() === 'running'
            });
          } catch (e) {
            resolve(null);
          }
        }
      );
    });
  }

  /**
   * Check if standalone mysqld.exe process is running
   */
  async isProcessRunning() {
    return new Promise((resolve) => {
      exec('tasklist /FI "IMAGENAME eq mysqld.exe" /NH', (err, stdout) => {
        if (!err && stdout && stdout.toLowerCase().includes('mysqld.exe')) return resolve(true);
        exec('tasklist /FI "IMAGENAME eq mariadbd.exe" /NH', (err2, stdout2) => {
          resolve(!err2 && stdout2 && stdout2.toLowerCase().includes('mariadbd.exe'));
        });
      });
    });
  }

  async isManagedRuntimeActive() {
    if (!await this.checkPort(3306)) return false;
    if (process.platform !== 'win32') return Boolean(this.ownedProcess);
    const escapedRoot = this.baseDir.replace(/'/g, "''");
    const script = `Get-CimInstance Win32_Process | Where-Object { ($_.Name -ieq 'mysqld.exe' -or $_.Name -ieq 'mariadbd.exe') -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${escapedRoot}', [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1 -ExpandProperty ProcessId`;
    const result = await this._capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 7000 });
    return result.success && /^\d+$/.test(result.output.trim());
  }

  /**
   * Get full MySQL/MariaDB status and installation info
   */
  async getInfo() {
    const isPortOpen = await this.checkPort(3306);
    const winService = await this.getWindowsService();
    const standaloneInstalled = this.isStandaloneInstalled();
    const standaloneRunning = await this.isProcessRunning();
    const serviceExeMatch = String(winService?.pathName || '').match(/^\s*"([^"]+\.exe)"|^\s*([^\s]+\.exe)/i);
    const serviceExePath = serviceExeMatch?.[1] || serviceExeMatch?.[2] || null;
    const detectedExe = winService ? serviceExePath : (standaloneInstalled ? this.getEffectiveExe() : null);
    const [installedVersion, catalog] = await Promise.all([
      detectedExe ? this.getInstalledVersion(detectedExe) : Promise.resolve(null),
      this.getAvailableVersions()
    ]);
    const latestVersion = installedVersion && this._compareVersions(installedVersion, catalog.latestVersion) > 0
      ? installedVersion
      : catalog.latestVersion;

    let mode = 'none';
    let status = 'stopped';
    let versionLabel = 'MySQL / MariaDB';

    if (winService && winService.isRunning) {
      mode = 'system_service';
      status = 'running';
      versionLabel = `${winService.displayName}${installedVersion ? ` ${installedVersion}` : ''} (Port 3306)`;
    } else if (standaloneInstalled && (standaloneRunning || isPortOpen)) {
      mode = 'standalone';
      status = 'running';
      versionLabel = `MariaDB ${installedVersion || 'Unknown'} (Standalone / Port 3306)`;
    } else if (isPortOpen) {
      mode = 'active_port';
      status = 'running';
      versionLabel = 'MySQL Server (Port 3306 Active)';
    } else if (winService) {
      mode = 'system_service';
      status = 'stopped';
      versionLabel = `${winService.displayName}${installedVersion ? ` ${installedVersion}` : ''} (Stopped)`;
    } else if (standaloneInstalled) {
      mode = 'standalone';
      status = 'stopped';
      versionLabel = `MariaDB ${installedVersion || 'Unknown'} (Standalone - Stopped)`;
    }

    return {
      status,
      mode,
      port: 3306,
      portOpen: isPortOpen,
      versionLabel,
      winService,
      standaloneInstalled,
      standalonePath: this.getEffectiveExe(),
      baseDir: this.baseDir,
      dataDir: this.dataDir,
      confPath: this.confPath,
      installedVersion,
      latestVersion,
      availableVersions: catalog.versions,
      versionSource: catalog.source,
      versionCheckWarning: catalog.error,
      updateAvailable: Boolean(standaloneInstalled && mode !== 'system_service' && installedVersion && latestVersion && this._compareVersions(latestVersion, installedVersion) > 0),
      managedUpdateSupported: standaloneInstalled && mode !== 'system_service',
      downloadUrl: MARIADB_DOWNLOAD_URL(latestVersion || MARIADB_VERSION),
      targetVersion: `MariaDB ${latestVersion || MARIADB_VERSION} (MySQL Compatible)`
    };
  }

  /**
   * Setup standard my.ini configuration for standalone MySQL/MariaDB
   */
  setupDefaultConf() {
    const bDir = this.baseDir.replace(/\\/g, '/');
    const dDir = this.dataDir.replace(/\\/g, '/');

    const iniContent = `[mysqld]
port=3306
basedir="${bDir}"
datadir="${dDir}"
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
default-storage-engine=INNODB
bind-address=127.0.0.1
max_allowed_packet=64M
sql_mode=NO_ENGINE_SUBSTITUTION

[mysql]
default-character-set=utf8mb4

[client]
port=3306
default-character-set=utf8mb4
`;

    try {
      fs.writeFileSync(this.confPath, iniContent, 'utf8');
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Download and install standalone MariaDB/MySQL
   */
  async downloadAndInstall(requestedVersion = null) {
    const catalog = await this.getAvailableVersions();
    const version = requestedVersion || catalog.latestVersion || MARIADB_VERSION;
    if (!/^\d+\.\d+\.\d+$/.test(version)) return { success: false, error: 'Invalid MariaDB version.' };
    const tempZip = path.join(os.tmpdir(), `mariadb_${version}_${Date.now()}.zip`);
    const tempExtract = path.join(os.tmpdir(), `mariadb_ext_${Date.now()}`);

    this.emit('install-status', { stage: 'downloading', message: `Downloading MariaDB ${version} from the official archive...` });

    try {
      // 1. Download official ZIP
      await this._downloadMariaDb(version, tempZip);

      // 2. Extract ZIP
      this.emit('install-status', { stage: 'extracting', message: `Extracting MariaDB ${version}...` });
      this._ensureDir(tempExtract);
      await this._extractZip(tempZip, tempExtract);

      // Clean up zip
      try { if (fs.existsSync(tempZip)) fs.unlinkSync(tempZip); } catch (e) {}

      // Locate extracted folder
      let srcDir = tempExtract;
      const subEntries = fs.readdirSync(tempExtract, { withFileTypes: true });
      for (const sub of subEntries) {
        if (sub.isDirectory() && (sub.name.toLowerCase().startsWith('mariadb') || sub.name.toLowerCase().startsWith('mysql'))) {
          srcDir = path.join(tempExtract, sub.name);
          break;
        }
      }

      const stagedExe = [path.join(srcDir, 'bin', 'mariadbd.exe'), path.join(srcDir, 'bin', 'mysqld.exe')].find(file => fs.existsSync(file));
      const stagedVersion = await this.getInstalledVersion(stagedExe);
      if (stagedVersion !== version) throw new Error('The downloaded MariaDB package failed executable version verification.');

      // 3. Move files to baseDir
      this._ensureDir(this.baseDir);
      fs.cpSync(srcDir, this.baseDir, { recursive: true });

      // Clean up tempExtract
      try { fs.rmSync(tempExtract, { recursive: true, force: true }); } catch (e) {}

      // 4. Configure my.ini
      this._ensureDir(this.dataDir);
      this.setupDefaultConf();

      // 5. Initialize database if data directory is empty
      const dataFiles = fs.existsSync(this.dataDir) ? fs.readdirSync(this.dataDir) : [];
      if (dataFiles.length === 0) {
        this.emit('install-status', { stage: 'initializing', message: 'Initializing MySQL database storage...' });
        await this._initializeDataDir();
      }

      this.emit('install-status', { stage: 'completed', message: 'MariaDB / MySQL installed successfully!' });

      return {
        success: true,
        version: `MariaDB ${version}`,
        exePath: this.getEffectiveExe(),
        dataDir: this.dataDir
      };
    } catch (err) {
      try { if (fs.existsSync(tempZip)) fs.unlinkSync(tempZip); } catch (e) {}
      try { if (fs.existsSync(tempExtract)) fs.rmSync(tempExtract, { recursive: true, force: true }); } catch (e) {}
      return { success: false, error: err.message };
    }
  }

  async createLogicalBackup(credentials = {}) {
    if (!this.isStandaloneInstalled()) return { success: false, error: 'Only the app-managed standalone MariaDB installation can be updated.' };
    if (!await this.checkPort(3306)) return { success: false, error: 'Start MariaDB before updating so a verified backup can be created.' };
    const dumpExe = [path.join(this.binDir, 'mariadb-dump.exe'), path.join(this.binDir, 'mysqldump.exe')].find(file => fs.existsSync(file));
    if (!dumpExe) return { success: false, error: 'The MariaDB backup tool is missing. Repair the current installation before updating.' };
    this._ensureDir(this.backupDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(this.backupDir, `before-update-${stamp}.sql`);
    const args = [
      '--host=127.0.0.1', '--port=3306', `--user=${credentials.user || 'root'}`,
      '--all-databases', '--single-transaction', '--routines', '--events', '--triggers', '--hex-blob'
    ];
    const env = { ...process.env };
    if (credentials.password) env.MYSQL_PWD = String(credentials.password);
    this.emit('install-status', { stage: 'backup', message: 'Creating a complete database backup before the update...' });
    const result = await new Promise(resolve => {
      let settled = false;
      const finish = value => { if (!settled) { settled = true; resolve(value); } };
      const output = fs.createWriteStream(backupPath, { flags: 'wx' });
      const child = spawn(dumpExe, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stdout.pipe(output);
      child.stderr.on('data', chunk => { if (stderr.length < 16000) stderr += chunk; });
      child.once('error', error => finish({ success: false, error: error.message }));
      output.once('error', error => {
        try { child.kill(); } catch (_) {}
        finish({ success: false, error: error.message });
      });
      child.once('close', code => {
        if (code !== 0) return finish({ success: false, error: stderr.trim() || `Backup tool exited with code ${code}` });
        if (output.writableFinished) finish({ success: true });
        else output.once('finish', () => finish({ success: true }));
      });
    });
    let valid = false;
    try { valid = result.success && fs.statSync(backupPath).size > 64; } catch (_) {}
    if (!valid) {
      try { fs.unlinkSync(backupPath); } catch (_) {}
      return { success: false, error: result.error || 'The database backup was empty. The update was cancelled.' };
    }
    return { success: true, backupPath };
  }

  async _stopForUpdate(credentials = {}) {
    if (this.ownedProcess || this.ownedWindowsService) return this.stop();
    const adminExe = [path.join(this.binDir, 'mariadb-admin.exe'), path.join(this.binDir, 'mysqladmin.exe')].find(file => fs.existsSync(file));
    if (!adminExe) return { success: false, error: 'The MariaDB shutdown tool is missing; update cancelled without changing files.' };
    const env = { ...process.env };
    if (credentials.password) env.MYSQL_PWD = String(credentials.password);
    const shutdown = await this._capture(adminExe, [
      `--defaults-file=${this.confPath}`, '--host=127.0.0.1', '--port=3306',
      `--user=${credentials.user || 'root'}`, 'shutdown'
    ], { env, timeout: 15000 });
    if (!shutdown.success) return { success: false, error: shutdown.output || 'MariaDB rejected the safe shutdown request.' };
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!await this.checkPort(3306)) return { success: true };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return { success: false, error: 'MariaDB did not stop within the safe update timeout.' };
  }

  async updateStandalone(requestedVersion, credentials = {}) {
    if (!this.isStandaloneInstalled()) return { success: false, error: 'Install standalone MariaDB before using the updater.' };
    const winService = await this.getWindowsService();
    const serviceExeMatch = String(winService?.pathName || '').match(/^\s*"([^"]+\.exe)"|^\s*([^\s]+\.exe)/i);
    const serviceExe = serviceExeMatch?.[1] || serviceExeMatch?.[2] || '';
    const appRoot = `${path.resolve(this.baseDir).toLowerCase()}${path.sep}`;
    if (winService?.isRunning && (!serviceExe || !path.resolve(serviceExe).toLowerCase().startsWith(appRoot))) {
      return { success: false, error: 'Port 3306 is using an externally managed Windows service. Stop it and start the app-managed standalone MariaDB before updating.' };
    }
    if (!await this.isManagedRuntimeActive()) {
      return { success: false, error: 'The app-managed standalone MariaDB must be running on port 3306 before it can be backed up and updated.' };
    }
    const currentVersion = await this.getInstalledVersion();
    if (!/^\d+\.\d+\.\d+$/.test(String(requestedVersion || ''))) return { success: false, error: 'Select a valid MariaDB version.' };
    if (currentVersion && this._compareVersions(requestedVersion, currentVersion) <= 0) {
      return { success: false, error: `Select a version newer than MariaDB ${currentVersion}. Downgrades are not supported.` };
    }

    const backup = await this.createLogicalBackup(credentials);
    if (!backup.success) return { ...backup, stage: 'backup' };

    const tempZip = path.join(os.tmpdir(), `mariadb_update_${requestedVersion}_${Date.now()}.zip`);
    const tempExtract = path.join(os.tmpdir(), `mariadb_update_ext_${Date.now()}`);
    const rollbackDir = path.join(os.tmpdir(), `mariadb_runtime_rollback_${Date.now()}`);
    let stopped = false;
    let runtimeSwapped = false;
    try {
      this.emit('install-status', { stage: 'downloading', message: `Downloading MariaDB ${requestedVersion} update...` });
      await this._downloadMariaDb(requestedVersion, tempZip);
      this._ensureDir(tempExtract);
      await this._extractZip(tempZip, tempExtract);
      const childDir = fs.readdirSync(tempExtract, { withFileTypes: true }).find(entry => entry.isDirectory() && /^mariadb-/i.test(entry.name));
      const sourceDir = childDir ? path.join(tempExtract, childDir.name) : tempExtract;
      const stagedExe = [path.join(sourceDir, 'bin', 'mariadbd.exe'), path.join(sourceDir, 'bin', 'mysqld.exe')].find(file => fs.existsSync(file));
      const stagedVersion = await this.getInstalledVersion(stagedExe);
      if (stagedVersion !== requestedVersion) throw new Error('The downloaded MariaDB runtime failed version verification.');

      this.emit('install-status', { stage: 'stopping', message: 'Stopping MariaDB before replacing runtime files...' });
      const stopResult = await this._stopForUpdate(credentials);
      if (!stopResult.success || await this.checkPort(3306)) throw new Error(stopResult.error || 'MariaDB could not be stopped safely.');
      stopped = true;

      fs.mkdirSync(rollbackDir, { recursive: true });
      const preserved = new Set(['data', 'my.ini', 'backups']);
      for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
        if (preserved.has(entry.name.toLowerCase())) continue;
        fs.renameSync(path.join(this.baseDir, entry.name), path.join(rollbackDir, entry.name));
      }
      for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === 'data') continue;
        fs.cpSync(path.join(sourceDir, entry.name), path.join(this.baseDir, entry.name), { recursive: true });
      }
      runtimeSwapped = true;

      this.emit('install-status', { stage: 'starting', message: `Starting MariaDB ${requestedVersion}...` });
      const startResult = await this.start();
      if (!startResult.success) throw new Error(startResult.error || 'The updated MariaDB runtime did not start.');
      stopped = false;

      const upgradeExe = [path.join(this.binDir, 'mariadb-upgrade.exe'), path.join(this.binDir, 'mysql_upgrade.exe')].find(file => fs.existsSync(file));
      if (upgradeExe) {
        this.emit('install-status', { stage: 'upgrading', message: 'Upgrading MariaDB system tables...' });
        const env = { ...process.env };
        if (credentials.password) env.MYSQL_PWD = String(credentials.password);
        const upgrade = await this._capture(upgradeExe, ['--host=127.0.0.1', '--port=3306', `--user=${credentials.user || 'root'}`, '--force'], { env, timeout: 120000 });
        if (!upgrade.success) throw new Error(`System table upgrade failed: ${upgrade.output}`);
      }
      const verifiedVersion = await this.getInstalledVersion();
      if (verifiedVersion !== requestedVersion || !await this.checkPort(3306)) {
        throw new Error('MariaDB update validation failed after restart.');
      }

      this._versionCache = null;
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch (_) {}
      this.emit('install-status', { stage: 'completed', message: `MariaDB ${requestedVersion} update completed.` });
      return { success: true, previousVersion: currentVersion, version: requestedVersion, backupPath: backup.backupPath };
    } catch (error) {
      if (runtimeSwapped && fs.existsSync(rollbackDir)) {
        try {
          if (!stopped) await this.stop();
          for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
            if (['data', 'my.ini', 'backups'].includes(entry.name.toLowerCase())) continue;
            fs.rmSync(path.join(this.baseDir, entry.name), { recursive: true, force: true });
          }
          for (const entry of fs.readdirSync(rollbackDir, { withFileTypes: true })) {
            fs.renameSync(path.join(rollbackDir, entry.name), path.join(this.baseDir, entry.name));
          }
          await this.start();
        } catch (_) {}
      }
      return { success: false, error: error.message, backupPath: backup.backupPath };
    } finally {
      try { fs.unlinkSync(tempZip); } catch (_) {}
      try { fs.rmSync(tempExtract, { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  /**
   * Run initialization tool to create initial system databases and root user
   */
  async _initializeDataDir() {
    const installDb = path.join(this.binDir, 'mariadb-install-db.exe');
    const legacyInstallDb = path.join(this.binDir, 'mysql_install_db.exe');
    const exe = this.getEffectiveExe();

    const targetInstaller = fs.existsSync(installDb) ? installDb : (fs.existsSync(legacyInstallDb) ? legacyInstallDb : null);

    if (targetInstaller) {
      return new Promise((resolve) => {
        execFile(targetInstaller, [`--datadir=${this.dataDir}`, '--allow-remote-root-access'], { windowsHide: true }, () => resolve());
      });
    }

    if (exe) {
      return new Promise((resolve) => {
        execFile(exe, ['--initialize-insecure', `--datadir=${this.dataDir}`], { windowsHide: true }, () => resolve());
      });
    }
  }

  /**
   * Start MySQL service or standalone process
   */
  async start() {
    const winService = await this.getWindowsService();
    if (winService && winService.name) {
      const netStarted = await new Promise((resolve) => {
        exec(`net start "${winService.name}"`, { windowsHide: true }, (err) => resolve(!err));
      });
      if (netStarted || await this.checkPort(3306)) {
        if (netStarted) this.ownedWindowsService = winService.name;
        return { success: true, mode: 'system_service' };
      }

      // Try elevated UAC start
      try {
        const pCmd = `Start-Process -FilePath "net.exe" -ArgumentList "start","${winService.name}" -Verb RunAs -WindowStyle Hidden -Wait`;
        await new Promise((resolve) => {
          exec(`powershell -NoProfile -Command "${pCmd}"`, { windowsHide: true, timeout: 6000 }, () => resolve());
        });
        if (await this.checkPort(3306)) {
          this.ownedWindowsService = winService.name;
          return { success: true, mode: 'system_service' };
        }
      } catch (e) {}
    }

    const exe = this.getEffectiveExe();
    if (!exe) {
      return { success: false, error: 'No MySQL service or standalone binary found.' };
    }

    return new Promise((resolve) => {
      const proc = spawn(exe, [`--defaults-file=${this.confPath}`, '--console'], {
        cwd: this.baseDir,
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      });
      this.ownedProcess = proc;
      proc.once('exit', () => { if (this.ownedProcess === proc) this.ownedProcess = null; });
      proc.unref();

      setTimeout(async () => {
        const isUp = await this.checkPort(3306);
        resolve({ success: isUp, mode: 'standalone' });
      }, 1500);
    });
  }

  /**
   * Stop MySQL service or standalone process
   */
  async stop() {
    if (this.ownedWindowsService) {
      const name = this.ownedWindowsService;
      const result = await new Promise((resolve) => {
        exec(`net stop "${name}"`, { windowsHide: true, timeout: 10000 }, (err) => resolve({ success: !err, error: err?.message }));
      });
      if (result.success) this.ownedWindowsService = null;
      return result;
    }
    if (this.ownedProcess?.pid && this.ownedProcess.exitCode === null) {
      const proc = this.ownedProcess;
      const exeDir = path.dirname(this.getEffectiveExe() || this.exePath);
      const mysqlAdmin = path.join(exeDir, 'mysqladmin.exe');
      if (fs.existsSync(mysqlAdmin)) {
        await new Promise(resolve => execFile(mysqlAdmin, [`--defaults-file=${this.confPath}`, 'shutdown'], { windowsHide: true, timeout: 5000 }, () => resolve()));
        const stoppedGracefully = await new Promise(resolve => {
          if (proc.exitCode !== null) return resolve(true);
          const timer = setTimeout(() => resolve(false), 2500);
          proc.once('exit', () => { clearTimeout(timer); resolve(true); });
        });
        if (stoppedGracefully) { this.ownedProcess = null; return { success: true }; }
      }
      const result = await new Promise(resolve => {
        const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', error => resolve({ success: false, error: error.message }));
        killer.once('close', code => resolve({ success: code === 0 || proc.exitCode !== null }));
      });
      if (result.success) this.ownedProcess = null;
      return result;
    }
    const winService = await this.getWindowsService();
    if (winService && winService.name && winService.isRunning) {
      return new Promise((resolve) => {
        exec(`powershell -NoProfile -Command "Stop-Service -Name '${winService.name}' -Force"`, { windowsHide: true }, (err) => {
          resolve({ success: !err });
        });
      });
    }

    return new Promise((resolve) => {
      exec('taskkill /F /IM mysqld.exe /IM mariadbd.exe', () => {
        resolve({ success: true });
      });
    });
  }

  /**
   * Restart MySQL
   */
  async restart() {
    await this.stop();
    await new Promise(r => setTimeout(r, 1000));
    return this.start();
  }

  /**
   * Download file via HTTPS with progress events
   */
  _downloadFile(url, destPath) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'User-Agent': 'C-Script-LocalHost-Panel', Accept: 'application/zip,application/octet-stream;q=0.9,*/*;q=0.1' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const redirectUrl = new URL(res.headers.location, url).toString();
          return this._downloadFile(redirectUrl, destPath).then(resolve).catch(reject);
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Failed to download database from ${new URL(url).hostname} (HTTP ${res.statusCode})`));
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        let receivedBytes = 0;
        const fileStream = fs.createWriteStream(destPath);

        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (totalBytes > 0) {
            const percent = Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
            this.emit('download-progress', { percent, receivedBytes, totalBytes });
          }
        });

        res.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close(() => resolve(destPath));
        });

        fileStream.on('error', (err) => {
          try { fs.unlinkSync(destPath); } catch (e) {}
          reject(err);
        });
      });

      req.setTimeout(30000, () => req.destroy(new Error('MariaDB download connection timed out.')));
      req.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch (e) {}
        reject(err);
      });
    });
  }

  /**
   * Extract zip archive natively using tar.exe
   */
  async _extractZip(zipPath, targetDir) {
    return new Promise((resolve, reject) => {
      const tarProc = spawn('tar.exe', ['-xf', zipPath, '-C', targetDir], { windowsHide: true });
      tarProc.on('exit', (code) => {
        if (code === 0) resolve();
        else {
          const psCmd = `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`;
          const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], { windowsHide: true });
          ps.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`Extraction failed with code ${c}`))));
          ps.on('error', reject);
        }
      });
      tarProc.on('error', () => {
        const psCmd = `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`;
        const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], { windowsHide: true });
        ps.on('exit', (c) => (c === 0 ? resolve() : reject(new Error('PowerShell extract error'))));
        ps.on('error', reject);
      });
    });
  }
}

module.exports = MysqlInstaller;
