const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');

test('mobile login cannot stay busy forever: timeout plus one automatic retry', () => {
  const mobile = readFileSync(`${__dirname}/src/pages/Mobile.tsx`, 'utf8');
  assert.match(mobile, /timeout: 30000/);
  assert.match(mobile, /ECONNABORTED/);
  const posts = mobile.match(/api\.post<Session>\("\/login"/g) || [];
  assert.equal(posts.length, 2, 'the login request must be attempted twice at most');
});

test('caisse offers expense creation wired to the accounting endpoint', () => {
  const caisse = readFileSync(`${__dirname}/src/pages/Caisse.tsx`, 'utf8');
  assert.match(caisse, /actions=\{today \? \["expense_create", "correction_in", "correction_out", "transfer_create"\] : \["expense_create"\]\}/);
  const operations = readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8');
  assert.match(operations, /expense_create: "\/accounting\/expenses"/);
});
