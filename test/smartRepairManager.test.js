'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SmartRepairManager = require('../src/smartRepairManager');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-smart-repair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const successfulExec = (_file, _args, _options, callback) => callback(null, 'PHP 8.4.1', '');

test('backs up PHP configuration and safely disables duplicate extensions', async t => {
  const root = tempDir(t);
  const runtime = path.join(root, 'php84');
  fs.mkdirSync(runtime, { recursive: true });
  const binary = path.join(runtime, 'php.exe');
  fs.writeFileSync(binary, 'binary');
  fs.mkdirSync(path.join(runtime, 'ext'));
  fs.writeFileSync(path.join(runtime, 'ext', 'php_curl.dll'), 'extension');
  const ini = path.join(runtime, 'php.ini');
  fs.writeFileSync(ini, 'extension=php_curl.dll\nextension=php_curl.dll\nextension=imagick\n');
  const manager = new SmartRepairManager({
    phpManager: { getEffectiveBinary: () => binary },
    backupRoot: path.join(root, 'backups'),
    execFile: successfulExec
  });

  const report = await manager.run('php');
  assert.equal(report.success, true);
  assert.equal(report.fixes.some(item => /duplicate curl extension/i.test(item.message)), true);
  assert.equal(report.fixes.some(item => /missing imagick extension/i.test(item.message)), true);
  assert.match(fs.readFileSync(ini, 'utf8'), /Disabled duplicate PHP extension/);
  assert.match(fs.readFileSync(ini, 'utf8'), /Disabled missing PHP extension/);
  assert.equal(fs.existsSync(report.backupDir), true);
  assert.equal(fs.readdirSync(report.backupDir).length >= 1, true);
});

test('repairs safe NGINX settings but requires approval for a port conflict', async t => {
  const root = tempDir(t);
  const confPath = path.join(root, 'conf', 'nginx.conf');
  const vhostsDir = path.join(root, 'conf', 'vhosts');
  fs.mkdirSync(vhostsDir, { recursive: true });
  fs.writeFileSync(confPath, 'events {}\nhttp { server_names_hash_bucket_size 32; }\n');
  const nginx = {
    confPath,
    vhostsDir,
    isInstalled: () => true,
    isRunning: async () => false,
    repairMissingSslReferences: () => 0,
    _removeStalePid: () => {},
    _testConfiguration: async () => ({ success: false, error: 'bind() to 127.0.0.1:80 failed (10048: address already in use)' })
  };
  const manager = new SmartRepairManager({ nginxInstaller: nginx, backupRoot: path.join(root, 'backups') });

  const report = await manager.run('nginx');
  assert.equal(report.fixes.some(item => /server-name hash/i.test(item.message)), true);
  assert.equal(report.approvalRequired.some(item => item.action === 'RESOLVE_PORT_CONFLICT'), true);
  assert.match(fs.readFileSync(confPath, 'utf8'), /server_names_hash_bucket_size 128/);
});

test('returns a healthy summary instead of inventing an informational issue', async t => {
  const root = tempDir(t);
  const confPath = path.join(root, 'nginx.conf');
  fs.writeFileSync(confPath, 'events {}\nhttp { server_names_hash_bucket_size 128; }\n');
  const nginx = {
    confPath,
    vhostsDir: path.join(root, 'missing-vhosts'),
    isInstalled: () => true,
    isRunning: async () => false,
    repairMissingSslReferences: () => 0,
    repairDefaultFaviconHandling: () => false,
    _removeStalePid: () => {},
    _testConfiguration: async () => ({ success: true })
  };
  const manager = new SmartRepairManager({ nginxInstaller: nginx, backupRoot: path.join(root, 'backups') });
  const report = await manager.run('nginx');
  assert.equal(report.healthy, true);
  assert.deepEqual(report.issues, []);
  assert.match(report.summary, /healthy; no repair was needed/i);
});

test('renderer exposes Smart Repair in Settings and after service/site start failures', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(renderer, /Smart Error Repair — PHP &amp; NGINX/);
  assert.match(renderer, /api\.services\.smartRepair\(target\)/);
  assert.match(renderer, /offerSmartRepairAfterFailure\('php'/);
  assert.match(renderer, /offerSmartRepairAfterFailure\(repairTarget/);
});
