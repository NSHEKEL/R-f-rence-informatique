const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

test('server-only desktop sends browser legacy tickets to durable review, never to checkout', async () => {
  for (const failure of [false, true]) {
    const exports = {};
    let imports = 0;
    const code = ts.transpileModule(fs.readFileSync(`${__dirname}/src/lib/offline.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInNewContext(code, { exports, require: name => name.endsWith('desktopOffline') ? { desktopOffline: {
      writesEnabled: false, available: () => true,
      importLegacy: async () => { imports++; if (failure) throw Error('disk unavailable'); },
    } } : { default: { post() { assert.fail('Legacy must not become a new sale'); } } },
    localStorage: { getItem() { assert.fail('Legacy belongs to the review importer'); } } });
    if (failure) await assert.rejects(exports.flushPendingSales(), /disk unavailable/);
    else assert.equal((await exports.flushPendingSales()).synced, 0);
    assert.equal(imports, 1);
  }
});
