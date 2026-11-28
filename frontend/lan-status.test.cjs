const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const compile = file => ts.transpileModule(fs.readFileSync(`${__dirname}/src/${file}`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('desktop refreshes are single-flight and a reply before logout cannot restore the old state', async () => {
  const reply = deferred(), calls = [], output = {}, storage = new Map([['ri_server_url', 'http://192.168.1.20:8000']]);
  const snapshot = { online: true, locked: false, pending: [], last_synced: null };
  const localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) };
  vm.runInNewContext(compile('lib/desktopOffline.ts'), {
    exports: output, localStorage, AbortSignal, Event, CustomEvent: class extends Event { constructor(type, init) { super(type); this.detail = init.detail; } },
    window: { location: { hostname: 'localhost', origin: 'http://localhost:8000' }, dispatchEvent() {} },
    fetch: async (url, config) => {
      if (url.endsWith('/bootstrap')) return { ok: true, json: async () => ({ supported: true, nonce: 'nonce', device_id: 'device' }) };
      const action = JSON.parse(config.body).action;
      calls.push(action);
      if (calls.length === 1) return reply.promise;
      return { ok: true, json: async () => action === 'logout' ? { locked: true } : { ...snapshot, online: false, locked: true } };
    },
  });
  await output.initializeDesktopOffline();
  const first = output.desktopOffline.refresh(true), second = output.desktopOffline.refresh(true);
  assert.deepEqual(calls, ['sync']);
  await output.desktopOffline.command('logout');
  await output.desktopOffline.refresh();
  reply.resolve({ ok: true, json: async () => snapshot });
  await Promise.all([first, second]);
  assert.equal(output.desktopOffline.state().locked, true);
  assert.equal(output.desktopOffline.state().online, false);
});

test('NetworkProvider projects only broker status on desktop, including locked/error states and immediate revocation', async () => {
  let cursor = 0, value, fail = false, calls = 0;
  const states = [], effects = [], handlers = {}, output = {}, removed = [];
  let snapshot = { online: true, server_reachable: true, locked: true, pending: [], last_synced: null };
  const react = {
    createContext: () => ({ Provider: 'provider' }), useContext() {}, useCallback: fn => fn,
    useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next; }]; },
    useRef(initial) { const index = cursor++; return states[index] ??= { current: initial }; },
    useEffect: fn => effects.push(fn),
  };
  let rawProbes = 0;
  const offline = { pendingSales: () => [], pendingProducts: () => [], rejectedSales: () => [], flushPendingSales: async () => ({ synced: 0 }), flushPendingProducts: async () => ({ synced: 0 }) };
  vm.runInNewContext(compile('context/NetworkContext.tsx'), {
    exports: output, Event, localStorage: { getItem: () => null, removeItem: key => removed.push(key) },
    window: { dispatchEvent: event => handlers[event.type]?.(), setTimeout() {}, setInterval() {}, clearInterval() {}, addEventListener: (name, fn) => { handlers[name] = fn; }, removeEventListener() {} },
    require: path => path === 'react' ? react : path === 'react/jsx-runtime' ? { jsx: (_type, props) => { value = props.value; } }
      : path === 'axios' ? { __esModule: true, default: { get: async () => { rawProbes++; throw Error('must not probe'); } } }
      : path === '../api/client' ? { getServerUrl: () => 'http://lan', default: {} }
      : path === '../lib/desktopOffline' ? { desktopOffline: { available: () => true, state: () => snapshot, refresh: async () => { calls++; if (fail) throw Error('local bridge unavailable'); return snapshot; } } }
      : path === '../lib/authCache' ? { clearAuthCache() {} } : offline,
  });
  const render = () => { cursor = 0; output.NetworkProvider({ children: null }); return value; };
  render();
  await Promise.all([value.refresh(), value.refresh()]);
  render();
  assert.equal(calls, 1);
  assert.equal(value.online, true);
  assert.equal(rawProbes, 0);
  fail = true;
  await value.refresh(); render();
  assert.equal(value.online, true);
  assert.equal(rawProbes, 0);
  fail = false;
  snapshot = { ...snapshot, online: false, server_reachable: true, revoked: true };
  await value.refresh(); render();
  assert.equal(value.online, false);
  assert.equal(value.serverReachable, true);
  assert.ok(removed.includes('ri_token'));
});

test('checkout retains client_id and cart when the local fallback temporarily cannot write', async () => {
  const source = ts.createSourceFile('NouvelleVente.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let checkout;
  function walk(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(source); ts.forEachChild(node, walk); }
  walk(source);
  const calls = [], receipts = [];
  let attempts = 0, resets = 0;
  const context = vm.createContext({ saving: false, cart: [{ product: { id: 1 }, quantity: 1 }], payment: 'Espèces', gift: false, checkoutId: { current: '' },
    newClientId: () => 'stable-client-id', setSaving() {}, setError() {}, session: { id: 7 }, customer: null, priceMode: 'detail', note: '', discount: 0, paidAmount: 100, legs: {}, user: { name: 'Cashier' },
    linePrice: () => 100, priceWillBeSaved: () => false, api: { post: async (_path, payload) => { calls.push(payload.client_id); throw Error('response lost'); } },
    desktopOffline: { available: () => true, state: () => ({ online: true, journal_session: false }), sale: async payload => { if (++attempts === 1) throw Error('423 checking rights'); return { client_id: payload.client_id }; } },
    axios: { isAxiosError: () => false }, offlineSale: () => ({}), finishSale: receipt => receipts.push(receipt), resetCart: () => { resets++; }, loadProducts() {}, loadSession() {},
  });
  vm.runInContext(ts.transpileModule(checkout, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  await vm.runInContext('checkout()', context);
  assert.equal(resets, 0);
  assert.equal(context.checkoutId.current, 'stable-client-id');
  await vm.runInContext('checkout()', context);
  assert.deepEqual(calls, ['stable-client-id', 'stable-client-id']);
  assert.equal(receipts.length, 1);
  assert.equal(resets, 1);
});
