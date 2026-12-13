const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');

test('failover wizard is wired for admins in network settings', () => {
  const settings = readFileSync(`${__dirname}/src/pages/Settings.tsx`, 'utf8');
  assert.match(settings, /import FailoverPanel/);
  assert.match(settings, /user\?\.role === "admin" && <FailoverPanel/);
  const panel = readFileSync(`${__dirname}/src/components/FailoverPanel.tsx`, 'utf8');
  assert.match(panel, /\/network\/failover\/takeover/);
  assert.match(panel, /\/network\/failover\/takeover\/finish/);
  assert.match(panel, /\/network\/failover\/takeover\/from-standby/);
  assert.match(panel, /\/network\/failover\/standby\/config/);
  assert.match(panel, /confirm: confirmWord/);
});

test('api client follows the failover redirect once, never in a loop', () => {
  const client = readFileSync(`${__dirname}/src/api/client.ts`, 'utf8');
  assert.match(client, /\/api\/network\/failover\/moved/);
  assert.match(client, /_failoverRetried/);
  assert.match(client, /server_moved/);
  assert.match(client, /setServerUrl\(target\)/);
  // retry happens only through followFailover and only when the target differs
  assert.match(client, /if \(!target \|\| target === current\) return undefined/);
});
