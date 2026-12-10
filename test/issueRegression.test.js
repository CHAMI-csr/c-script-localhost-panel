'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MySQLManager = require('../src/mysqlManager');
const NginxInstaller = require('../src/nginxInstaller');
const LiveLogStreamer = require('../src/liveLogStreamer');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cscript-issue-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SQL editor executes DELIMITER procedure scripts without sending client directives to MariaDB', async () => {
  const manager = new MySQLManager();
  const queries = [];
  manager.connection = {
    query: async sql => {
      queries.push(sql);
      if (/^CALL/i.test(sql.trim())) return [[{ country: 'Sri Lanka' }], [{ name: 'country' }]];
      return [{ affectedRows: 0, insertId: 0 }, undefined];
    }
  };
  const script = `DELIMITER //
CREATE PROCEDURE GetCustomersByCountry(IN p_country VARCHAR(40))
BEGIN
  SELECT * FROM customers WHERE country = p_country;
END //
DELIMITER ;
CALL GetCustomersByCountry('Sri Lanka');`;

  const result = await manager.runQuery('shop', script);
  assert.equal(result.success, true);
  assert.deepEqual(result.data, [{ country: 'Sri Lanka' }]);
  assert.equal(queries[0], 'USE `shop`');
  assert.match(queries[1], /^CREATE PROCEDURE/);
  assert.match(queries[1], /WHERE country = p_country;/);
  assert.match(queries[2], /^CALL GetCustomersByCountry/);
  assert.equal(queries.some(query => /DELIMITER/i.test(query)), false);
});

test('repairs existing fallback config to quietly handle automatic favicon requests', t => {
  const root = tempDir(t);
  const confPath = path.join(root, 'nginx.conf');
  fs.writeFileSync(confPath, 'events {}\nhttp {\n server {\n  listen 80 default_server;\n  server_name localhost;\n  location / { return 200 ok; }\n }\n}\n');
  const installer = Object.create(NginxInstaller.prototype);
  installer.confPath = confPath;

  assert.equal(installer.repairDefaultFaviconHandling(), true);
  assert.equal(installer.repairDefaultFaviconHandling(), false);
  const repaired = fs.readFileSync(confPath, 'utf8');
  assert.match(repaired, /location = \/favicon\.ico/);
  assert.match(repaired, /return 204;/);
  assert.equal((repaired.match(/location = \/favicon\.ico/g) || []).length, 1);
});

test('classifies a missing fallback favicon as a notice while preserving real NGINX errors', () => {
  const favicon = '2026/12/10 [error] CreateFile() "C:\\Users\\Test\\nginx/html/favicon.ico" failed (2: The system cannot find the file specified)';
  assert.deepEqual(LiveLogStreamer.classifyLine('NGINX', favicon), { source: 'NGINX Notice', level: 'info' });
  assert.deepEqual(LiveLogStreamer.classifyLine('NGINX', '2026/12/10 [error] bind() failed'), { source: 'NGINX', level: 'error' });
});

test('healthy Smart Repair status is logged as System rather than Application Error', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /if \(report\.summary\) logManager\.log\('System'/);
  assert.doesNotMatch(main, /logManager\.log\('Application Error', `Smart Repair \(\$\{issue\.service\}\)/);
});
