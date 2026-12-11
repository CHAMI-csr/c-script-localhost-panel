'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn, execFile } = require('child_process');
const SslManager = require('../../sslManager');

class NetworkAndProxyManager {
  constructor(options = {}) {
    this.appRoot = path.resolve(options.appRoot || path.join(os.homedir(), '.c-script'));
    this.hostsPath = options.hostsPath || (process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts');
    this.vhostsRoot = path.join(this.appRoot, 'data', 'node-vhosts');
    this.certsRoot = path.join(this.appRoot, 'certs');
    this.cloudflaredPath = options.cloudflaredPath || null;
    this.tunnels = new Map();
    this.protectedPorts = new Set(options.protectedPorts || [53, 80, 443, 3306]);
    fs.mkdirSync(this.vhostsRoot, { recursive: true });
    fs.mkdirSync(this.certsRoot, { recursive: true });
    this.sslManager = options.sslManager || new SslManager(this.certsRoot);
  }

  _exec(file, args, options = {}) {
    return new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 20000, ...options }, (error, stdout, stderr) => resolve({
      success: !error, stdout: String(stdout || ''), stderr: String(stderr || error?.message || '')
    })));
  }

  async checkPortStatus(port) {
    const value = Number(port);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return { success: false, error: 'Port must be between 1 and 65535.' };
    const occupied = await new Promise(resolve => {
      const socket = net.createConnection({ host: '127.0.0.1', port: value });
      socket.setTimeout(600);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(false));
    });
    if (!occupied) return { success: true, port: value, occupied: false, pids: [] };
    const args = process.platform === 'win32' ? ['-ano', '-p', 'tcp'] : ['-anp', 'tcp'];
    const result = await this._exec(process.platform === 'win32' ? 'netstat.exe' : 'netstat', args);
    const pids = new Set();
    for (const line of result.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (!parts.length || !/LISTEN/i.test(line)) continue;
      const local = parts[1] || '';
      if (Number(local.slice(local.lastIndexOf(':') + 1)) !== value) continue;
      const pid = process.platform === 'win32' ? Number(parts.at(-1)) : Number((parts.at(-1) || '').split('/')[0]);
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
    return { success: true, port: value, occupied: true, pids: [...pids] };
  }

  async killProcessOnPort(port, options = {}) {
    const numericPort = Number(port);
    if (this.protectedPorts.has(numericPort) && options.confirmProtected !== true) {
      return { success: false, protected: true, error: `Port ${numericPort} is protected because it commonly belongs to DNS, web, SSL, or database services. Stop that managed service explicitly instead.` };
    }
    const status = await this.checkPortStatus(numericPort);
    if (!status.success) return status;
    if (!status.occupied) return { success: true, alreadyFree: true, pids: [] };
    if (!status.pids.length) return { success: false, error: `Port ${port} is occupied, but its process could not be identified. It may be owned by a protected system service.` };
    const failures = [];
    for (const pid of status.pids) {
      if (process.platform === 'win32') {
        const result = await this._exec('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
        if (!result.success && !/not found|no running instance/i.test(result.stderr)) failures.push(`PID ${pid}: ${result.stderr}`);
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') failures.push(`PID ${pid}: ${error.message}`); }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    const after = await this.checkPortStatus(port);
    if (after.occupied) return { success: false, error: failures.join('; ') || `Port ${port} is still occupied. Administrator permission or manual service shutdown may be required.`, pids: after.pids };
    return { success: true, pids: status.pids };
  }

  _normalizeDomain(domain) {
    let value = String(domain || '').trim().toLowerCase().replace(/\.test$/, '');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value)) throw new Error('Enter a valid local domain name.');
    return `${value}.test`;
  }

  async _writeHosts(content) {
    try {
      fs.writeFileSync(this.hostsPath, content, 'utf8');
      return { success: true, elevated: false };
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error.code) || process.platform !== 'win32') return { success: false, error: `Could not update hosts file: ${error.message}`, permissionRequired: ['EPERM', 'EACCES'].includes(error.code) };
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-hosts-'));
      const tempHosts = path.join(tempDir, 'hosts');
      const scriptPath = path.join(tempDir, 'write-hosts.ps1');
      fs.writeFileSync(tempHosts, content, 'utf8');
      const script = `$ErrorActionPreference='Stop';Copy-Item -LiteralPath '${tempHosts.replace(/'/g, "''")}' -Destination '${this.hostsPath.replace(/'/g, "''")}' -Force;ipconfig /flushdns | Out-Null`;
      fs.writeFileSync(scriptPath, script, 'utf8');
      const elevated = await this._exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}')`], { timeout: 60000 });
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
      return elevated.success ? { success: true, elevated: true } : { success: false, permissionRequired: true, error: 'Administrator permission was declined or the hosts file could not be updated.' };
    }
  }

  async _ensureHostsEntry(domain) {
    let current;
    try { current = fs.readFileSync(this.hostsPath, 'utf8'); }
    catch (error) { return { success: false, error: `Could not read hosts file: ${error.message}` }; }
    const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^\\s*127\\.0\\.0\\.1\\s+[^#\\r\\n]*\\b${escaped}\\b`, 'mi').test(current)) return { success: true, alreadyPresent: true };
    const suffix = current.endsWith('\n') ? '' : os.EOL;
    return this._writeHosts(`${current}${suffix}127.0.0.1 ${domain} # C-Script Node${os.EOL}`);
  }

  async _ensureCertificate(domain) {
    const result = await this.sslManager.ensureWildcardCert([domain]);
    if (!result.success) return result;
    return {
      success: true,
      cert: result.crt,
      key: result.key,
      existing: result.generated === false,
      trusted: result.trusted === true,
      warning: result.warning || null
    };
  }

  async setupVirtualHost(domain, port, enableSSL = false) {
    let fullDomain;
    try { fullDomain = this._normalizeDomain(domain); }
    catch (error) { return { success: false, error: error.message }; }
    const value = Number(port);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return { success: false, error: 'Port must be between 1 and 65535.' };
    const hosts = await this._ensureHostsEntry(fullDomain);
    if (!hosts.success) return hosts;
    let ssl = null;
    if (enableSSL) {
      ssl = await this._ensureCertificate(fullDomain);
      if (!ssl.success) return ssl;
    }
    const nginxDir = path.join(this.vhostsRoot, 'nginx');
    const apacheDir = path.join(this.vhostsRoot, 'apache');
    fs.mkdirSync(nginxDir, { recursive: true });
    fs.mkdirSync(apacheDir, { recursive: true });
    const sslNginx = ssl ? `\n    listen 127.0.0.1:443 ssl;\n    ssl_certificate "${ssl.cert.replace(/\\/g, '/')}";\n    ssl_certificate_key "${ssl.key.replace(/\\/g, '/')}";` : '';
    const nginx = `map $http_upgrade $connection_upgrade {\n    default upgrade;\n    '' close;\n}\nserver {\n    listen 127.0.0.1:80;${sslNginx}\n    server_name ${fullDomain};\n    location / {\n        proxy_pass http://127.0.0.1:${value};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection $connection_upgrade;\n        proxy_read_timeout 86400;\n    }\n}\n`;
    const apacheSsl = ssl ? `\n<VirtualHost 127.0.0.1:443>\n    ServerName ${fullDomain}\n    SSLEngine on\n    SSLCertificateFile "${ssl.cert}"\n    SSLCertificateKeyFile "${ssl.key}"\n    ProxyPreserveHost On\n    ProxyPass / http://127.0.0.1:${value}/\n    ProxyPassReverse / http://127.0.0.1:${value}/\n    RewriteEngine On\n    RewriteCond %{HTTP:Upgrade} =websocket [NC]\n    RewriteRule /(.*) ws://127.0.0.1:${value}/$1 [P,L]\n</VirtualHost>\n` : '';
    const apache = `<VirtualHost 127.0.0.1:80>\n    ServerName ${fullDomain}\n    ProxyPreserveHost On\n    ProxyRequests Off\n    ProxyPass / http://127.0.0.1:${value}/\n    ProxyPassReverse / http://127.0.0.1:${value}/\n    RewriteEngine On\n    RewriteCond %{HTTP:Upgrade} =websocket [NC]\n    RewriteRule /(.*) ws://127.0.0.1:${value}/$1 [P,L]\n</VirtualHost>${apacheSsl}`;
    const nginxPath = path.join(nginxDir, `${fullDomain}.conf`);
    const apachePath = path.join(apacheDir, `${fullDomain}.conf`);
    fs.writeFileSync(nginxPath, nginx, 'utf8');
    fs.writeFileSync(apachePath, apache, 'utf8');
    return { success: true, domain: fullDomain, url: `${enableSSL ? 'https' : 'http'}://${fullDomain}`, nginxPath, apachePath, ssl, hosts };
  }

  _resolveCloudflared() {
    const candidates = [this.cloudflaredPath, path.join(this.appRoot, 'bin', 'cloudflared.exe'), path.join(this.appRoot, 'bin', 'cloudflared', 'cloudflared.exe'), 'cloudflared'].filter(Boolean);
    return candidates.find(candidate => candidate === 'cloudflared' || fs.existsSync(candidate));
  }

  _extractTunnelUrl(text) {
    return String(text || '').replace(/\x1b\[[0-9;]*m/g, '').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0] || null;
  }

  async startPublicTunnel(projectId, port, onUrlReady, onLog) {
    await this.stopPublicTunnel(projectId);
    const executable = this._resolveCloudflared();
    if (!executable) return { success: false, error: 'cloudflared is not installed in the app bin directory or system PATH.' };
    const value = Number(port);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return { success: false, error: 'Invalid tunnel port.' };
    return new Promise(resolve => {
      const child = spawn(executable, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${value}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      const state = { child, url: null, resolved: false };
      this.tunnels.set(String(projectId), state);
      const handle = chunk => {
        const text = String(chunk);
        onLog?.(text);
        const publicUrl = this._extractTunnelUrl(text);
        if (publicUrl && !state.url) {
          state.url = publicUrl;
          onUrlReady?.(state.url);
          if (!state.resolved) { state.resolved = true; resolve({ success: true, url: state.url, pid: child.pid }); }
        }
      };
      child.stdout.on('data', handle);
      child.stderr.on('data', handle);
      child.once('error', error => { if (!state.resolved) { state.resolved = true; resolve({ success: false, error: error.message }); } });
      child.once('exit', code => {
        if (this.tunnels.get(String(projectId)) === state) this.tunnels.delete(String(projectId));
        if (!state.resolved) { state.resolved = true; resolve({ success: false, error: `cloudflared exited before providing a public URL (code ${code}).` }); }
      });
      const timer = setTimeout(() => {
        if (!state.resolved) { state.resolved = true; this.stopPublicTunnel(projectId); resolve({ success: false, error: 'Timed out waiting for the Cloudflare tunnel URL.' }); }
      }, 30000);
      timer.unref?.();
    });
  }

  async stopPublicTunnel(projectId) {
    const state = this.tunnels.get(String(projectId));
    if (!state?.child) return { success: true, alreadyStopped: true };
    this.tunnels.delete(String(projectId));
    const pid = state.child.pid;
    if (process.platform === 'win32') {
      const result = await this._exec('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
      return result.success || /not found|no running/i.test(result.stderr) ? { success: true } : { success: false, error: result.stderr };
    }
    try { process.kill(-pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') return { success: false, error: error.message }; }
    return { success: true };
  }

  async cleanupAllTunnels() {
    const results = await Promise.all([...this.tunnels.keys()].map(id => this.stopPublicTunnel(id)));
    return { success: results.every(item => item.success), results };
  }
}

module.exports = NetworkAndProxyManager;
