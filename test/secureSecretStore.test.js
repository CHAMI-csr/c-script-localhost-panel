'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SecureSecretStore = require('../src/secureSecretStore');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'secrets.json');
}

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: value => Buffer.from(`protected:${Buffer.from(value).toString('base64')}`),
    decryptString: value => Buffer.from(String(value).replace(/^protected:/, ''), 'base64').toString()
  };
}

test('stores and restores an encrypted ngrok token without writing plaintext', t => {
  const file = tempFile(t);
  const store = new SecureSecretStore(file, fakeSafeStorage());
  const token = '2abc_secret_ngrok_token';
  assert.deepEqual(store.set('ngrokAuthToken', token), { success: true, saved: true });
  assert.equal(store.get('ngrokAuthToken'), token);
  assert.equal(store.has('ngrokAuthToken'), true);
  assert.equal(fs.readFileSync(file, 'utf8').includes(token), false);
  assert.deepEqual(store.remove('ngrokAuthToken'), { success: true, saved: false });
  assert.equal(store.get('ngrokAuthToken'), null);
});

test('never falls back to plaintext when secure encryption is unavailable', t => {
  const file = tempFile(t);
  const store = new SecureSecretStore(file, fakeSafeStorage(false));
  const result = store.set('ngrokAuthToken', 'do-not-write-this-token');
  assert.equal(result.success, false);
  assert.match(result.error, /secure encryption/i);
  assert.equal(fs.existsSync(file), false);
});

test('ngrok tunnel IPC saves an entered token and reuses the encrypted saved token', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = main.match(/ipcMain\.handle\('tunnel:start',[\s\S]*?\n\}\);/)[0];
  assert.match(handler, /secureSecretStore\?\.set\('ngrokAuthToken', tokenToRemember\)/);
  assert.match(handler, /res\.success && tokenToRemember/);
  assert.match(handler, /secureSecretStore\?\.get\('ngrokAuthToken'\)/);
  assert.match(main, /new SecureSecretStore\([^\n]+safeStorage\)/);
});
