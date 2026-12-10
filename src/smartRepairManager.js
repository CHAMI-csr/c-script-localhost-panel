'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { repairPhpConfigForBinary } = require('./phpErrorRepair');

class SmartRepairManager {
  constructor(options = {}) {
    this.phpManager = options.phpManager;
    this.nginxInstaller = options.nginxInstaller;
    this.backupRoot = options.backupRoot;
    this.execFile = options.execFile || execFile;
  }

  _exec(file, args, timeout = 10000) {
    return new Promise(resolve => {
      this.execFile(file, args, { windowsHide: true, timeout }, (error, stdout, stderr) => resolve({
        success: !error,
        output: String(stderr || stdout || error?.message || '').trim()
      }));
    });
  }

  _backupFile(filePath, backupDir) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    fs.mkdirSync(backupDir, { recursive: true });
    const safeName = filePath.replace(/^[a-z]:/i, '').replace(/[\\/:]+/g, '_').replace(/^_+/, '');
    const destination = path.join(backupDir, safeName);
    fs.copyFileSync(filePath, destination);
    return destination;
  }

  _newReport(target) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return {
      success: true,
      healthy: true,
      target,
      fixes: [],
      issues: [],
      approvalRequired: [],
      summary: '',
      backupDir: path.join(this.backupRoot, stamp)
    };
  }

  async run(target = 'all') {
    const normalized = ['php', 'nginx', 'all'].includes(target) ? target : 'all';
    const report = this._newReport(normalized);
    if (normalized === 'php' || normalized === 'all') await this._repairPhp(report);
    if (normalized === 'nginx' || normalized === 'all') await this._repairNginx(report);
    report.healthy = report.issues.length === 0 && report.approvalRequired.length === 0;
    report.success = true;
    if (!report.fixes.length && !report.issues.length && !report.approvalRequired.length) {
      const checked = normalized === 'all' ? 'PHP and NGINX are' : `${normalized.toUpperCase()} is`;
      report.summary = `Checks completed successfully. ${checked} healthy; no repair was needed.`;
      report.healthy = true;
    } else if (report.healthy) {
      report.summary = `${report.fixes.length} safe repair(s) applied successfully.`;
    }
    return report;
  }

  async _repairPhp(report) {
    const binary = this.phpManager?.getEffectiveBinary?.(false) || 'php';
    const noIniCheck = await this._exec(binary, ['-n', '-v']);
    if (!noIniCheck.success) {
      report.issues.push({ service: 'php', severity: 'error', message: `PHP runtime could not start: ${noIniCheck.output}` });
      if (/vcruntime|msvcp\d+\.dll|api-ms-win/i.test(noIniCheck.output)) {
        report.approvalRequired.push({
          service: 'php', action: 'INSTALL_VC_RUNTIME',
          message: 'Microsoft Visual C++ Runtime appears to be missing. Install/repair it with Windows administrator approval.'
        });
      } else {
        report.approvalRequired.push({
          service: 'php', action: 'REINSTALL_PHP',
          message: 'The PHP runtime itself is damaged or unavailable. Reinstall PHP 8.4 from Settings.'
        });
      }
      return;
    }

    if (path.isAbsolute(binary)) {
      const runtimeDir = path.dirname(binary);
      for (const name of ['php.ini', 'php-cli.ini']) this._backupFile(path.join(runtimeDir, name), report.backupDir);
      const repairs = repairPhpConfigForBinary(binary);
      for (const message of repairs) report.fixes.push({ service: 'php', message });
    }

    const configuredCheck = await this._exec(binary, ['-v']);
    if (!configuredCheck.success || /PHP Startup:|Unable to load dynamic library|Module .* already loaded/i.test(configuredCheck.output)) {
      report.issues.push({
        service: 'php', severity: 'error',
        message: configuredCheck.output || 'PHP failed while loading its active configuration.'
      });
      report.approvalRequired.push({
        service: 'php', action: 'OPEN_PHP_INI',
        message: 'PHP still reports a startup/configuration error after safe repairs. Review php.ini before disabling additional extensions.'
      });
    }
  }

  async _repairNginx(report) {
    const nginx = this.nginxInstaller;
    if (!nginx?.isInstalled?.()) {
      report.issues.push({ service: 'nginx', severity: 'warning', message: 'NGINX is not installed.' });
      report.approvalRequired.push({ service: 'nginx', action: 'INSTALL_NGINX', message: 'Install the official app-managed NGINX runtime.' });
      return;
    }

    this._backupFile(nginx.confPath, report.backupDir);
    if (fs.existsSync(nginx.vhostsDir)) {
      for (const entry of fs.readdirSync(nginx.vhostsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.conf')) {
          this._backupFile(path.join(nginx.vhostsDir, entry.name), report.backupDir);
        }
      }
    }

    if (!fs.existsSync(nginx.confPath)) {
      if (nginx.setupDefaultConf()) report.fixes.push({ service: 'nginx', message: 'Restored the missing default nginx.conf.' });
      else report.issues.push({ service: 'nginx', severity: 'error', message: 'The missing nginx.conf could not be restored.' });
    }

    const sslRepairs = nginx.repairMissingSslReferences?.() || 0;
    if (sslRepairs) report.fixes.push({ service: 'nginx', message: `Disabled broken HTTPS directives in ${sslRepairs} virtual host configuration(s); HTTP remains enabled.` });
    if (nginx.repairDefaultFaviconHandling?.()) {
      report.fixes.push({ service: 'nginx', message: 'Stopped harmless missing favicon requests from polluting the NGINX error log.' });
    }

    try {
      let config = fs.readFileSync(nginx.confPath, 'utf8');
      let updated = config;
      if (!/server_names_hash_bucket_size\s+\d+;/i.test(updated)) {
        updated = updated.replace(/http\s*\{/i, 'http {\n    server_names_hash_bucket_size 128;\n    server_names_hash_max_size 2048;');
      } else {
        updated = updated.replace(/server_names_hash_bucket_size\s+(\d+);/i, (line, size) => Number(size) < 128
          ? 'server_names_hash_bucket_size 128;'
          : line);
      }
      if (updated !== config) {
        fs.writeFileSync(nginx.confPath, updated, 'utf8');
        report.fixes.push({ service: 'nginx', message: 'Corrected the NGINX server-name hash configuration.' });
      }
    } catch (error) {
      report.issues.push({ service: 'nginx', severity: 'error', message: `Could not inspect nginx.conf: ${error.message}` });
    }

    const running = await nginx.isRunning();
    if (!running) nginx._removeStalePid?.();
    const test = await nginx._testConfiguration();
    if (!test.success) {
      const detail = test.error || 'NGINX configuration test failed.';
      report.issues.push({ service: 'nginx', severity: 'error', message: detail });
      if (/bind\(\).*?(?:80|443)|address already in use|10013|10048/i.test(detail)) {
        report.approvalRequired.push({
          service: 'nginx', action: 'RESOLVE_PORT_CONFLICT',
          message: 'Port 80 or 443 is owned by another process. Review it in Port Manager before stopping that process.'
        });
      } else {
        report.approvalRequired.push({
          service: 'nginx', action: 'REINSTALL_NGINX',
          message: 'NGINX still has a configuration error. Reinstall/Repair can restore app-managed files after your approval.'
        });
      }
    } else if (report.fixes.some(item => item.service === 'nginx') && running) {
      const reload = await nginx.reload();
      if (!reload.success) report.issues.push({ service: 'nginx', severity: 'warning', message: `Repairs were saved, but reload failed: ${reload.error}` });
    }
  }
}

module.exports = SmartRepairManager;
