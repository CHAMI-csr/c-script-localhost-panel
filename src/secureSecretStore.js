'use strict';

const fs = require('fs');
const path = require('path');

/** Stores only encrypted values. Electron safeStorage uses Windows DPAPI on Windows. */
class SecureSecretStore {
  constructor(filePath, safeStorage) {
    this.filePath = filePath;
    this.safeStorage = safeStorage;
  }

  isAvailable() {
    try { return Boolean(this.safeStorage?.isEncryptionAvailable?.()); }
    catch (_) { return false; }
  }

  _read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) { return {}; }
  }

  _write(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch (_) {}
  }

  set(key, value) {
    const secret = String(value || '').trim();
    if (!secret) return this.remove(key);
    if (!this.isAvailable()) return { success: false, error: 'Windows secure encryption is not available.' };
    try {
      const data = this._read();
      data[key] = this.safeStorage.encryptString(secret).toString('base64');
      this._write(data);
      return { success: true, saved: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  get(key) {
    if (!this.isAvailable()) return null;
    try {
      const encoded = this._read()[key];
      if (!encoded || typeof encoded !== 'string') return null;
      return this.safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    } catch (_) { return null; }
  }

  has(key) {
    return Boolean(this.get(key));
  }

  remove(key) {
    try {
      const data = this._read();
      if (!Object.prototype.hasOwnProperty.call(data, key)) return { success: true, saved: false };
      delete data[key];
      this._write(data);
      return { success: true, saved: false };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}

module.exports = SecureSecretStore;
