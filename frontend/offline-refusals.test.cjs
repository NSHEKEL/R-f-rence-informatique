const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function render(overrides) {
  const output = {};
  const network = { online: true, serverReachable: true, workstationStatus: '', pendingCount: 0, justReconnected: false, syncErrors: [], rejected: [], journal: { pending: [] }, ...overrides };
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/components/NetworkBanner.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports: output, require: path => path === 'react/jsx-runtime' ? require(path) : path === '../context/NetworkContext' ? { useNetwork: () => network } : { CloudOff: () => null, RefreshCw: () => null, Wifi: () => null, X: () => null },
  });
  return renderToStaticMarkup(React.createElement(output.default));
}

test('another till warns online without blocking; offline keeps the original workstation and stable code', () => {
  for (const online of [true, false]) {
    const html = render({ online, journal: { pending: [], issue: { code: 'till_other_workstation', message: 'Vente hors ligne impossible ici', reason: 'Votre caisse est ouverte sur PC-SERVEUR.' } } });
    assert.match(html, /data-code="till_other_workstation"/);
    assert.match(html, /PC-SERVEUR/);
    assert.equal(html.includes('Les ventes en ligne restent possibles'), online);
    assert.doesNotMatch(html, /disabled=/);
  }
});

test('security, authorization and reconciliation classes retain merchant messages and technical reasons', () => {
  for (const code of ['till_workstation_unverified', 'provisional_till_unreconciled', 'offline_authorization_expired', 'offline_authorization_revoked', 'workstation_not_authorized', 'sync_conflict', 'security_refusal']) {
    const html = render({ journal: { issue: { code, message: 'Message commerçant', reason: 'Raison technique' }, pending: [{ id: 'event', reference: 'RECU-1', state: 'conflict', code, message: 'Rapprochement nécessaire', reason: 'Original conservé' }] } });
    assert.match(html, new RegExp(`data-code="${code}"`));
    assert.match(html, /Message commerçant/);
    assert.match(html, /Raison technique/);
    assert.match(html, /Original conservé/);
    assert.doesNotMatch(html, /Synchronisations refusées/);
  }
});

test('healthy empty queue has no refusal; older unclassified conflicts remain readable', () => {
  assert.doesNotMatch(render({}), /role="status"/);
  const html = render({ journal: { pending: [{ id: 'old', reference: 'ANCIEN', state: 'conflict', reason: 'Ancien conflit sans code' }] } });
  assert.match(html, /Ancien conflit sans code/);
  assert.match(html, /original reste conservé/);
});

test('desktop errors preserve the broker code and technical reason without parsing translated text', async () => {
  const output = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/desktopOffline.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: output, AbortSignal,
    window: { location: { hostname: 'localhost', origin: 'http://localhost' } },
    localStorage: { getItem() {}, setItem() {} },
    fetch: async path => path.endsWith('/bootstrap') ? { ok: true, status: 200, json: async () => ({ supported: true, nonce: 'test', locked: false }) } : {
      ok: false, status: 409, json: async () => ({ detail: 'Message traduit', code: 'till_other_workstation', reason: 'Poste PC-SERVEUR' }),
    },
  });
  await output.initializeDesktopOffline();
  await assert.rejects(output.desktopOffline.command('sale'), error => {
    assert.equal(error.message, 'Message traduit');
    assert.equal(error.response.data.code, 'till_other_workstation');
    assert.equal(error.response.data.reason, 'Poste PC-SERVEUR');
    return true;
  });
});

test('an online till read immediately publishes ownership warnings, without repeated events or an opening request', async () => {
  const output = {}, events = [], actions = [];
  let issue = { code: 'till_other_workstation', message: 'Vente hors ligne impossible', reason: 'Poste serveur' };
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/desktopOffline.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: output, AbortSignal, Event,
    window: { location: { hostname: 'localhost', origin: 'http://localhost' }, dispatchEvent: event => events.push(event.type) },
    localStorage: { getItem() {}, setItem() {} },
    fetch: async (path, options) => {
      if (path.endsWith('/bootstrap')) return { ok: true, status: 200, json: async () => ({ supported: true, nonce: 'test', locked: false }) };
      actions.push(JSON.parse(options.body).action);
      return { ok: true, status: 200, json: async () => ({ cached: true, issue }) };
    },
  });
  await output.initializeDesktopOffline();
  await output.desktopOffline.command('remember', { path: '/cash-sessions/current' });
  assert.equal(output.desktopOffline.state().issue.code, 'till_other_workstation');
  await output.desktopOffline.command('remember', { path: '/cash-sessions/current' });
  assert.deepEqual(events, ['ri:queue']);
  issue = null;
  await output.desktopOffline.command('remember', { path: '/cash-sessions/current' });
  assert.equal(output.desktopOffline.state().issue, null);
  assert.deepEqual(events, ['ri:queue', 'ri:queue']);
  assert.deepEqual(actions, ['remember', 'remember', 'remember']);
});
