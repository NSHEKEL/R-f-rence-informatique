const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const { performance } = require('node:perf_hooks');
const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
const source = fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8');
const ast = ts.createSourceFile('pos.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functions = {};
let scanner;
function visit(node) {
  if (ts.isFunctionDeclaration(node)) functions[node.name?.text] = node.getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useScanner') scanner = node.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
function evaluate(code, context) { return vm.runInContext(ts.transpileModule(code, options).outputText, context); }
function library(path, dependencies = {}, extra = {}) {
  const exports = {};
  evaluate(fs.readFileSync(`${__dirname}/src/${path}.tsx`.replace('.tsx', path.includes('components/') ? '.tsx' : '.ts'), 'utf8'), vm.createContext({ exports, require: name => dependencies[name] || {}, ...extra }));
  return exports;
}
const checkoutLibrary = library('lib/serverCheckout');
function requests(api, window) {
  return library('lib/posRequests', { axios: { __esModule: true, default: axios }, '../api/client': { __esModule: true, default: api } }, { window });
}
const flush = () => new Promise(setImmediate);
function manualClock() {
  const timers = new Map(); let next = 0;
  return { timers, setTimeout(fn, ms) { const id = ++next; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); },
    async tick() { const [id, { fn, ms }] = timers.entries().next().value; assert.equal(ms, 5000); timers.delete(id); fn(); await flush(); } };
}
function checkoutContext(api, extra = {}) {
  const disk = new Map(), errors = [], receipts = [], cart = [{ product: { id: 1 }, quantity: 1 }];
  const storage = { getItem: key => disk.get(key) ?? null, setItem: (key, value) => disk.set(key, value), removeItem: key => disk.delete(key) };
  const context = vm.createContext({ axios, api, serverCheckout: checkoutLibrary.createServerCheckout(storage, 'shop:7'),
    serverSending: { current: false }, cart, customer: null, customerQuery: '', note: '', discount: 0, payment: 'Espèces', legs: {}, paidAmount: 100, priceMode: 'detail', gift: false,
    checkoutId: { current: '' }, setError: value => errors.push(value), setSaving() {}, setUnconfirmed() {}, apiErrorMessage: detail => detail,
    finishSale: sale => receipts.push(sale), resetCart: () => cart.splice(0), loadProducts() {}, loadSession() {}, ...extra });
  evaluate(functions.submitServerCheckout, context);
  return { context, disk, errors, receipts, cart, send: payload => { context.payload = payload; return evaluate('submitServerCheckout(payload)', context); } };
}

test('physical scan and focused Enter retry transient failures silently and add exactly once', async () => {
  for (const physical of [true, false]) {
    let calls = 0, added = 0;
    const delays = [], product = { id: 1, name: 'Article', packagings: [] };
    const helper = requests({ get: async () => { if (++calls < 2) throw new axios.AxiosError('lost'); return { data: product }; } }, { setTimeout: (fn, ms) => { delays.push(ms); queueMicrotask(fn); } });
    const context = vm.createContext({ ...helper, saving: false, unconfirmed: false, searching: { current: false }, serverCheckout: { hasPending: () => false },
      query: 'SCAN', scanValue: value => value, products: [], filtered: [], scanCodes: () => [], readPosteSettings: () => ({ scanner_auto_add: true }),
      axios, desktopOffline: { writesEnabled: false }, stockLimit: () => 10, allowNegativeStock: false,
      addToCart: () => { added++; }, setError: message => assert.equal(message, ''), setSelectedLine() {}, setFlash() {}, setProducts() {}, setQuery() {}, window: { setTimeout() {} } });
    evaluate(physical ? `const run = ${scanner};` : `${functions.submitSearch}; const run = submitSearch;`, context);
    await evaluate('run(["SCAN"])', context);
    assert.equal(calls, 2); assert.equal(added, 1); assert.deepEqual(delays, [200]);
  }
});

test('scan retries are bounded, never retry business/auth refusals, and concurrent Enter cannot duplicate a line', async () => {
  for (const status of [undefined, 401, 403, 404, 409]) {
    let calls = 0;
    const helper = requests({ get: async () => { calls++; throw new axios.AxiosError('failure', undefined, undefined, undefined, status ? { status } : undefined); } }, { setTimeout: fn => queueMicrotask(fn) });
    await assert.rejects(helper.lookupPosCode('SCAN'));
    assert.equal(calls, status ? 1 : 2);
  }
  let release, added = 0, calls = 0;
  const context = vm.createContext({ searching: { current: false }, saving: false, serverCheckout: { hasPending: () => false }, query: 'SCAN', scanValue: value => value,
    products: [], filtered: [], lookupPosCode: () => { calls++; return new Promise(resolve => { release = resolve; }); }, setProducts() {}, stockLimit: () => 10,
    allowNegativeStock: false, addToCart: () => { added++; }, setFlash() {}, setQuery() {}, window: { setTimeout() {} } });
  evaluate(functions.submitSearch, context);
  const first = evaluate('submitSearch()', context);
  await evaluate('submitSearch()', context);
  assert.equal(calls, 1); release({ id: 1, name: 'Article' }); await first; assert.equal(added, 1);
});

test('concurrent lookup of the same code shares its request and the short retry budget', async () => {
  let release, calls = 0;
  const helper = requests({ get: async (_url, config) => {
    calls++; assert.equal(config.timeout, 1500);
    await new Promise(resolve => { release = resolve; }); return { data: { id: 1 } };
  } }, { setTimeout: () => assert.fail('successful scan must not delay') });
  const first = helper.lookupPosCode('SCAN'), second = helper.lookupPosCode('SCAN');
  assert.equal(first, second); assert.equal(calls, 1); release(); await first;
});

test('confirmed receipt starts printing without waiting for a stalled remote logo or any settings API', async () => {
  const effects = [], commands = [];
  const runner = library('lib/printJob', {}, { performance, setTimeout, clearTimeout });
  const receipt = library('components/AutomaticReceipt', {
    react: { useEffect: fn => effects.push(fn), useRef: initial => ({ current: initial }), useState: initial => [initial, () => {}], useSyncExternalStore: () => false },
    'react/jsx-runtime': { jsx() {}, jsxs() {} }, '../lib/printJob': runner, './Receipt': { default: () => null },
    '../lib/print': { printReceipt: async () => { commands.push(performance.now()); return true; } },
  }, { document: { getElementById: () => ({ cloneNode: () => ({ style: { removeProperty() {} }, querySelectorAll: () => [
    { complete: false, src: 'http://slow-server/logo', decode: () => assert.fail('must not wait for remote logo') },
    { complete: true, src: 'data:image/png;base64,cached', decode: async () => {} },
  ], remove() {} }) }), body: { appendChild() {} } } });
  const confirmed = performance.now();
  receipt.default({ sale: { id: 22, reference: 'SLOW' }, company: { logo: 'data:image/png;base64,cached' }, config: { width: '80mm', printer_name: 'TEST' }, kick: [], onPrinted() {}, onDone() {} });
  effects.forEach(fn => fn()); await flush();
  assert.equal(commands.length, 1); assert.ok(commands[0] - confirmed < 50);
  console.log(`POS_SLOW_SERVER_PRINT_OK remote_logo_stalled=true confirmation_to_print_call_ms=${(commands[0] - confirmed).toFixed(1)} server_round_trips=0`);
});

test('automatic recovery preserves the cart and exact sale through lost commit responses; confirms and prints only once', async () => {
  const clock = manualClock(), history = [], committed = new Map();
  let calls = 0;
  const app = checkoutContext({ post: async (_, payload) => {
    history.push(JSON.stringify(payload)); calls++;
    if (!committed.has(payload.client_id)) committed.set(payload.client_id, { id: 10, reference: 'SERVER' });
    if (calls < 3) throw new axios.AxiosError('response lost');
    return { data: committed.get(payload.client_id) };
  } });
  const payload = { client_id: 'original', cash_session_id: 42, items: [{ product_id: 1, quantity: 1 }], payment_method: 'Espèces' };
  await app.send(payload);
  assert.equal(app.cart.length, 1); assert.equal(app.receipts.length, 0);
  const cancel = requests({}, clock).startCheckoutRecovery(() => app.send(), () => app.context.serverCheckout.hasPending());
  assert.equal(calls, 1);
  await clock.tick(); assert.equal(app.cart.length, 1); assert.equal(app.receipts.length, 0);
  app.context.payment = 'Crédit';
  await clock.tick();
  assert.equal(new Set(history).size, 1); assert.equal(committed.size, 1); assert.equal(app.receipts.length, 1);
  assert.equal(app.cart.length, 0); assert.equal(app.disk.size, 0); assert.ok(app.errors.every(message => message === ''));
  assert.equal(clock.timers.size, 0); cancel();
  const stop = requests({}, clock).startCheckoutRecovery(async () => assert.fail('cancelled recovery'), () => true);
  stop(); assert.equal(clock.timers.size, 0);
  assert.doesNotMatch(source, /Rejouer le ticket|rejouez le ticket|réessayez pour rejouer/);
});

test('no confirmed till means no checkout, receipt or local fallback, including browser seller sessions', async () => {
  for (const session of [null, { id: 42 }]) {
    let sent = 0;
    const context = vm.createContext({ saving: false, session, desktopOffline: { writesEnabled: false, available: () => false, local: () => false }, serverCheckout: { hasPending: () => false },
      cart: [{ product: { id: 1 }, quantity: 1 }], gift: false, payment: 'Espèces', legs: {}, setSaving() {}, setError() {}, checkoutId: { current: '' }, newClientId: () => 'stable',
      customer: null, priceMode: 'detail', note: '', discount: 0, paidAmount: 100, linePrice: () => 100, priceWillBeSaved: () => false,
      submitServerCheckout: async payload => { sent++; assert.equal(payload.cash_session_id, 42); } });
    evaluate(functions.checkout, context);
    await evaluate('checkout()', context);
    assert.equal(sent, session ? 1 : 0);
  }
  assert.match(source, /disabled=\{saving \|\| !session \|\| cart.length === 0\}/);
});

test('normal scan and sale incur no retry delay or broker wait; confirmed receipt dispatches printing immediately', async () => {
  const commands = [], output = {}, dependencies = { desktopOffline: { writesEnabled: false, available: () => true, local: () => true,
    state: () => ({ locked: false, network_outage: false }), command: action => { commands.push(action); return new Promise(() => {}); } } };
  let confirmedAt, printAt;
  const transport = { ...axios, create: () => axios.create({ adapter: async config => {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (config.url === '/sales') confirmedAt = performance.now();
    return { data: config.url === '/sales' ? { id: 20, reference: 'NORMAL' } : { id: 1 }, status: 200, statusText: 'OK', headers: {}, config };
  } }) };
  evaluate(fs.readFileSync(`${__dirname}/src/api/client.ts`, 'utf8').replaceAll('import.meta.env.VITE_API_URL', 'undefined'), vm.createContext({ exports: output, URL,
    localStorage: { getItem: key => key === 'ri_server_url' ? 'http://shop:8000' : 'token' }, window: {},
    require: name => name === 'axios' ? { __esModule: true, default: transport } : dependencies }));
  const helper = requests(output.default, { setTimeout: () => assert.fail('normal lookup must not delay') });
  const scanStart = performance.now(); await helper.lookupPosCode('SCAN'); const scanMs = performance.now() - scanStart;
  const runner = library('lib/printJob', {}, { performance, setTimeout, clearTimeout });
  const effects = [];
  const receipt = library('components/AutomaticReceipt', {
    react: { useEffect: fn => effects.push(fn), useRef: initial => ({ current: initial }), useState: initial => [initial, () => {}], useSyncExternalStore: () => false },
    'react/jsx-runtime': { jsx() {}, jsxs() {} }, '../lib/printJob': runner, './Receipt': { default: () => null },
    '../lib/print': { printReceipt: async () => { printAt = performance.now(); return true; } },
  }, { document: { getElementById: () => ({ cloneNode: () => ({ style: { removeProperty() {} }, querySelectorAll: () => [], remove() {} }) }), body: { appendChild() {} } } });
  const app = checkoutContext(output.default, { automaticReceipt: () => true, readPosteSettings: () => ({}), printing: { receipt: { printer_name: 'TEST' } },
    setFlash() {}, window: { setTimeout() {} }, searchRef: { current: null },
    setAutomaticTickets: update => {
      const [sale] = update([]);
      receipt.default({ sale, company: null, config: { width: 80 }, kick: [], onPrinted() {}, onDone() {} });
      effects.forEach(fn => fn());
    }, finishSale: undefined });
  evaluate(functions.finishSale, app.context);
  const start = performance.now(); await app.send({ client_id: 'normal', cash_session_id: 42, items: [{ product_id: 1, quantity: 1 }] });
  await flush();
  const saleMs = confirmedAt - start, printMs = printAt - confirmedAt;
  assert.ok(scanMs >= 95 && scanMs < 500); assert.ok(saleMs >= 95 && saleMs < 500);
  assert.ok(printMs >= 0 && printMs < 50); assert.deepEqual(commands, []);
  console.log(`POS_NORMAL_LATENCY_OK simulated_lan_ms=100 scan_ms=${scanMs.toFixed(1)} validation_ms=${saleMs.toFixed(1)} confirmation_to_print_call_ms=${printMs.toFixed(1)} broker_wait=false`);
});
