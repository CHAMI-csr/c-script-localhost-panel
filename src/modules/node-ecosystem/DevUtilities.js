'use strict';

const fs = require('fs');
const path = require('path');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');
const AdmZip = require('adm-zip');

class DevUtilities {
  constructor(options = {}) {
    this.smtpServer = null;
    this.smtpPort = null;
    this.emails = [];
    this.maxEmails = Number(options.maxEmails) || 500;
    this.onEmail = options.onEmail || null;
  }

  _projectFile(projectPath, name) {
    const root = path.resolve(projectPath);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('Project folder does not exist.');
    return path.join(root, name);
  }

  readEnvFile(projectPath) {
    const filePath = this._projectFile(projectPath, '.env');
    if (!fs.existsSync(filePath)) return { success: true, filePath, exists: false, entries: {} };
    const entries = {};
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      let value = match[2].trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value); } catch (_) { value = value.slice(1, -1); }
      } else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
      entries[match[1]] = value;
    }
    return { success: true, filePath, exists: true, entries };
  }

  writeEnvFile(projectPath, entries) {
    const filePath = this._projectFile(projectPath, '.env');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return { success: false, error: 'Environment entries must be an object.' };
    const lines = [];
    for (const [key, rawValue] of Object.entries(entries)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { success: false, error: `Invalid environment key: ${key}` };
      const value = String(rawValue ?? '');
      const encoded = /[\s#'"\n]/.test(value) ? JSON.stringify(value) : value;
      lines.push(`${key}=${encoded}`);
    }
    const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, filePath);
    return { success: true, filePath, count: lines.length };
  }

  createEnvFromExample(projectPath) {
    const root = path.resolve(projectPath);
    const target = this._projectFile(root, '.env');
    if (fs.existsSync(target)) return { success: false, error: '.env already exists.' };
    const source = ['.env.example', '.env.sample', '.env.local.example'].map(name => path.join(root, name)).find(file => fs.existsSync(file));
    if (!source) return { success: false, error: 'No .env.example, .env.sample, or .env.local.example file was found.' };
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    try { fs.chmodSync(target, 0o600); } catch (_) {}
    return { success: true, source, filePath: target };
  }

  injectDatabaseUrl(projectPath, dbConfig = {}) {
    const type = String(dbConfig.type || 'mysql').toLowerCase();
    const schemes = { mysql: 'mysql', mariadb: 'mysql', postgresql: 'postgresql', postgres: 'postgresql', mongodb: 'mongodb' };
    const scheme = schemes[type];
    if (!scheme) return { success: false, error: 'Database type must be mysql, postgresql, or mongodb.' };
    const host = dbConfig.host || '127.0.0.1';
    const defaults = { mysql: 3306, mariadb: 3306, postgresql: 5432, postgres: 5432, mongodb: 27017 };
    const port = Number(dbConfig.port) || defaults[type];
    const user = encodeURIComponent(dbConfig.user || (scheme === 'mongodb' ? '' : 'root'));
    const password = dbConfig.password ? `:${encodeURIComponent(dbConfig.password)}` : '';
    const auth = user ? `${user}${password}@` : '';
    const database = encodeURIComponent(dbConfig.database || 'app');
    const url = `${scheme}://${auth}${host}:${port}/${database}`;
    const current = this.readEnvFile(projectPath);
    const result = this.writeEnvFile(projectPath, { ...current.entries, DATABASE_URL: url });
    return result.success ? { ...result, url } : result;
  }

  async startLocalMailCatcher(smtpPort = 1025) {
    const port = Number(smtpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { success: false, error: 'SMTP port must be between 1 and 65535.' };
    if (this.smtpServer) {
      if (this.smtpPort === port) return { success: true, port, alreadyRunning: true };
      await this.stopLocalMailCatcher();
    }
    const server = new SMTPServer({
      disabledCommands: ['AUTH', 'STARTTLS'],
      authOptional: true,
      hideSTARTTLS: true,
      onData: (stream, session, callback) => {
        simpleParser(stream).then(parsed => {
          const email = {
            id: `node-mail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            from: parsed.from?.text || session.envelope.mailFrom?.address || '',
            to: parsed.to?.text || (session.envelope.rcptTo || []).map(item => item.address).join(', '),
            subject: parsed.subject || '(no subject)',
            html: typeof parsed.html === 'string' ? parsed.html : '',
            text: parsed.text || '',
            timestamp: new Date().toISOString()
          };
          this.emails.unshift(email);
          if (this.emails.length > this.maxEmails) this.emails.length = this.maxEmails;
          this.onEmail?.(email);
          callback();
        }).catch(callback);
      }
    });
    return new Promise(resolve => {
      let settled = false;
      const onError = error => {
        if (!settled) { settled = true; resolve({ success: false, error: error.message }); }
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        if (settled) return;
        settled = true;
        server.removeListener('error', onError);
        server.on('error', error => this.onEmail?.({ type: 'error', error: error.message, timestamp: new Date().toISOString() }));
        this.smtpServer = server;
        this.smtpPort = port;
        resolve({ success: true, port });
      });
    });
  }

  listEmails() { return [...this.emails]; }
  clearEmails() { this.emails = []; return { success: true }; }

  stopLocalMailCatcher() {
    const server = this.smtpServer;
    this.smtpServer = null;
    this.smtpPort = null;
    if (!server) return Promise.resolve({ success: true, alreadyStopped: true });
    return new Promise(resolve => server.close(error => resolve(error ? { success: false, error: error.message } : { success: true })));
  }

  async createProjectBackup(projectPath, outputZipPath) {
    const root = path.resolve(projectPath);
    const output = path.resolve(outputZipPath);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { success: false, error: 'Project folder does not exist.' };
    if (path.extname(output).toLowerCase() !== '.zip') return { success: false, error: 'Choose a .zip output path.' };
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const temporary = `${output}.tmp-${process.pid}-${Date.now()}`;
    try {
      const zip = new AdmZip();
      const addDirectory = (directory, relative = '') => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const absolute = path.join(directory, entry.name);
          if (absolute === output || absolute === temporary) continue;
          const target = path.posix.join(relative.split(path.sep).join('/'), entry.name);
          const stats = fs.lstatSync(absolute);
          if (stats.isSymbolicLink()) continue;
          if (stats.isDirectory()) addDirectory(absolute, target);
          else if (stats.isFile()) zip.addFile(target, fs.readFileSync(absolute), '', stats.mode);
        }
      };
      addDirectory(root);
      zip.writeZip(temporary);
      fs.renameSync(temporary, output);
      return { success: true, outputZipPath: output, bytes: fs.statSync(output).size };
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch (_) {}
      return { success: false, error: error.message };
    }
  }
}

module.exports = DevUtilities;
