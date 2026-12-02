const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const source = path => fs.readFileSync(`${__dirname}/src/${path}`, 'utf8');

function authSession(failure) {
  const account = { id: 1, role: 'vendeur' }, states = [], effects = [], handlers = {}, commands = [], output = {};
  const disk = new Map([['ri_token', 'token'], ['ri_auth_cache', JSON.stringify({ token: 'token', user: account, rights: ['vente_nouvelle'] })]]);
  let cursor = 0, value;
  const localStorage = { getItem: key => disk.get(key) ?? null, setItem: (key, value) => disk.set(key, value), removeItem: key => disk.delete(key) };
  const react = { createContext: () => ({ Provider: 'provider' }), useContext() {}, useEffect: fn => effects.push(fn),
    useState(initial) { const i = cursor++; if (!(i in states)) states[i] = initial; return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }]; } };
  vm.runInNewContext(compile(source('context/AuthContext.tsx')), {
    exports: output, localStorage, Event, window: { location: { origin: 'http://localhost' }, dispatchEvent: event => handlers[event.type]?.(), addEventListener: (name, fn) => { handlers[name] = fn; }, removeEventListener() {}, prompt() { assert.fail('No offline preparation'); }, alert() { assert.fail('No offline recovery prompt'); } },
    require: name => name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx: (_type, props) => { value = props.value; } }
      : name === './NetworkContext' ? { useNetwork: () => ({ pollingAllowed: true }) }
      : name === '../api/client' ? { __esModule: true, getServerUrl: () => 'http://lan', default: { get: async path => { if (failure) throw failure; return { data: path === '/auth/me' ? account : { allowed: ['vente_nouvelle'] } }; } } }
      : name === '../lib/authCache' ? { authDenied: e => [401, 403].includes(e.response?.status), clearAuthCache: () => disk.delete('ri_auth_cache'), readAuthCache: () => JSON.parse(disk.get('ri_auth_cache') || 'null'), writeAuthCache() {} }
      : { desktopOffline: { writesEnabled: false, available: () => true, local: () => true, state: () => ({ locked: true, revoked: false }), command: async action => { commands.push(action); if (action !== 'connect') assert.fail(`Unexpected local authentication: ${action}`); }, recoverLocal: async () => {} } },
  });
  const render = () => { cursor = 0; effects.length = 0; output.AuthProvider({ children: null }); return value; };
  render();
  for (const effect of [...effects]) effect();
  return { disk, commands, handlers, render };
}

test('locked or expired local grants never log out a server-only desktop; network, timeout and 5xx preserve account/token/cache', async () => {
  for (const failure of [undefined, new TypeError('network'), { code: 'ECONNABORTED' }, { response: { status: 503 } }]) {
    const app = authSession(failure);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    app.handlers['ri:offline-state']();
    assert.equal(app.disk.get('ri_token'), 'token');
    assert.ok(app.disk.has('ri_auth_cache'));
    assert.equal(app.render().user.id, 1);
    assert.deepEqual(app.commands, ['connect']);
  }
});

test('actual account refusals still clear authentication immediately', async () => {
  for (const status of [401, 403]) {
    const app = authSession({ response: { status } });
    for (let i = 0; i < 12; i++) await Promise.resolve();
    assert.equal(app.disk.has('ri_token'), false);
    assert.equal(app.disk.has('ri_auth_cache'), false);
    assert.equal(app.render().user, null);
  }
});

test('desktop never displays offline preparation/authorization issues; the LAN alert requires a sustained broker outage', () => {
  let network = { online: false, pendingCount: 0, syncErrors: [], journal: { locked: true, issue: { message: 'Hors ligne expiré' }, network_outage: false } };
  const output = {};
  vm.runInNewContext(compile(source('components/NetworkBanner.tsx')), { exports: output,
    require: name => name === 'react/jsx-runtime' ? require(name) : name === '../context/NetworkContext' ? { useNetwork: () => network } : name === '../lib/offline' ? { pendingSales: () => [], rejectedSales: () => [] } : name === '../lib/desktopOffline' ? { desktopOffline: { writesEnabled: false, available: () => true, local: () => true } } : {},
  });
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(output.default)), /Hors ligne|indisponible/);
  network.journal.network_outage = true;
  assert.match(renderToStaticMarkup(React.createElement(output.default)), /Connexion au serveur/);
  network = { ...network, pendingCount: 2, syncErrors: ['Original conservé'] };
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(output.default)), /antérieure|Original conservé/);
});

test('cached broker authentication is never an API adapter; slow LAN budgets are 10s and real denials are logged', async () => {
  const output = {}, commands = [], events = [], removed = [], requests = [];
  let failure;
  let outage = false;
  const transport = { ...axios, create: () => axios.create({ adapter: async config => {
    requests.push(config);
    if (failure) throw new axios.AxiosError('failure', failure === 'timeout' ? 'ECONNABORTED' : 'ERR_BAD_RESPONSE', config, undefined, typeof failure === 'number' ? { status: failure, config, data: { detail: 'Refused' } } : undefined);
    return { data: { id: 1 }, status: 200, statusText: 'OK', config, headers: {} };
  } }) };
  vm.runInNewContext(compile(source('api/client.ts').replaceAll('import.meta.env.VITE_API_URL', 'undefined')), {
    exports: output, URL, Error, Event, localStorage: { getItem: key => key === 'ri_server_url' ? 'http://192.168.1.2' : 'token', removeItem: key => removed.push(key) },
    window: { location: { pathname: '/login' }, dispatchEvent: event => events.push(event.type) },
    require: name => name === 'axios' ? { __esModule: true, default: transport } : { desktopOffline: { writesEnabled: false, available: () => true, state: () => ({ online: false, locked: false, network_outage: outage }), command: async (action, params) => { commands.push({ action, params }); }, refresh: async () => ({}) } },
  });
  for (const path of ['/auth/me', '/permissions/me', '/products/by-code/SCAN']) await output.default.get(path, { headers: { 'X-Easygest-POS': '1' } });
  assert.ok(requests.every(config => config.timeout === (config.url.startsWith('/products/by-code/') ? 1500 : 10000)));
  assert.ok(commands.every(entry => entry.action !== 'request'));
  for (failure of ['network', 'timeout', 503]) {
    await assert.rejects(output.default.get('/auth/me'), error => { if (typeof failure !== 'number') assert.doesNotMatch(error.message, /indisponible/); return true; });
    assert.equal(removed.length, 0);
    assert.equal(events.length, 0);
  }
  outage = true; failure = 'network';
  await assert.rejects(output.default.get('/auth/me'), /Serveur local indisponible/);
  for (failure of [401, 403]) await assert.rejects(output.default.get('/auth/me'));
  assert.equal(events.filter(name => name === 'ri:account-denied').length, 2);
  assert.equal(commands.filter(entry => entry.action === 'network_event' && entry.params.kind === 'disconnect').length, 2);
});

test('desktop cannot add sales, product edits or inventory counts to any local operational queue', async () => {
  const desktopOffline = { writesEnabled: false, available: () => true };
  const load = path => {
    const output = {};
    vm.runInNewContext(compile(source(path)), { exports: output, Error, require: name => name.endsWith('desktopOffline') ? { desktopOffline } : {}, localStorage: { getItem() { assert.fail('No queue read or mutation'); }, setItem() { assert.fail('No queue mutation'); } } });
    return output;
  };
  const queue = load('lib/offline.ts');
  for (const operation of [() => queue.queueSale({}), () => queue.queueProduct({}), () => queue.queueProductEdit({}, {})]) assert.throws(operation, /Aucune opération enregistrée localement/);
  assert.equal(load('components/OfflineBanner.tsx').default({ visible: true }), null);
});

test('desktop inventory counts require a server confirmation, preserve failures and never enqueue locally', async () => {
  const output = {}, requests = [];
  let failure;
  vm.runInNewContext(compile(source('lib/offlineInventory.ts')), { exports: output, Error,
    localStorage: { getItem: key => { assert.equal(key, 'ri_inventory_client'); return 'client'; }, setItem() { assert.fail('No local operation'); } },
    require: name => name === './desktopOffline' ? { desktopOffline: { writesEnabled: false, available: () => true } } : name === '../api/client' ? { __esModule: true, default: { put: async (path, entry, config) => { requests.push({ path, entry, config }); if (failure) throw failure; return { data: { rows: [{ counts: { base: 0 }, note: 'server' }] } }; } } } : {},
  });
  const entry = await output.queueCount(1, 2, { base: 0 }, 'draft');
  assert.equal(entry.counts.base, 0);
  assert.equal(entry.note, 'server');
  assert.equal(requests[0].config.timeout, 10000);
  for (failure of [Error('network'), { response: { status: 503 } }, { response: { status: 409 } }]) await assert.rejects(output.queueCount(1, 2, {}, 'draft'));
});
