const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;

test('legacy originals and reconciliation are visible only in Settings, never on seller pages for any account', async () => {
  for (const count of [0, 1]) {
    const original = JSON.stringify(count ? [{ payload: { client_id: 'original' }, snapshot: { reference: 'LEGACY-ORIGINAL', total: 1250 }, reason: 'Check original' }] : []);
    const storage = new Map([['ri_pending_sales', original], ['ri_rejected_sales', original]]);
    const offline = {}, banner = {}, reconciliation = {};
    const desktopOffline = { writesEnabled: false, available: () => true };
    vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/offline.ts`, 'utf8')), {
      exports: offline, localStorage: { getItem: key => storage.get(key) ?? null, setItem() { assert.fail('Original must not change'); } },
      require: name => name.endsWith('desktopOffline') ? { desktopOffline } : { default: { post() { assert.fail('Never replay unsigned legacy'); } } },
    });
    await offline.flushPendingSales();
    const network = { pendingCount: count ? 18 : 0, syncErrors: count ? ['Original retained'] : [], journal: { network_outage: false, pending: [], to_review: count ? [{ id: 'review', reference: 'JOURNAL-ORIGINAL', reason: 'Check original' }] : [] } };
    const dependencies = name => name === 'react/jsx-runtime' ? require(name) : name.endsWith('desktopOffline') ? { desktopOffline }
      : name.endsWith('offline') ? offline : name.includes('NetworkContext') ? { useNetwork: () => network } : {};
    vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/components/NetworkBanner.tsx`, 'utf8')), { exports: banner, require: dependencies });
    vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/components/ReconciliationStatus.tsx`, 'utf8')), { exports: reconciliation, require: dependencies });
    for (const role of ['vendeur', 'admin', 'gerant']) {
      for (const outage of [false, true]) {
        network.journal.network_outage = outage;
        const seller = renderToStaticMarkup(React.createElement(banner.default, { role }));
        assert.doesNotMatch(seller, /ORIGINAL|1250|antérieure|rapprocher|retained|ticket/);
        if (outage) assert.match(seller, /Reconnexion automatique/);
        else assert.equal(seller, '');
      }
    }
    const html = renderToStaticMarkup(React.createElement(reconciliation.default));
    if (count) {
      assert.match(html, /LEGACY-ORIGINAL/);
      assert.match(html, /1250/);
      assert.match(html, /Aucun envoi automatique/);
      assert.match(html, /18 opération/);
      assert.match(html, /JOURNAL-ORIGINAL/);
      assert.match(html, /Original retained/);
    } else assert.doesNotMatch(html, /ancien\(s\) ticket/);
    assert.equal(storage.get('ri_pending_sales'), original);
    assert.equal(storage.get('ri_rejected_sales'), original);
  }
  assert.match(fs.readFileSync(`${__dirname}/src/components/OfflineSettings.tsx`, 'utf8'), /<ReconciliationStatus \/>/);
});
