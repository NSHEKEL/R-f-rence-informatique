const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

test('entrypoint installs Promise.finally before application imports', () => {
  assert.match(readFileSync(`${__dirname}/src/main.tsx`, 'utf8'), /^import "core-js\/es\/promise\/finally";/);
});

test('legacy Promise.finally preserves outcomes and awaits cleanup', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    delete Promise.prototype.finally;
    require('core-js/es/promise/finally');
    (async () => {
      let cleaned = false;
      assert.equal(await Promise.resolve(7).finally(() => Promise.resolve().then(() => { cleaned = true; })), 7);
      assert.equal(cleaned, true);
      const original = new Error('original');
      await assert.rejects(Promise.reject(original).finally(() => {}), error => error === original);
      await assert.rejects(Promise.resolve(7).finally(() => { throw new Error('cleanup'); }), /cleanup/);
      await assert.rejects(Promise.reject(original).finally(() => Promise.reject(new Error('cleanup rejection'))), /cleanup rejection/);
      assert.equal(await Promise.resolve(7).finally(null), 7);
      console.log('LEGACY_PROMISE_FINALLY_OK');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: __dirname, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /LEGACY_PROMISE_FINALLY_OK/);
});

test('compatible native Promise.finally is preserved', () => {
  const native = Promise.prototype.finally;
  require('core-js/es/promise/finally');
  assert.equal(Promise.prototype.finally, native);
});
