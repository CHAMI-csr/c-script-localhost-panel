'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const NvidiaNimClient = require('../src/nvidiaNimClient');

test('validates NVIDIA credentials, model IDs, and prompt before making a request', async () => {
  const client = new NvidiaNimClient();
  assert.match((await client.complete({ prompt: 'help' })).error, /API key/i);
  assert.match((await client.complete({ apiKey: 'nvapi-test', model: '../bad model', prompt: 'help' })).error, /model ID/i);
  assert.match((await client.complete({ apiKey: 'nvapi-test', model: 'meta/model', prompt: '' })).error, /question/i);
});

test('sends a non-streaming, preview-only developer request to NVIDIA NIM', async t => {
  const original = https.request;
  let capturedOptions;
  let capturedBody = '';
  t.after(() => { https.request = original; });
  https.request = (options, callback) => {
    capturedOptions = options;
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = body => {
      capturedBody = body;
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = () => {};
      callback(response);
      response.emit('data', JSON.stringify({ model: 'meta/test-model', choices: [{ message: { content: '```sql\nSELECT 1;\n```' } }], usage: { total_tokens: 12 } }));
      response.emit('end');
    };
    return request;
  };

  const result = await new NvidiaNimClient().complete({ apiKey: 'nvapi-secret', model: 'meta/test-model', mode: 'sql', prompt: 'Write a health query', context: 'MariaDB' });
  assert.equal(result.success, true);
  assert.match(result.content, /SELECT 1/);
  assert.equal(capturedOptions.hostname, 'integrate.api.nvidia.com');
  assert.equal(capturedOptions.headers.Authorization, 'Bearer nvapi-secret');
  const payload = JSON.parse(capturedBody);
  assert.equal(payload.stream, false);
  assert.match(payload.messages[0].content, /requires explicit user confirmation/i);
  assert.match(payload.messages[1].content, /MariaDB/);
});

test('AI key stays in secure main-process storage and renderer requires SQL preview confirmation', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(main, /secureSecretStore\.set\('nvidiaNimApiKey'/);
  assert.match(main, /secureSecretStore\?\.get\('nvidiaNimApiKey'/);
  assert.doesNotMatch(preload, /nvidiaNimApiKey/);
  assert.match(renderer, /Preview AI-generated SQL/);
  assert.match(renderer, /Confirm and insert into SQL editor/);
  assert.match(renderer, /It has not been executed/);
  assert.match(renderer, /What it can do/);
  assert.match(renderer, /How it works/);
});
