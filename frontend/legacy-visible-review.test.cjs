const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;

test('browser legacy pending and rejected originals remain visible without offline login or automatic replay', async () => {
  for (const count of [0, 1]) {
    const original = JSON.stringify(count ? [{ payload: { client_id: 'original' }, snapshot: { reference: 'LEGACY-ORIGINAL', total: 1250 }, reason: 'Check original' }] : []);
    const storage = new Map([['ri_pending_sales', original], ['ri_rejected_sales', original]]);
    const offline = {}, banner = {};
    const desktopOffline = { writesEnabled: false, available: () => true };
    vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/offline.ts`, 'utf8')), {
      exports: offline, localStorage: { getItem: key => storage.get(key) ?? null, setItem() { assert.fail('Original must not change'); } },
      require: name => name.endsWith('desktopOffline') ? { desktopOffline } : { default: { post() { assert.fail('Never replay unsigned legacy'); } } },
    });
    await offline.flushPendingSales();
    vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/components/NetworkBanner.tsx`, 'utf8')), {
      exports: banner, require: name => name === 'react/jsx-runtime' ? require(name) : name.endsWith('desktopOffline') ? { desktopOffline }
        : name.endsWith('offline') ? offline : name.includes('NetworkContext') ? { useNetwork: () => ({ pendingCount: 0, syncErrors: [], journal: { locked: true, to_review: [] } }) } : {},
    });
    const html = renderToStaticMarkup(React.createElement(banner.default));
    if (count) {
      assert.match(html, /LEGACY-ORIGINAL/);
      assert.match(html, /1250/);
      assert.match(html, /Aucun envoi automatique/);
    } else assert.doesNotMatch(html, /ancien\(s\) ticket/);
    assert.equal(storage.get('ri_pending_sales'), original);
    assert.equal(storage.get('ri_rejected_sales'), original);
  }
});
