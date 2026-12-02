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
  }, { performance, document: { getElementById: () => ({ cloneNode: () => ({ style: { removeProperty() {} }, querySelectorAll: () => [
    { complete: false, src: 'http://slow-server/logo', decode: () => assert.fail('must not wait for remote logo') },
    { complete: true, src: 'data:image/png;base64,cached', decode: async () => {} },
  ], remove() {} }) }), body: { appendChild() {} } } });
  const confirmed = performance.now();
  receipt.default({ sale: { id: 22, reference: 'SLOW' }, company: { logo: 'data:image/png;base64,cached' }, config: { width: '80mm', printer_name: 'TEST' }, kick: [], onPrinted() {}, onDone() {} });
  effects.forEach(fn => fn()); await flush();
  assert.equal(commands.length, 1); assert.ok(commands[0] - confirmed < 50);
  console.log(`POS_SLOW_SERVER_PRINT_OK remote_logo_stalled=true confirmation_to_print_call_ms=${(commands[0] - confirmed).toFixed(1)} server_round_trips=0`);
});

test('immediate provisional receipt frees the POS while the server is five seconds slow', async () => {
  const { checkoutHarness } = require('./receipt-queue-harness.cjs');
  const app = checkoutHarness();
  const latency = await app.click();
  assert.equal(app.native.length, 1); assert.equal(app.context.cart.length, 0);
  let confirmed = false;
  const sending = app.queue.drain(async () => { await new Promise(resolve => setTimeout(resolve, 5000)); confirmed = true; return { id: 1, reference: 'VNT-1' }; });
  assert.equal(confirmed, false);
  app.context.cart = [{ product: { id: 2 }, quantity: 3 }];
  await sending; await app.printPending();
  assert.equal(app.native.length, 1);
  assert.equal(app.context.cart[0].product.id, 2);
  assert.ok(latency >= 0 && latency < 50);
  console.log(`POS_IMMEDIATE_PRINT_OK server_ms=5000 click_to_print_call_ms=${latency.toFixed(2)} prints=1 late_confirmation_preserves_next_cart=true`);
});

test('a missing confirmed till cannot persist or print any provisional receipt', async () => {
  const { checkoutHarness } = require('./receipt-queue-harness.cjs');
  const app = checkoutHarness({ session: null });
  await app.click();
  assert.equal((await app.queue.entries()).length, 0); assert.equal(app.native.length, 0);
  assert.equal(app.context.cart.length, 1);
  assert.match(source, /disabled=\{saving \|\| !session \|\| cart.length === 0\}/);
});

test('normal lookup stays near one LAN round trip while validation prints independently of that transport', async () => {
  const { checkoutHarness } = require('./receipt-queue-harness.cjs');
  const helper = requests({ get: async () => { await new Promise(resolve => setTimeout(resolve, 100)); return { data: { id: 1 } }; } }, { setTimeout: () => assert.fail('normal lookup must not delay') });
  const start = performance.now(); await helper.lookupPosCode('NORMAL'); const scanMs = performance.now() - start;
  const app = checkoutHarness(), printMs = await app.click();
  assert.ok(scanMs >= 95 && scanMs < 500); assert.ok(printMs >= 0 && printMs < 50);
  console.log(`POS_NORMAL_LATENCY_OK simulated_lan_ms=100 scan_ms=${scanMs.toFixed(2)} click_to_print_call_ms=${printMs.toFixed(2)}`);
});
