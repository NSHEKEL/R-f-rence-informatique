const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');

const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const reply = value => ({ ok: true, json: async () => value });
const snapshot = { online: true, server_reachable: true, locked: false, pending: [], last_synced: null };

async function bridge(handler) {
  const output = {}, events = [], calls = [];
  vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/desktopOffline.ts`, 'utf8')), {
    exports: output, AbortSignal, Event, CustomEvent: class extends Event { constructor(type, init) { super(type); this.detail = init.detail; } },
    localStorage: { getItem: () => 'http://192.168.1.20:8000', setItem() {} },
    window: { location: { hostname: 'localhost', origin: 'http://localhost:8000' }, dispatchEvent: event => events.push(event.type) },
    fetch: async (url, config) => {
      if (url.endsWith('/bootstrap')) return reply({ supported: true, nonce: 'test', device_id: 'device' });
      const { action } = JSON.parse(config.body);
      calls.push(action);
      return handler(action);
    },
  });
  await output.initializeDesktopOffline();
  return { desktop: output.desktopOffline, calls, events };
}

test('state reads and durable sale receipts finish while network sync is pending; sync remains single-flight', async () => {
  const network = deferred();
  let durable = false;
  const { desktop, calls, events } = await bridge(action => action === 'sync' ? network.promise : reply(action === 'sale' ? (durable = true, { client_id: 'receipt' }) : snapshot));
  const sync = desktop.refresh(true), same = desktop.refresh(true);
  assert.equal((await desktop.refresh()).online, true);
  assert.equal((await desktop.sale({}, {})).client_id, 'receipt');
  assert.equal(durable, true);
  assert.equal(calls.filter(action => action === 'sync').length, 1);
  assert.ok(events.includes('ri:queue'));
  network.resolve(reply(snapshot));
  await Promise.all([sync, same]);
});

test('a state refresh failure cannot turn an acknowledged durable sale into a failed checkout', async () => {
  const { desktop } = await bridge(action => action === 'sale' ? reply({ client_id: 'persisted' }) : Promise.reject(Error('state unavailable')));
  assert.equal((await desktop.sale({}, {})).client_id, 'persisted');
  await Promise.resolve();
});

test('empty journal state is published while sync is pending and authenticated revocation is read immediately after sync', async () => {
  const network = deferred();
  let current = snapshot;
  const { desktop } = await bridge(action => action === 'sync' ? network.promise : reply(current));
  const pending = desktop.refresh(true);
  assert.equal((await desktop.refresh()).pending.length, 0);
  current = { ...snapshot, online: false, locked: true, revoked: true };
  network.resolve(reply(current));
  assert.equal((await pending).revoked, true);
  assert.equal(desktop.state().locked, true);
});

test('a state read begun before sync completion cannot overwrite the new revoked state', async () => {
  const network = deferred(), stale = deferred();
  let reads = 0;
  const revoked = { ...snapshot, online: false, locked: true, revoked: true };
  const { desktop } = await bridge(action => action === 'sync' ? network.promise : ++reads === 1 ? stale.promise : reply(revoked));
  const reading = desktop.refresh(), syncing = desktop.refresh(true);
  network.resolve(reply(revoked));
  await syncing;
  stale.resolve(reply(snapshot));
  await reading;
  assert.equal(desktop.state().revoked, true);
});

function client({ state = snapshot, local = async () => ({ id: 7 }), refused, desktop = true } = {}) {
  const output = {}, configs = [], commands = [], refreshes = [];
  const transport = { ...axios, create: () => axios.create({ adapter: async config => {
    configs.push(config);
    throw new axios.AxiosError('unanswered', 'ERR_NETWORK', config, undefined, refused ? { status: refused, data: {} } : undefined);
  } }) };
  vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/api/client.ts`, 'utf8').replaceAll('import.meta.env.VITE_API_URL', 'undefined')), {
    exports: output, URL, Error,
    localStorage: { getItem: key => key === 'ri_server_url' ? 'http://192.168.1.20:8000' : 'token', removeItem() {} },
    window: { location: { pathname: '/vente' } },
    require: name => name === 'axios' ? { __esModule: true, default: transport } : { desktopOffline: {
      available: () => desktop, state: () => state,
      command: async (action, params) => { commands.push({ action, ...params }); return local(); },
      refresh: sync => { refreshes.push(sync === true); return new Promise(() => {}); },
    } },
  });
  return { api: output.default, configs, commands, refreshes };
}

test('online scan has an 800 ms budget and returns its cached product without awaiting refresh', async () => {
  const view = client();
  assert.equal((await view.api.get('/products/by-code/SCAN', { headers: { 'X-Easygest-POS': '1' } })).data.id, 7);
  assert.equal(view.configs[0].timeout, 800);
  assert.equal(view.commands[0].action, 'request');
  assert.deepEqual(view.refreshes, [false]);
});

test('failed transport uses the local scan while hysteresis still reports online, without changing status', async () => {
  const state = { ...snapshot, server_reachable: false };
  const view = client({ state });
  assert.equal((await view.api.get('/products/by-code/SCAN', { headers: { 'X-Easygest-POS': '1' } })).data.id, 7);
  assert.equal(view.configs.length, 0);
  assert.equal(state.online, true);
});

test('missing catalogue, local rights refusal and online security refusal never produce a scan success', async () => {
  for (const status of [403, 404, 409, 423]) {
    const error = new Error('local refusal'); error.response = { status };
    const view = client({ local: async () => { throw error; } });
    await assert.rejects(view.api.get('/products/by-code/SCAN'), candidate => candidate.response.status === status);
  }
  for (const refused of [401, 403]) {
    const view = client({ refused });
    await assert.rejects(view.api.get('/products/by-code/SCAN'));
    assert.equal(view.commands.length, 0);
    assert.deepEqual(view.refreshes, [true]);
  }
});

test('a sale timeout is left to durable checkout instead of starting a competing rights probe', async () => {
  const view = client();
  await assert.rejects(view.api.post('/sales', { client_id: 'same-id' }, { timeout: 800 }));
  assert.equal(view.refreshes.length, 0);
  assert.equal(view.commands.length, 0);
});

test('checkout budgets only the desktop action and routes a known unreachable till to the authenticated journal', async () => {
  const file = ts.createSourceFile('NouvelleVente.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let checkout;
  function walk(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(file); ts.forEachChild(node, walk); }
  walk(file);
  for (const [available, reachable, expected] of [[true, true, 800], [false, true, 15000], [true, false, null]]) {
    const calls = [], receipts = [];
    const context = vm.createContext({ saving: false, cart: [{ product: { id: 1 }, quantity: 1 }], payment: 'Espèces', gift: false, checkoutId: { current: 'stable-id' },
      setSaving() {}, setError() {}, session: { id: 42 }, customer: null, priceMode: 'detail', note: '', discount: 0, paidAmount: 100, legs: {}, user: {},
      linePrice: () => 100, priceWillBeSaved: () => false, api: { post: async (_path, payload, options) => { calls.push(options.timeout); return { data: payload }; } },
      desktopOffline: { available: () => available, state: () => ({ ...snapshot, server_reachable: reachable }), sale: async payload => payload },
      axios: { isAxiosError: () => false }, offlineSale: () => ({ total: 100 }), finishSale: receipt => receipts.push(receipt), resetCart() {}, loadProducts() {}, loadSession() {},
    });
    vm.runInContext(compile(checkout), context);
    await vm.runInContext('checkout()', context);
    assert.equal(receipts[0].client_id, 'stable-id');
    assert.deepEqual(calls, expected === null ? [] : [expected]);
  }
});

test('a credit limit refusal later than 800 ms never produces a local receipt', async () => {
  const file = ts.createSourceFile('page.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let checkout;
  function walk(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(file); ts.forEachChild(node, walk); }
  walk(file);
  const receipts = [], errors = []; let locals = 0, resets = 0;
  const context = vm.createContext({ saving: false, cart: [{ product: { id: 1 }, quantity: 1 }], payment: 'Crédit', gift: false, checkoutId: { current: 'credit-id' },
    setSaving() {}, setError: error => errors.push(error), session: { id: 42 }, customer: { id: 1 }, priceMode: 'detail', note: '', discount: 0, paidAmount: 0, legs: {}, user: {},
    linePrice: () => 100, priceWillBeSaved: () => false, api: { post: async (_path, _payload, options) => {
      await new Promise(resolve => setTimeout(resolve, Math.min(options.timeout, 850)));
      throw new axios.AxiosError('credit refusal', 'ERR_BAD_REQUEST', {}, undefined, options.timeout < 850 ? undefined : { status: 400, data: { detail: 'Plafond de crédit dépassé' } });
    } }, desktopOffline: { available: () => true, state: () => snapshot, sale: async payload => { locals++; return payload; } },
    axios, apiErrorMessage: detail => detail, offlineSale: () => ({ total: 100 }), finishSale: receipt => receipts.push(receipt), resetCart() { resets++; }, loadProducts() {}, loadSession() {},
  });
  vm.runInContext(compile(checkout), context);
  await vm.runInContext('checkout()', context);
  assert.equal(locals, 0);
  assert.equal(receipts.length, 0);
  assert.equal(resets, 0);
  assert.match(errors.at(-1), /crédit/);
});

test('product-form barcode requests do not inherit a POS deadline', async () => {
  const view = client({ desktop: true, state: { ...snapshot, locked: true } });
  await assert.rejects(view.api.get('/products/by-code/FORM'));
  assert.equal(view.configs[0].timeout, 0);
});

test('reconciled journal credit reaches its confirmed server till without changing the cash journal', async () => {
  const file = ts.createSourceFile('page.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let checkout;
  function walk(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(file); ts.forEachChild(node, walk); }
  walk(file);
  const journal = { ...snapshot, checking: false, journal_session: true, online_till: { local_id: -17, server_id: 42 } };
  const posts = [], receipts = [], errors = [];
  let locals = 0, resets = 0, failed = false;
  const context = vm.createContext({ saving: false, cart: [{ product: { id: 1 }, quantity: 1 }], payment: 'Crédit', gift: false, checkoutId: { current: 'reconciled-credit' },
    setSaving() {}, setError: error => errors.push(error), session: { id: -17 }, customer: { id: 1 }, priceMode: 'detail', note: '', discount: 0, paidAmount: 0, legs: {}, total: 100, user: {},
    linePrice: () => 100, priceWillBeSaved: () => false, api: { post: async (_path, payload, options) => {
      posts.push({ ...payload, timeout: options.timeout });
      if (failed) throw new axios.AxiosError('no response', 'ERR_NETWORK', {});
      return { data: { ...payload, id: 99 } };
    } }, desktopOffline: { available: () => true, state: () => journal, sale: async () => { locals++; throw Error('credit must not be local'); } },
    axios, apiErrorMessage: detail => detail, offlineSale: () => ({}), finishSale: receipt => receipts.push(receipt), resetCart() { resets++; }, loadProducts() {}, loadSession() {},
  });
  vm.runInContext(compile(checkout), context);
  await vm.runInContext('checkout()', context);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].cash_session_id, 42);
  assert.equal(posts[0].timeout, 15000);
  assert.equal(receipts.length, 1);
  assert.equal(resets, 1);
  assert.equal(journal.journal_session, true);
  assert.equal(context.session.id, -17);
  context.session.id = 42;
  context.payment = 'Mixte'; context.legs = { 'Crédit': 100 };
  await vm.runInContext('checkout()', context);
  assert.equal(posts[1].cash_session_id, 42);
  assert.equal(receipts.length, 2);
  context.session.id = -17;
  for (const blocked of [null, { local_id: -99, server_id: 43 }]) {
    journal.online_till = blocked;
    await vm.runInContext('checkout()', context);
    assert.equal(posts.length, 2);
  }
  journal.online_till = { local_id: -17, server_id: 42 };
  failed = true;
  await vm.runInContext('checkout()', context);
  assert.equal(posts[2].client_id, posts[0].client_id);
  assert.equal(receipts.length, 2);
  assert.equal(resets, 2);
  assert.equal(locals, 0);
  assert.match(errors.at(-1), /crédit non confirmée/);
  for (const state of [{ locked: true }, { checking: true }, { online: false }, { server_reachable: false }]) {
    Object.assign(journal, snapshot, { checking: false }, state);
    await vm.runInContext('checkout()', context);
    assert.equal(posts.length, 3);
    assert.equal(locals, 0);
  }
});
