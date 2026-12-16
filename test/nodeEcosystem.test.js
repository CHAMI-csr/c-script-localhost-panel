'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');
const RuntimeManager = require('../src/modules/node-ecosystem/RuntimeManager');
const ProjectScanner = require('../src/modules/node-ecosystem/ProjectScanner');
const ProcessRunner = require('../src/modules/node-ecosystem/ProcessRunner');
const NetworkAndProxyManager = require('../src/modules/node-ecosystem/NetworkAndProxyManager');
const DevUtilities = require('../src/modules/node-ecosystem/DevUtilities');
const NodeEcosystemController = require('../src/modules/node-ecosystem/NodeEcosystemController');

function temporary(name) { return fs.mkdtempSync(path.join(os.tmpdir(), `cscript-${name}-`)); }
function projectAt(root, name = 'space project') {
  const project = path.join(root, name);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'sample-app', scripts: { dev: 'node app.js --port 4567' }, dependencies: { vite: '^7.0.0', react: '^19.0.0' } }));
  return project;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}

test('runtime manager scopes PATH without mutating the process and handles spaces', () => {
  const root = temporary('runtime space');
  const runtime = new RuntimeManager({ appRoot: root });
  const nodeDir = path.join(root, 'bin', 'node', 'v22.1.0');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node.exe'), 'stub');
  const base = { PATH: `${path.join(root, 'other path')}${path.delimiter}${nodeDir}` };
  const env = runtime.getScopedEnv('22.1.0', base);
  assert.equal(env.NODE_HOME, nodeDir);
  assert.equal(env.PATH.split(path.delimiter).filter(item => path.resolve(item).toLowerCase() === path.resolve(nodeDir).toLowerCase()).length, 1);
  assert.equal(base.PATH, `${path.join(root, 'other path')}${path.delimiter}${nodeDir}`);
});

test('runtime catalog filtering and ZIP installation lifecycle use the official Windows x64 layout', async () => {
  const root = temporary('runtime-install');
  const runtime = new RuntimeManager({ appRoot: root });
  runtime._request = async url => {
    assert.equal(url, 'https://nodejs.org/dist/index.json');
    return [
      { version: 'v22.1.0', lts: 'Jod', date: '2026-01-01', security: false, files: ['win-x64-zip'], npm: '10.0.0' },
      { version: 'v23.0.0', lts: false, date: '2026-02-01', security: false, files: ['win-x64-zip'] },
      { version: 'v20.0.0', lts: 'Iron', date: '2025-01-01', security: false, files: ['linux-x64'] }
    ];
  };
  const catalog = await runtime.fetchAvailableVersions();
  assert.deepEqual(catalog.map(item => [item.version, item.current]), [['v22.1.0', false], ['v23.0.0', true]]);
  runtime._download = async (url, destination, progress) => {
    assert.match(url, /nodejs\.org\/dist\/v22\.1\.0\/node-v22\.1\.0-win-x64\.zip$/);
    const zip = new AdmZip();
    zip.addFile('node-v22.1.0-win-x64/node.exe', Buffer.from('mock executable'));
    zip.addFile('node-v22.1.0-win-x64/npm.cmd', Buffer.from('@echo off'));
    zip.writeZip(destination);
    progress({ receivedBytes: 10, totalBytes: 10, percent: 100 });
  };
  runtime._exec = async () => ({ success: true, stdout: 'v22.1.0\n', stderr: '' });
  const installed = await runtime.installVersion('22.1.0');
  assert.equal(installed.success, true);
  assert.equal(runtime.listInstalledVersions()[0].version, 'v22.1.0');
  assert.equal(runtime.deleteVersion('v22.1.0').success, true);
  assert.equal(runtime.listInstalledVersions().length, 0);
});

test('project scanner detects framework, scripts, package manager, port, and node_modules', () => {
  const root = temporary('scan');
  const project = projectAt(root);
  fs.mkdirSync(path.join(project, 'node_modules'));
  fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9');
  const result = new ProjectScanner().scanProject(project);
  assert.equal(result.framework, 'React/Vite');
  assert.equal(result.defaultPort, 4567);
  assert.equal(result.packageManager, 'pnpm');
  assert.equal(result.hasNodeModules, true);
  assert.deepEqual(result.scripts.map(item => item.name), ['dev']);
  assert.ok(result.dependencies.some(item => item.name === 'vite' && item.type === 'production'));
  const tailwind = result.components.find(item => item.id === 'tailwind');
  assert.deepEqual(tailwind.packages, ['tailwindcss', '@tailwindcss/vite']);
  assert.equal(tailwind.installed, false);
});

test('Express scaffolding and npm package operations stay in the selected runtime runner', async () => {
  const root = temporary('scaffold');
  const calls = [];
  const scanner = new ProjectScanner({ runtimeManager: {} });
  scanner._runNodeTool = async (version, cwd, args) => { calls.push({ version, cwd, args }); return { success: true }; };
  const scaffold = await scanner.scaffoldNewProject('express', 'api-app', root, 'v22.1.0');
  assert.equal(scaffold.success, true);
  assert.equal(scaffold.project.framework, 'Express');
  assert.deepEqual(calls[0].args, ['install']);
  assert.equal(calls[0].version, 'v22.1.0');
  const component = await scanner.installProjectComponent(scaffold.projectPath, 'typescript', 'v22.1.0');
  assert.equal(component.success, true);
  assert.deepEqual(calls[1].args, ['install', 'typescript', '@types/node', '--save-dev']);
  const managed = await scanner.manageNpmPackages(scaffold.projectPath, 'install', '@scope/pkg', true, 'v22.1.0');
  assert.equal(managed.success, true);
  assert.deepEqual(calls[2].args, ['install', '@scope/pkg', '--save-dev']);
  assert.equal(calls[2].cwd, scaffold.projectPath);
});

test('preview start automatically builds, pins Vite host and port, and waits until ready', async () => {
  const root = temporary('preview');
  const projectPath = path.join(root, 'vite preview app');
  fs.mkdirSync(path.join(projectPath, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({
    name: 'vite-preview-app',
    scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview', lint: 'eslint .' },
    devDependencies: { vite: '^7.0.0' }
  }));
  const opened = [];
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'state'), shell: { openExternal: async url => { opened.push(url); } } });
  const registration = controller.addProject(projectPath, { nodeVersion: 'v22.1.0', startScript: 'preview', port: 5173 });
  const scriptCalls = [];
  controller.projectScanner.runProjectScript = async (_path, script, _version, onLog) => { scriptCalls.push(script); onLog({ level: 'info', message: '\u001b[32mbuilt\u001b[39m' }); return { success: true }; };
  controller.networkManager.checkPortStatus = async () => ({ success: true, occupied: false, pids: [] });
  let running = false;
  let startConfig;
  controller.processRunner.getStatus = () => ({ running, status: running ? 'running' : 'stopped' });
  controller.processRunner.startApp = async config => { startConfig = config; running = true; return { success: true, pid: 1234, port: config.port }; };
  controller._waitForPort = async () => true;
  const result = await controller.startProject(registration.project.id);
  assert.equal(result.success, true);
  assert.equal(result.ready, true);
  assert.deepEqual(scriptCalls, ['build']);
  assert.deepEqual(startConfig.scriptArgs, ['--host', '127.0.0.1', '--port', '5173', '--strictPort']);
  assert.equal(result.url, 'http://127.0.0.1:5173');
  const preview = await controller.openProjectPreview(registration.project.id);
  assert.equal(preview.success, true);
  assert.deepEqual(opened, ['http://127.0.0.1:5173']);

  running = false;
  controller.projectScanner.runProjectScript = async (_path, script) => { scriptCalls.push(script); return { success: true }; };
  const task = await controller.runProjectScript(registration.project.id, 'lint');
  assert.equal(task.success, true);
  assert.equal(scriptCalls.at(-1), 'lint');
});

test('preview integration builds missing output, starts the server, and becomes reachable', async () => {
  const globalNodeModules = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', windowsHide: true }).trim();
  const nodeHome = path.dirname(globalNodeModules);
  assert.equal(fs.existsSync(path.join(nodeHome, 'node_modules', 'npm', 'bin', 'npm-cli.js')), true);
  const root = temporary('preview-integration');
  const projectPath = path.join(root, 'real preview app');
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({ name: 'real-preview', scripts: { build: 'node build.js', preview: 'node preview.js' } }));
  fs.writeFileSync(path.join(projectPath, 'build.js'), "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','ready');console.log('build complete');\n");
  fs.writeFileSync(path.join(projectPath, 'preview.js'), "require('http').createServer((_q,r)=>r.end(require('fs').readFileSync('dist/index.html'))).listen(Number(process.env.PORT),'127.0.0.1',()=>console.log('preview ready'));\n");
  const runtime = {
    getScopedEnv: () => ({ ...process.env, NODE_HOME: nodeHome }),
    getExecutable: () => process.execPath,
    listInstalledVersions: () => [{ version: 'v-test' }]
  };
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'state'), shell: { openExternal: async () => {} } });
  controller.runtimeManager = runtime;
  controller.projectScanner.runtimeManager = runtime;
  controller.processRunner.runtimeManager = runtime;
  const port = await freePort();
  const registration = controller.addProject(projectPath, { nodeVersion: 'v-test', startScript: 'preview', port });
  assert.equal(fs.existsSync(path.join(projectPath, 'dist')), false);
  const result = await controller.startProject(registration.project.id);
  assert.equal(result.success, true);
  assert.equal(result.ready, true);
  assert.equal(fs.readFileSync(path.join(projectPath, 'dist', 'index.html'), 'utf8'), 'ready');
  const response = await new Promise((resolve, reject) => {
    require('http').get(result.url, message => { let body = ''; message.on('data', chunk => { body += chunk; }); message.on('end', () => resolve(body)); }).on('error', reject);
  });
  assert.equal(response, 'ready');
  assert.equal((await controller.cleanupAllProcesses()).success, true);
});

test('preview build failure is reported before starting a crash loop', async () => {
  const root = temporary('preview-failure');
  const projectPath = path.join(root, 'broken preview');
  fs.mkdirSync(path.join(projectPath, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({ name: 'broken-preview', scripts: { build: 'vite build', preview: 'vite preview' }, devDependencies: { vite: '^7.0.0' } }));
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'state') });
  const registration = controller.addProject(projectPath, { nodeVersion: 'v22.1.0', startScript: 'preview', port: 5173 });
  controller.networkManager.checkPortStatus = async () => ({ success: true, occupied: false, pids: [] });
  controller.projectScanner.runProjectScript = async () => ({ success: false, error: 'build output failed' });
  let started = false;
  controller.processRunner.startApp = async () => { started = true; return { success: true }; };
  const result = await controller.startProject(registration.project.id);
  assert.equal(result.success, false);
  assert.match(result.error, /Preview build failed/);
  assert.equal(started, false);
});

test('process runner starts and cleans up a project whose path contains spaces', async () => {
  const root = temporary('runner');
  const project = projectAt(root, 'project with spaces');
  fs.writeFileSync(path.join(project, 'app file.js'), "console.log('ready from spaced path');setInterval(()=>{},1000);\n");
  const runtimeManager = {
    getScopedEnv: () => ({ ...process.env, NODE_HOME: path.dirname(process.execPath) }),
    getExecutable: () => process.execPath
  };
  const runner = new ProcessRunner({ runtimeManager });
  const started = await runner.startApp({ projectId: 'spaces', projectPath: project, entryFile: 'app file.js', nodeVersion: 'v-test', port: 41234 });
  assert.equal(started.success, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.match(runner.getLogs('spaces').map(item => item.message).join('\n'), /ready from spaced path/);
  const stopped = await runner.cleanupAllProcesses();
  assert.equal(stopped.success, true);
  assert.equal(runner.getStatus('spaces').running, false);
});

test('Windows process-tree command uses taskkill PID /T /F with argument arrays', async () => {
  let invocation;
  const runner = new ProcessRunner({ runtimeManager: {}, execFile: (file, args, options, callback) => { invocation = { file, args, options }; callback(null, '', ''); } });
  const result = await runner._killTreeWindows(4242);
  assert.equal(result.success, true);
  assert.equal(invocation.file, 'taskkill.exe');
  assert.deepEqual(invocation.args, ['/PID', '4242', '/T', '/F']);
  assert.equal(invocation.options.windowsHide, true);
});

test('log rings are bounded and crash-loop watchdog stops at five crashes', () => {
  const runner = new ProcessRunner({ runtimeManager: {}, maxLogs: 3, maxCrashes: 5, restartCooldownMs: 10000 });
  for (let index = 0; index < 8; index++) runner._appendLog('app', 'info', String(index));
  assert.deepEqual(runner.getLogs('app').map(item => item.message), ['5', '6', '7']);
  runner._appendLog('ansi', 'error', '\u001b[31mError: dist does not exist\u001b[39m');
  assert.equal(runner.getLogs('ansi')[0].message, 'Error: dist does not exist');
  const statuses = [];
  const state = { child: null, config: { autoRestart: true }, crashes: [], stopping: false, onStatusChange: status => statuses.push(status), onLog: () => {} };
  for (let index = 0; index < 5; index++) {
    const child = {};
    state.child = child;
    runner._handleExit('app', state, child, 1, null);
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }
  assert.equal(statuses.at(-1).status, 'crash-loop');
  assert.equal(state.restartTimer, null);
});

test('proxy configuration contains WebSocket/HMR headers and safe hosts marker', async () => {
  const root = temporary('proxy');
  const hostsPath = path.join(root, 'hosts');
  fs.writeFileSync(hostsPath, '127.0.0.1 localhost\n');
  const manager = new NetworkAndProxyManager({ appRoot: root, hostsPath });
  const result = await manager.setupVirtualHost('vite-app', 5173, false);
  assert.equal(result.success, true);
  const nginx = fs.readFileSync(result.nginxPath, 'utf8');
  const apache = fs.readFileSync(result.apachePath, 'utf8');
  assert.match(nginx, /proxy_set_header Upgrade \$http_upgrade/);
  assert.match(nginx, /Connection \$connection_upgrade/);
  assert.match(apache, /Upgrade.*websocket/);
  assert.match(fs.readFileSync(hostsPath, 'utf8'), /127\.0\.0\.1 vite-app\.test # C-Script Node/);
});

test('SSL proxy generation uses the shared atomic certificate manager and tunnel URL parsing strips ANSI', async () => {
  const root = temporary('ssl-proxy');
  const hostsPath = path.join(root, 'hosts');
  const cert = path.join(root, 'wildcard.test.crt');
  const key = path.join(root, 'wildcard.test.key');
  fs.writeFileSync(hostsPath, '127.0.0.1 localhost\n');
  fs.writeFileSync(cert, 'certificate');
  fs.writeFileSync(key, 'key');
  let domains;
  const manager = new NetworkAndProxyManager({ appRoot: root, hostsPath, sslManager: { ensureWildcardCert: async value => { domains = value; return { success: true, crt: cert, key, generated: true }; } } });
  const result = await manager.setupVirtualHost('secure-app', 3000, true);
  assert.equal(result.success, true);
  assert.deepEqual(domains, ['secure-app.test']);
  assert.match(fs.readFileSync(result.nginxPath, 'utf8'), /listen 127\.0\.0\.1:443 ssl/);
  assert.equal(manager._extractTunnelUrl('\u001b[32mhttps://bright-demo.trycloudflare.com\u001b[0m'), 'https://bright-demo.trycloudflare.com');
});

test('protected service ports cannot be terminated through the generic port action', async () => {
  const manager = new NetworkAndProxyManager({ appRoot: temporary('protected-port') });
  manager.checkPortStatus = async () => { throw new Error('must not inspect protected port before refusal'); };
  const result = await manager.killProcessOnPort(3306);
  assert.equal(result.success, false);
  assert.equal(result.protected, true);
  assert.match(result.error, /protected/);
});

test('hosts permission failures are explicit and do not silently succeed', async () => {
  const root = temporary('hosts-permission');
  const hostsPath = path.join(root, 'hosts');
  fs.writeFileSync(hostsPath, '127.0.0.1 localhost\n');
  const manager = new NetworkAndProxyManager({ appRoot: root, hostsPath });
  manager._writeHosts = async () => ({ success: false, permissionRequired: true, error: 'Administrator permission was declined.' });
  const result = await manager.setupVirtualHost('denied', 3000, false);
  assert.equal(result.success, false);
  assert.equal(result.permissionRequired, true);
  assert.match(result.error, /Administrator permission/);
});

test('atomic project state survives registration and leaves no temporary file', () => {
  const root = temporary('atomic');
  const project = projectAt(root, 'atomic project');
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'app') });
  const result = controller.addProject(project, { port: 8080 });
  assert.equal(result.success, true);
  const statePath = path.join(root, 'app', 'data', 'node-projects.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.projects[0].port, 8080);
  assert.equal(controller.updateProject(result.project.id, { port: 9090 }).success, true);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).projects[0].port, 9090);
  assert.equal(fs.readdirSync(path.dirname(statePath)).some(name => name.includes('.tmp-')), false);
});

test('environment editor, database injection, SMTP parsing, and ZIP exclusions work', async () => {
  const root = temporary('utilities');
  const project = projectAt(root, 'utility project');
  fs.writeFileSync(path.join(project, '.env.example'), 'APP_NAME=demo\n');
  const utilities = new DevUtilities();
  assert.equal(utilities.createEnvFromExample(project).success, true);
  assert.equal(utilities.writeEnvFile(project, { APP_NAME: 'space value', ENABLED: 'true' }).success, true);
  assert.equal(utilities.readEnvFile(project).entries.APP_NAME, 'space value');
  const injection = utilities.injectDatabaseUrl(project, { type: 'mysql', user: 'root', password: 'p@ss', database: 'demo db' });
  assert.equal(injection.success, true);
  assert.match(utilities.readEnvFile(project).entries.DATABASE_URL, /^mysql:\/\/root:p%40ss@127\.0\.0\.1:3306\/demo%20db$/);

  const port = await freePort();
  const started = await utilities.startLocalMailCatcher(port);
  assert.equal(started.success, true);
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let stage = 0;
    let buffer = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SMTP test timed out')); }, 3000);
    const finish = error => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(); };
    socket.on('error', finish);
    socket.on('data', chunk => {
      buffer += chunk;
      if (stage === 0 && /^220/m.test(buffer)) { stage++; buffer = ''; socket.write('HELO localhost\r\n'); }
      else if (stage === 1 && /^250/m.test(buffer)) { stage++; buffer = ''; socket.write('MAIL FROM:<a@example.test>\r\n'); }
      else if (stage === 2 && /^250/m.test(buffer)) { stage++; buffer = ''; socket.write('RCPT TO:<b@example.test>\r\n'); }
      else if (stage === 3 && /^250/m.test(buffer)) { stage++; buffer = ''; socket.write('DATA\r\n'); }
      else if (stage === 4 && /^354/m.test(buffer)) { stage++; buffer = ''; socket.write('Subject: Test Mail\r\n\r\nHello\r\n.\r\n'); }
      else if (stage === 5 && /^250/m.test(buffer)) { setTimeout(() => finish(utilities.listEmails().length ? null : new Error('Mail was not parsed')), 50); }
    });
  });
  assert.equal(utilities.listEmails()[0].subject, 'Test Mail');
  assert.equal((await utilities.stopLocalMailCatcher()).success, true);

  fs.mkdirSync(path.join(project, 'node_modules', 'ignored'), { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(project, 'node_modules', 'ignored', 'x.js'), 'ignored');
  fs.writeFileSync(path.join(project, '.git', 'config'), 'ignored');
  fs.writeFileSync(path.join(project, 'app.js'), 'kept');
  const zipPath = path.join(root, 'backup output.zip');
  const backup = await utilities.createProjectBackup(project, zipPath);
  assert.equal(backup.success, true);
  const names = new AdmZip(zipPath).getEntries().map(entry => entry.entryName);
  assert.ok(names.includes('app.js'));
  assert.equal(names.some(name => name.startsWith('node_modules/') || name.startsWith('.git/')), false);
});

test('renderer and preload expose build-aware in-app preview controls', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(preload, /runScript: \(id, scriptName\).*node-ecosystem:run-script/);
  assert.match(preload, /openPreview: \(id\).*node-ecosystem:open-preview/);
  assert.match(preload, /installComponent: \(projectId, componentId\).*node-ecosystem:component-install/);
  assert.match(renderer, /Project Components/);
  assert.match(renderer, /Tailwind CSS|component\.name/);
  assert.match(renderer, /Installed Dependencies/);
  assert.match(renderer, /Start & Open/);
  assert.match(renderer, /build & preview/);
  assert.match(renderer, /browserGo\(result\.url/);
});

test('cleanup stops all applications, tunnels, and SMTP service', async () => {
  const root = temporary('cleanup');
  const controller = new NodeEcosystemController({ appRoot: root });
  let processCleanup = false;
  let tunnelCleanup = false;
  let mailCleanup = false;
  controller.processRunner.cleanupAllProcesses = async () => { processCleanup = true; return { success: true }; };
  controller.networkManager.cleanupAllTunnels = async () => { tunnelCleanup = true; return { success: true }; };
  controller.devUtilities.stopLocalMailCatcher = async () => { mailCleanup = true; return { success: true }; };
  const result = await controller.cleanupAllProcesses();
  assert.equal(result.success, true);
  assert.deepEqual([processCleanup, tunnelCleanup, mailCleanup], [true, true, true]);
});


test('interactive process input is newline terminated, echoed, bounded, and safe after exit', async () => {
  const runner = new ProcessRunner({ runtimeManager: {} });
  const writes = [];
  const emitted = [];
  const child = {
    exitCode: null,
    stdin: { destroyed: false, writable: true, write: (value, encoding, callback) => { writes.push({ value, encoding }); callback(); } }
  };
  runner.processes.set('interactive', { child, onLog: entry => emitted.push(entry) });
  assert.deepEqual(await runner.sendInput('interactive', 'yes'), { success: true });
  assert.deepEqual(writes, [{ value: 'yes\n', encoding: 'utf8' }]);
  assert.equal(emitted[0].level, 'input');
  assert.equal(emitted[0].message, '> yes');
  assert.equal((await runner.sendInput('interactive', 'x'.repeat(16385))).success, false);
  child.exitCode = 0;
  assert.equal((await runner.sendInput('interactive', 'late')).success, false);
  child.exitCode = null;
  child.stdin.destroyed = true;
  assert.equal((await runner.sendInput('interactive', 'destroyed')).success, false);
});

test('repository import uses shell-free clone arguments with spaced destinations and scans the project', async () => {
  const root = temporary('repository space');
  const scanner = new ProjectScanner({ runtimeManager: {} });
  let invocation;
  scanner._runExternal = async (executable, args, cwd, onLog) => {
    invocation = { executable, args, cwd, onLog };
    const destination = args.at(-1);
    projectAt(path.dirname(destination), path.basename(destination));
    return { success: true };
  };
  const result = await scanner.importFromRepository('https://github.com/example/starter.git', 'my app'.replace(' ', '-'), path.join(root, 'target with spaces'), () => {});
  assert.equal(result.success, true);
  assert.equal(result.method, 'git');
  assert.equal(invocation.executable, 'git');
  assert.deepEqual(invocation.args.slice(0, 6), ['clone', '--progress', '--depth', '1', '--', 'https://github.com/example/starter.git']);
  assert.equal(invocation.args.at(-1), path.join(root, 'target with spaces', 'my-app'));
  assert.equal(result.project.framework, 'React/Vite');
  assert.equal(result.project.hasNodeModules, false);
});

test('repository import falls back to a public GitHub archive and rejects unsafe repository URLs', async () => {
  const root = temporary('repository-fallback');
  const scanner = new ProjectScanner({ runtimeManager: {} });
  scanner._runExternal = async () => ({ success: false, code: 'ENOENT', error: 'git unavailable' });
  let fallbackUrl;
  scanner._importGithubArchive = async (url, destination) => {
    fallbackUrl = url;
    projectAt(path.dirname(destination), path.basename(destination));
    return { success: true, method: 'zip' };
  };
  const result = await scanner.importFromRepository('https://github.com/example/starter', 'starter', root);
  assert.equal(result.success, true);
  assert.equal(result.method, 'zip');
  assert.equal(fallbackUrl, 'https://github.com/example/starter');
  assert.throws(() => scanner._validateRepositoryUrl('https://user:secret@github.com/example/starter'), /embedded credentials/);
  assert.equal(scanner._githubArchiveUrl('https://github.com/example/starter.git'), 'https://github.com/example/starter/archive/HEAD.zip');
});

test('scaffolding persists optimistic progress, ready state, and reusable custom templates', async () => {
  const root = temporary('optimistic-scaffold');
  const sent = [];
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'state'), getWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, data) => sent.push({ channel, data }) } }) });
  controller.projectScanner.importFromRepository = async (_url, name, target, progress) => {
    progress({ level: 'info', message: 'Cloning objects' });
    const projectPath = projectAt(target, name);
    return { success: true, projectPath, project: controller.projectScanner.scanProject(projectPath), method: 'git' };
  };
  const result = await controller.scaffoldProject({ template: 'custom', repositoryUrl: 'https://github.com/example/starter', name: 'starter', nodeVersion: 'v22.1.0', saveCustomTemplate: true, templateName: 'Company starter' }, root);
  assert.equal(result.success, true);
  assert.equal(controller.state.projects[0].status, 'stopped');
  assert.equal(controller.state.customTemplates[0].name, 'Company starter');
  assert.deepEqual(sent.filter(item => item.channel === 'node:scaffold-progress').map(item => item.data.phase), ['created', 'progress', 'ready']);
  const persisted = JSON.parse(fs.readFileSync(controller.statePath, 'utf8'));
  assert.equal(persisted.projects[0].status, 'stopped');
  assert.equal(persisted.customTemplates.length, 1);
});

test('Node ecosystem IPC and renderer expose scaffold progress, templates, stdin, and active console synchronization', () => {
  const controller = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'node-ecosystem', 'NodeEcosystemController.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  for (const channel of ['node-ecosystem:send-input', 'node-ecosystem:templates', 'node-ecosystem:template-save', 'node-ecosystem:template-remove']) assert.match(controller, new RegExp(channel));
  assert.match(preload, /sendInput: \(id, inputText\).*node-ecosystem:send-input/);
  assert.match(preload, /onScaffoldProgress:.*node:scaffold-progress/);
  assert.match(renderer, /Import from Custom Link \/ URL/);
  assert.match(renderer, /api\.nodeEcosystem\.onScaffoldProgress/);
  assert.match(renderer, /activeProjectId=id/);
  assert.match(renderer, /sendNodeConsoleInput/);
});


test('unexpected scaffold failures become persistent error cards instead of leaving creation stuck', async () => {
  const root = temporary('scaffold-exception');
  const controller = new NodeEcosystemController({ appRoot: path.join(root, 'state') });
  controller.projectScanner.scaffoldNewProject = async () => { throw new Error('runtime vanished'); };
  const result = await controller.scaffoldProject({ template: 'vite-react', name: 'broken-app', nodeVersion: 'v22.1.0' }, root);
  assert.equal(result.success, false);
  assert.equal(result.project.status, 'error');
  assert.match(result.project.creationError, /runtime vanished/);
  assert.equal(JSON.parse(fs.readFileSync(controller.statePath, 'utf8')).projects[0].status, 'error');
});

test('interrupted optimistic creations recover and persist as error cards on restart', () => {
  const root = temporary('scaffold-recovery');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'node-projects.json'), JSON.stringify({ version: 2, customTemplates: [], projects: [{ id: 'pending', name: 'pending', path: path.join(root, 'pending'), status: 'creating' }] }));
  const controller = new NodeEcosystemController({ appRoot: root });
  assert.equal(controller.state.projects[0].status, 'error');
  assert.match(controller.state.projects[0].creationError, /interrupted/);
  assert.equal(JSON.parse(fs.readFileSync(controller.statePath, 'utf8')).projects[0].status, 'error');
});


test('GitHub ZIP fallback rejects traversal entries and cleans staging artifacts', async () => {
  const root = temporary('unsafe-archive');
  const scanner = new ProjectScanner({ runtimeManager: {} });
  scanner._downloadArchive = async (_url, destination) => {
    const zip = new AdmZip();
    zip.addFile('safe.txt', Buffer.from('unsafe'));
    zip.getEntries()[0].entryName = '../outside.txt';
    zip.writeZip(destination);
    return { success: true };
  };
  const result = await scanner._importGithubArchive('https://github.com/example/starter', path.join(root, 'starter'));
  assert.equal(result.success, false);
  assert.match(result.error, /unsafe path/);
  assert.equal(fs.existsSync(path.join(root, 'outside.txt')), false);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('.cscript-import-')), false);
});
