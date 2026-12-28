'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const SiteCliManager = require('../src/siteCliManager');

function temporary() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-site-cli-')); }

test('creates a guarded CLI-only script without overwriting files and discovers seed scripts', () => {
  const root = temporary();
  const manager = new SiteCliManager();
  const site = { id: 'site-1', root };
  const created = manager.create(site, 'scripts/seed.php');
  assert.deepEqual(created, { success: true, script: 'scripts/seed.php' });
  const source = fs.readFileSync(path.join(root, 'scripts', 'seed.php'), 'utf8');
  assert.match(source, /PHP_SAPI !== 'cli'/);
  assert.match(source, /This script can only be executed from the command line/);
  assert.equal(manager.create(site, 'scripts/seed.php').success, false);
  assert.deepEqual(manager.list(site).scripts, ['scripts/seed.php']);
});

test('rejects traversal, absolute paths, non-PHP scripts, and symlinked create folders', () => {
  const root = temporary();
  const outside = temporary();
  const manager = new SiteCliManager();
  const site = { id: 'site-1', root };
  for (const unsafe of ['../seed.php', '/tmp/seed.php', 'C:/seed.php', 'scripts/seed.txt']) {
    assert.equal(manager.create(site, unsafe).success, false, unsafe);
  }
  try {
    fs.symlinkSync(outside, path.join(root, 'linked'), 'dir');
    assert.equal(manager.create(site, 'linked/seed.php').success, false);
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
  }
});

test('runs scripts through the selected PHP binary with argument arrays and streams completion', async () => {
  const root = temporary();
  fs.mkdirSync(path.join(root, 'database'));
  fs.writeFileSync(path.join(root, 'database', 'seed.php'), '<?php echo "seeded";');
  let invocation;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  const manager = new SiteCliManager({ spawn: (binary, args, options) => { invocation = { binary, args, options }; return child; } });
  const events = [];
  manager.on('output', event => events.push(event));
  const result = await manager.run({ id: 'site-1', root }, 'database/seed.php', { getBinaryForSite: () => 'C:\\PHP Runtime\\php.exe' });
  assert.equal(result.success, true);
  assert.equal(result.running, true);
  assert.equal(invocation.binary, 'C:\\PHP Runtime\\php.exe');
  assert.deepEqual(invocation.args, [path.join(root, 'database', 'seed.php')]);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.cwd, root);
  child.stdout.write('seeded\n');
  child.exitCode = 0;
  child.emit('close', 0, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(events.some(event => event.output === 'seeded\n'));
  assert.ok(events.some(event => event.done && event.code === 0));
  assert.equal(manager.jobs.size, 0);
});

test('renderer keeps dashboard services scrollable and configured sites independent from service failures', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(renderer, /\.dash-services-list\{[^}]*max-height:[^}]*overflow-y:auto/);
  assert.match(renderer, /Promise\.allSettled\(\[\s*api\.services\.list\(\),\s*getDashboardDatabaseInfo\(true\),\s*renderDashboardSites\(\)/);
  assert.match(renderer, /openSiteCliTools/);
  assert.match(renderer, /CLI Scripts/);
  assert.match(preload, /siteCli:\s*\{/);
  assert.match(preload, /site-cli:output/);
  for (const channel of ['site-cli:list', 'site-cli:create', 'site-cli:run', 'site-cli:stop']) assert.match(main, new RegExp(channel));
});
