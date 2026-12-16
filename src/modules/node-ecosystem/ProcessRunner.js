'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const pidusage = require('pidusage');

function stripAnsi(value) {
  return String(value || '')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

class ProcessRunner {
  constructor(options = {}) {
    this.runtimeManager = options.runtimeManager;
    this.processes = new Map();
    this.logsBuffer = new Map();
    this.maxLogs = Number(options.maxLogs) || 1000;
    this.restartCooldownMs = Number(options.restartCooldownMs) || 2000;
    this.maxCrashes = Number(options.maxCrashes) || 5;
    this.crashWindowMs = Number(options.crashWindowMs) || 30000;
    this.execFile = options.execFile || execFile;
  }

  _appendLog(projectId, level, message, onLog) {
    const entry = { projectId, level, message: stripAnsi(message), timestamp: new Date().toISOString() };
    const logs = this.logsBuffer.get(projectId) || [];
    logs.push(entry);
    if (logs.length > this.maxLogs) logs.splice(0, logs.length - this.maxLogs);
    this.logsBuffer.set(projectId, logs);
    onLog?.(entry);
    return entry;
  }

  _stream(stream, projectId, level, onLog, state, key) {
    stream?.setEncoding('utf8');
    stream?.on('data', chunk => {
      const lines = (state[key] + chunk).split(/\r?\n/);
      state[key] = lines.pop() || '';
      for (const line of lines) if (line) this._appendLog(projectId, level, line, onLog);
    });
  }

  _buildCommand(config) {
    const env = this.runtimeManager.getScopedEnv(config.nodeVersion);
    const node = this.runtimeManager.getExecutable(config.nodeVersion, 'node');
    if (config.entryFile) return { executable: node, args: [path.resolve(config.projectPath, config.entryFile)], env };
    const npmCli = path.join(env.NODE_HOME, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!fs.existsSync(npmCli)) throw new Error('npm-cli.js is missing from the selected Node.js runtime.');
    const args = [npmCli, 'run', config.script || 'dev'];
    if (Array.isArray(config.scriptArgs) && config.scriptArgs.length) args.push('--', ...config.scriptArgs.map(String));
    return { executable: node, args, env };
  }

  async startApp(config, onLog, onStatusChange) {
    const projectId = String(config?.projectId || '').trim();
    if (!projectId) return { success: false, error: 'projectId is required.' };
    const existing = this.processes.get(projectId);
    if (existing?.child && existing.child.exitCode === null) return { success: true, alreadyRunning: true, pid: existing.child.pid };
    const projectPath = path.resolve(config.projectPath || '');
    if (!fs.existsSync(path.join(projectPath, 'package.json')) && !config.entryFile) return { success: false, error: 'Project package.json was not found.' };

    let command;
    try { command = this._buildCommand({ ...config, projectPath }); }
    catch (error) { return { success: false, error: error.message }; }
    const state = existing || { crashes: [], stopping: false, restartTimer: null, stdoutRemainder: '', stderrRemainder: '' };
    state.config = { ...config, projectId, projectPath };
    state.onLog = onLog;
    state.onStatusChange = onStatusChange;
    state.stopping = false;
    state.stdoutRemainder = '';
    state.stderrRemainder = '';

    const env = { ...command.env, ...(config.env || {}), PORT: String(Number(config.port) || 3000) };
    try {
      const child = spawn(command.executable, command.args, {
        cwd: projectPath,
        env,
        windowsHide: true,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false
      });
      state.child = child;
      this.processes.set(projectId, state);
      this._stream(child.stdout, projectId, 'info', onLog, state, 'stdoutRemainder');
      this._stream(child.stderr, projectId, 'error', onLog, state, 'stderrRemainder');
      child.once('spawn', () => {
        state.status = 'running';
        this._appendLog(projectId, 'system', `Started PID ${child.pid} on port ${env.PORT}.`, onLog);
        onStatusChange?.({ projectId, status: 'running', pid: child.pid, port: Number(env.PORT) });
      });
      child.once('error', error => {
        this._appendLog(projectId, 'error', `Process error: ${error.message}`, onLog);
        onStatusChange?.({ projectId, status: 'error', error: error.message });
      });
      child.once('exit', (code, signal) => this._handleExit(projectId, state, child, code, signal));
      return { success: true, pid: child.pid, port: Number(env.PORT) };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  _handleExit(projectId, state, child, code, signal) {
    if (state.child !== child) return;
    if (state.stdoutRemainder) this._appendLog(projectId, 'info', state.stdoutRemainder, state.onLog);
    if (state.stderrRemainder) this._appendLog(projectId, 'error', state.stderrRemainder, state.onLog);
    state.child = null;
    state.status = state.stopping ? 'stopped' : 'exited';
    state.onStatusChange?.({ projectId, status: state.status, code, signal });
    if (state.stopping || !state.config.autoRestart || code === 0) return;
    const now = Date.now();
    state.crashes = (state.crashes || []).filter(time => now - time <= this.crashWindowMs);
    state.crashes.push(now);
    if (state.crashes.length >= this.maxCrashes) {
      state.status = 'crash-loop';
      this._appendLog(projectId, 'error', `Crash loop protection stopped restarts after ${state.crashes.length} crashes in ${this.crashWindowMs / 1000} seconds.`, state.onLog);
      state.onStatusChange?.({ projectId, status: 'crash-loop', crashes: state.crashes.length });
      return;
    }
    this._appendLog(projectId, 'warn', `Unexpected exit (${code ?? signal}). Restarting in ${this.restartCooldownMs / 1000}s...`, state.onLog);
    clearTimeout(state.restartTimer);
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      this.startApp(state.config, state.onLog, state.onStatusChange);
    }, this.restartCooldownMs);
    state.restartTimer.unref?.();
  }

  _killTreeWindows(pid) {
    return new Promise(resolve => this.execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, error => {
      if (!error || [128, 255].includes(error.code) || /not found|no running instance|not exist/i.test(error.message || '')) resolve({ success: true, alreadyExited: Boolean(error) });
      else resolve({ success: false, error: error.message });
    }));
  }

  async _killTree(pid) {
    if (!pid) return { success: true, alreadyExited: true };
    if (process.platform === 'win32') return this._killTreeWindows(pid);
    try { process.kill(-pid, 'SIGTERM'); return { success: true }; }
    catch (error) { return error.code === 'ESRCH' ? { success: true, alreadyExited: true } : { success: false, error: error.message }; }
  }

  async stopApp(projectId) {
    const state = this.processes.get(String(projectId));
    if (!state) return { success: true, alreadyStopped: true };
    state.stopping = true;
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
    const child = state.child;
    if (!child || child.exitCode !== null) {
      state.child = null;
      state.status = 'stopped';
      state.onStatusChange?.({ projectId: String(projectId), status: 'stopped' });
      return { success: true, alreadyStopped: true };
    }
    const result = await this._killTree(child.pid);
    if (result.success) {
      state.child = null;
      state.status = 'stopped';
      state.onStatusChange?.({ projectId: String(projectId), status: 'stopped' });
    }
    return result;
  }

  sendInput(projectId, inputText) {
    const id = String(projectId || '');
    const state = this.processes.get(id);
    const child = state?.child;
    if (!child || child.exitCode !== null || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve({ success: false, error: 'The application is not running or no longer accepts terminal input.' });
    }
    const input = String(inputText ?? '');
    if (input.length > 16384) return Promise.resolve({ success: false, error: 'Terminal input is limited to 16 KB.' });
    return new Promise(resolve => {
      try {
        child.stdin.write(`${input}\n`, 'utf8', error => {
          if (error) return resolve({ success: false, error: `Could not write to process stdin: ${error.message}` });
          this._appendLog(id, 'input', `> ${input}`, state.onLog);
          resolve({ success: true });
        });
      } catch (error) {
        resolve({ success: false, error: `Could not write to process stdin: ${error.message}` });
      }
    });
  }

  getLogs(projectId) { return [...(this.logsBuffer.get(String(projectId)) || [])]; }
  clearLogs(projectId) { this.logsBuffer.set(String(projectId), []); return { success: true }; }

  getStatus(projectId) {
    const state = this.processes.get(String(projectId));
    const running = Boolean(state?.child && state.child.exitCode === null);
    return { running, pid: running ? state.child.pid : null, status: running ? 'running' : (state?.restartTimer ? 'restarting' : (state?.status || 'stopped')) };
  }

  async getAppResourceUsage(projectId) {
    const state = this.processes.get(String(projectId));
    const pid = state?.child?.pid;
    if (!pid || state.child.exitCode !== null) return { success: false, error: 'Application is not running.' };
    try {
      const usage = await pidusage(pid);
      return { success: true, pid, cpu: Number(usage.cpu.toFixed(1)), memoryMB: Number((usage.memory / 1024 / 1024).toFixed(1)), elapsed: usage.elapsed };
    } catch (error) {
      if (/No matching pid|not found/i.test(error.message || '')) return { success: false, error: 'Application process already exited.' };
      return { success: false, error: error.message };
    }
  }

  async cleanupAllProcesses() {
    const results = await Promise.all([...this.processes.keys()].map(projectId => this.stopApp(projectId)));
    return { success: results.every(result => result.success), results };
  }
}

module.exports = ProcessRunner;
