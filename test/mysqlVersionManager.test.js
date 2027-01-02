'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const MysqlInstaller = require('../src/mysqlInstaller');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-mariadb-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bareInstaller(root) {
  const installer = Object.create(MysqlInstaller.prototype);
  installer.baseDir = root;
  installer.binDir = path.join(root, 'bin');
  installer.exePath = path.join(installer.binDir, 'mysqld.exe');
  installer.mariadbExe = path.join(installer.binDir, 'mariadbd.exe');
  installer.dataDir = path.join(root, 'data');
  installer.confPath = path.join(root, 'my.ini');
  installer.backupDir = path.join(root, 'backups');
  installer.ownedProcess = null;
  installer.ownedWindowsService = null;
  installer._versionCache = null;
  installer.emit = () => {};
  installer._ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
  return installer;
}

test('discovers the latest stable patch from each official MariaDB branch', async t => {
  const installer = bareInstaller(tempDir(t));
  installer._fetchText = async () => `
    <a href="mariadb-11.4.3/">11.4.3</a>
    <a href="mariadb-11.4.7/">11.4.7</a>
    <a href="mariadb-11.8.2/">11.8.2</a>
    <a href="mariadb-12.1.1/">12.1.1</a>
    <a href="mariadb-12.2.0-rc/">release candidate</a>`;
  installer._findWorkingDownloadUrl = async version => `https://archive.mariadb.org/mariadb-${version}/winx64-packages/mariadb-${version}-winx64.zip`;

  const catalog = await installer.getAvailableVersions(true);
  assert.equal(catalog.source, 'official');
  assert.equal(catalog.latestVersion, '12.1.1');
  assert.deepEqual(catalog.versions.map(item => item.version), ['12.1.1', '11.8.2', '11.4.7']);
});

test('filters releases without a real Windows package and uses an earlier working patch', async t => {
  const installer = bareInstaller(tempDir(t));
  installer._fetchText = async () => `
    <a href="mariadb-13.3.0/">13.3.0</a>
    <a href="mariadb-13.2.1/">13.2.1</a>
    <a href="mariadb-13.2.0/">13.2.0</a>
    <a href="mariadb-11.8.5/">11.8.5</a>`;
  installer._findWorkingDownloadUrl = async version => ['13.2.0', '11.8.5'].includes(version) ? `https://mirror.example/${version}.zip` : null;

  const catalog = await installer.getAvailableVersions(true);
  assert.deepEqual(catalog.versions.map(item => item.version), ['13.2.0', '11.8.5']);
  assert.doesNotMatch(catalog.versions.map(item => item.version).join(','), /13\.3\.0/);
  assert.match(catalog.versions[0].label, /Windows x64/);
});

test('falls back to the official MariaDB download API when an archive package returns 404', async t => {
  const installer = bareInstaller(tempDir(t));
  installer._resolveDownloadUrl = async version => `https://archive.mariadb.org/mariadb-${version}/winx64-packages/mariadb-${version}-winx64.zip`;
  installer._findWorkingDownloadUrl = async () => null;
  const attempted = [];
  installer._downloadFile = async (url, destination) => {
    attempted.push(url);
    if (url.includes('archive.mariadb.org')) throw new Error('Failed to download database (HTTP 404)');
    fs.writeFileSync(destination, 'official package');
  };
  const destination = path.join(installer.baseDir, 'mariadb.zip');

  const usedUrl = await installer._downloadMariaDb('11.4.3', destination);
  assert.match(usedUrl, /downloads\.mariadb\.org\/rest-api/);
  assert.equal(attempted.length, 2);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'official package');
});

test('package probe rejects 404 releases and accepts only a real ZIP signature', async t => {
  const installer = bareInstaller(tempDir(t));
  const originalGet = https.get;
  t.after(() => { https.get = originalGet; });
  https.get = (url, _options, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.destroy = error => request.emit('error', error);
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = String(url).includes('missing') ? 404 : 206;
      response.headers = {};
      response.resume = () => {};
      response.destroy = () => {};
      callback(response);
      if (response.statusCode === 206) response.emit('data', Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      response.emit('end');
    });
    return request;
  };

  assert.equal(await installer._probeDownloadUrl('https://mirror.example/missing.zip'), false);
  assert.equal(await installer._probeDownloadUrl('https://mirror.example/mariadb.zip'), true);
});

test('discovers the exact Windows x64 ZIP name from the official archive listing', async t => {
  const installer = bareInstaller(tempDir(t));
  installer._downloadUrlCache = new Map();
  installer._fetchText = async () => '<a href="mariadb-11.4.7-winx64.zip">Windows x64 ZIP</a>';
  assert.equal(
    await installer._resolveDownloadUrl('11.4.7'),
    'https://archive.mariadb.org/mariadb-11.4.7/winx64-packages/mariadb-11.4.7-winx64.zip'
  );
});

test('cancels an update before download when the mandatory backup fails', async t => {
  const root = tempDir(t);
  const installer = bareInstaller(root);
  fs.mkdirSync(installer.binDir, { recursive: true });
  fs.writeFileSync(installer.exePath, 'old runtime');
  installer.getWindowsService = async () => null;
  installer.isManagedRuntimeActive = async () => true;
  installer.getInstalledVersion = async () => '11.4.3';
  installer.createLogicalBackup = async () => ({ success: false, error: 'Backup authentication failed' });
  let downloaded = false;
  installer._downloadFile = async () => { downloaded = true; };

  const result = await installer.updateStandalone('11.8.2', { user: 'root', password: 'secret' });
  assert.equal(result.success, false);
  assert.equal(result.stage, 'backup');
  assert.match(result.error, /backup authentication failed/i);
  assert.equal(downloaded, false);
});

test('blocks updates when port 3306 belongs to an external Windows service', async t => {
  const root = tempDir(t);
  const installer = bareInstaller(root);
  fs.mkdirSync(installer.binDir, { recursive: true });
  fs.writeFileSync(installer.exePath, 'managed runtime');
  installer.getWindowsService = async () => ({ isRunning: true, pathName: '"C:\\External\\MariaDB\\bin\\mariadbd.exe" --service' });
  let backupAttempted = false;
  installer.createLogicalBackup = async () => { backupAttempted = true; return { success: true }; };

  const result = await installer.updateStandalone('11.8.2');
  assert.equal(result.success, false);
  assert.match(result.error, /externally managed Windows service/i);
  assert.equal(backupAttempted, false);
});

test('restores the previous runtime and preserves data when the updated server cannot start', async t => {
  const root = tempDir(t);
  const installer = bareInstaller(root);
  fs.mkdirSync(installer.binDir, { recursive: true });
  fs.mkdirSync(installer.dataDir, { recursive: true });
  fs.writeFileSync(installer.exePath, 'old runtime');
  fs.writeFileSync(path.join(installer.dataDir, 'database.ibd'), 'important data');
  fs.writeFileSync(installer.confPath, '[mysqld]');
  installer.getWindowsService = async () => null;
  installer.isManagedRuntimeActive = async () => true;
  installer.getInstalledVersion = async file => String(file).includes('mariadb_update_ext') ? '11.8.2' : '11.4.3';
  installer.createLogicalBackup = async () => ({ success: true, backupPath: path.join(root, 'backups', 'verified.sql') });
  installer._downloadFile = async (_url, destination) => fs.writeFileSync(destination, 'zip');
  installer._extractZip = async (_zip, destination) => {
    const extracted = path.join(destination, 'mariadb-11.8.2');
    fs.mkdirSync(path.join(extracted, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(extracted, 'bin', 'mariadbd.exe'), 'new runtime');
  };
  installer.stop = async () => ({ success: true });
  installer._stopForUpdate = async () => ({ success: true });
  installer.checkPort = async () => false;
  installer.start = async () => fs.readFileSync(installer.getEffectiveExe(), 'utf8') === 'old runtime'
    ? ({ success: true })
    : ({ success: false, error: 'new runtime failed' });

  const result = await installer.updateStandalone('11.8.2');
  assert.equal(result.success, false);
  assert.match(result.error, /new runtime failed/i);
  assert.equal(fs.readFileSync(installer.exePath, 'utf8'), 'old runtime');
  assert.equal(fs.readFileSync(path.join(installer.dataDir, 'database.ibd'), 'utf8'), 'important data');
  assert.equal(fs.readFileSync(installer.confPath, 'utf8'), '[mysqld]');
});

test('completes a verified update while preserving database files and configuration', async t => {
  const root = tempDir(t);
  const installer = bareInstaller(root);
  fs.mkdirSync(installer.binDir, { recursive: true });
  fs.mkdirSync(installer.dataDir, { recursive: true });
  fs.writeFileSync(installer.exePath, 'old runtime');
  fs.writeFileSync(path.join(installer.dataDir, 'database.ibd'), 'important data');
  fs.writeFileSync(installer.confPath, '[mysqld]');
  let running = true;
  installer.getWindowsService = async () => null;
  installer.isManagedRuntimeActive = async () => true;
  installer.getInstalledVersion = async file => {
    const target = file || installer.getEffectiveExe();
    return fs.readFileSync(target, 'utf8') === 'new runtime' ? '11.8.2' : '11.4.3';
  };
  installer.createLogicalBackup = async () => ({ success: true, backupPath: path.join(root, 'backups', 'verified.sql') });
  installer._downloadFile = async (_url, destination) => fs.writeFileSync(destination, 'zip');
  installer._extractZip = async (_zip, destination) => {
    const extracted = path.join(destination, 'mariadb-11.8.2');
    fs.mkdirSync(path.join(extracted, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(extracted, 'bin', 'mariadbd.exe'), 'new runtime');
  };
  installer._stopForUpdate = async () => { running = false; return { success: true }; };
  installer.checkPort = async () => running;
  installer.start = async () => { running = true; return { success: true }; };

  const result = await installer.updateStandalone('11.8.2');
  assert.equal(result.success, true);
  assert.equal(result.previousVersion, '11.4.3');
  assert.equal(result.version, '11.8.2');
  assert.equal(fs.readFileSync(installer.getEffectiveExe(), 'utf8'), 'new runtime');
  assert.equal(fs.readFileSync(path.join(installer.dataDir, 'database.ibd'), 'utf8'), 'important data');
  assert.equal(fs.readFileSync(installer.confPath, 'utf8'), '[mysqld]');
});

test('database credentials are passed to backup and upgrade tools through the environment', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'mysqlInstaller.js'), 'utf8');
  assert.match(source, /env\.MYSQL_PWD = String\(credentials\.password\)/);
  assert.doesNotMatch(source, /--password=\$\{credentials\.password\}/);
});

test('renderer shows MariaDB versions on Dashboard and Settings with update controls', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.match(renderer, /mysql-version-manager/);
  assert.match(renderer, /Installed: MariaDB/);
  assert.match(renderer, /databaseInfo\?\.installedVersion/);
  assert.match(renderer, /complete logical backup is mandatory/i);
  assert.match(renderer, /api\.mysqlInstaller\.update/);
  assert.match(preload, /mysql-installer:update/);
});
