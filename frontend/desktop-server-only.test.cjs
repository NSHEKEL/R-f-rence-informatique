const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const helper = {};
vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/serverCheckout.ts`, 'utf8')), { exports: helper, Error });
function storage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key), values };
}
const payload = { client_id: 'original', payment_method: 'Crédit', items: [{ product_id: 1, quantity: 1 }], cash_session_id: 42 };

test('lost response survives reload and changed payment; only the exact server request is replayed once', async () => {
  const disk = storage(), received = new Map();
  let calls = 0;
  const post = async body => {
    calls++;
    if (received.has(body.client_id)) assert.equal(JSON.stringify(body), received.get(body.client_id));
    received.set(body.client_id, JSON.stringify(body));
    if (calls === 1) throw Error('response lost after commit');
    return { reference: 'SERVER' };
  };
  await assert.rejects(helper.createServerCheckout(disk, 'shop:cashier').send(payload, post));
  const restarted = helper.createServerCheckout(disk, 'shop:cashier');
  assert.equal(restarted.hasPending(), true);
  const result = await restarted.send({ ...payload, client_id: 'different', payment_method: 'Espèces' }, post);
  assert.equal(result.reference, 'SERVER');
  assert.equal(received.size, 1);
  assert.equal(restarted.hasPending(), false);
});

test('empty cart, full disk and corrupt attempt fail closed; server errors keep the original', async () => {
  const disk = storage(), checkout = helper.createServerCheckout(disk, 'shop:cashier');
  let posts = 0;
  const post = async () => { posts++; return {}; };
  await assert.rejects(checkout.send(undefined, post), /vide/);
  await assert.rejects(helper.createServerCheckout({ ...disk, setItem() { throw Error('full'); } }, 'shop:cashier').send(payload, post));
  assert.equal(posts, 0);
  await assert.rejects(checkout.send(payload, async () => { throw { response: { status: 500 } }; }));
  assert.equal(checkout.hasPending(), true);
  disk.setItem([...disk.values.keys()][0], 'corrupt');
  await assert.rejects(checkout.send(payload, post));
  assert.equal(posts, 0);
  assert.equal(helper.createServerCheckout(disk, 'other-user').hasPending(), false);
});

test('a definite validation refusal permits correction without issuing any receipt', async () => {
  const checkout = helper.createServerCheckout(storage(), 'shop:cashier');
  await assert.rejects(checkout.send(payload, async () => { throw { response: { status: 422 } }; }, { restore() {} }));
  assert.equal(checkout.hasPending(), false);
});

test('a definitive 409 packaging refusal frees the original so the corrected cart is sent', async () => {
  const checkout = helper.createServerCheckout(storage(), 'shop:cashier');
  await assert.rejects(checkout.send(payload, async () => { throw { response: { status: 409, data: { detail: 'Conditionnement modifié' } } }; }, { restore() {} }));
  assert.equal(checkout.hasPending(), false);
  const corrected = { ...payload, items: [{ product_id: 1, quantity: 2 }] };
  await checkout.send(corrected, async body => { assert.equal(JSON.stringify(body), JSON.stringify(corrected)); return {}; });
});

test('authentication refusals after a lost response preserve the original for replay after login', async () => {
  for (const status of [401, 403]) {
    const checkout = helper.createServerCheckout(storage(), 'shop:cashier');
    await assert.rejects(checkout.send(payload, async () => { throw Error('response lost'); }));
    await assert.rejects(checkout.send(undefined, async () => { throw { response: { status } }; }));
    assert.equal(checkout.hasPending(), true);
    await checkout.send({ ...payload, client_id: 'changed' }, async body => { assert.equal(body.client_id, 'original'); return {}; });
  }
});

test('a packaging refusal after reload restores the persisted editable draft before recovery is cleared', async () => {
  const disk = storage(), draft = { cart: [{ product: { id: 1, name: 'Original' }, quantity: 2 }], note: 'Keep this basket' };
  await assert.rejects(helper.createServerCheckout(disk, 'shop:cashier').send(payload, async () => { throw Error('response lost'); }, { draft, restore() {} }));
  const restarted = helper.createServerCheckout(disk, 'shop:cashier');
  let restored = false;
  await assert.rejects(restarted.send(undefined, async () => { throw { response: { status: 409 } }; }, {
    restore(original, saved) {
      assert.equal(restarted.hasPending(), true);
      assert.equal(original.client_id, payload.client_id);
      assert.equal(JSON.stringify(saved), JSON.stringify(draft));
      restored = true;
    },
  }));
  assert.equal(restored, true);
  assert.equal(restarted.hasPending(), false);
});

test('failed cart restoration retains the saved ticket instead of discarding it', async () => {
  const checkout = helper.createServerCheckout(storage(), 'shop:cashier');
  await assert.rejects(checkout.send(payload, async () => { throw { response: { status: 409 } }; }, { restore() { throw Error('cannot restore'); } }), /cannot restore/);
  assert.equal(checkout.hasPending(), true);
});

test('the actual replay handler restores an editable cart after reload and a definitive packaging refusal', async () => {
  const page = ts.createSourceFile('NouvelleVente.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let source;
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'submitServerCheckout') source = node.getText(page); ts.forEachChild(node, visit); }
  visit(page);
  const disk = storage(), checkout = helper.createServerCheckout(disk, 'shop:cashier');
  const saved = { cart: [{ product: { id: 1, name: 'Original' }, quantity: 2 }], customer: null, customerQuery: '', note: 'Original note', discount: 0, payment: 'Espèces', legs: {}, paidAmount: 100, priceMode: 'detail', gift: false };
  await assert.rejects(checkout.send(payload, async () => { throw Error('response lost'); }, { draft: saved, restore() {} }));
  const restored = {};
  const context = vm.createContext({
    axios, serverCheckout: helper.createServerCheckout(disk, 'shop:cashier'), cart: [], customer: null, customerQuery: '', note: '', discount: 0, payment: 'Mixte', legs: {}, paidAmount: 0, priceMode: 'detail', gift: false,
    api: { post: async () => { throw new axios.AxiosError('packaging', 'ERR_BAD_REQUEST', undefined, undefined, { status: 409, data: { detail: 'Conditionnement modifié' } }); } },
    setCart: value => { restored.cart = value; }, setCustomer() {}, setCustomerQuery() {}, setNote: value => { restored.note = value; }, setDiscount() {}, setPayment: value => { restored.payment = value; }, setLegs() {}, setPaidAmount() {}, setPriceMode() {}, setGift() {},
    checkoutId: { current: '' }, setError() {}, setSaving() {}, setUnconfirmed() {}, apiErrorMessage: detail => detail,
    finishSale() { assert.fail('A refusal must never issue a receipt'); },
  });
  vm.runInContext(compile(source), context);
  await vm.runInContext('submitServerCheckout()', context);
  assert.equal(JSON.stringify(restored.cart), JSON.stringify(saved.cart));
  assert.equal(restored.note, saved.note);
  assert.equal(restored.payment, saved.payment);
  assert.equal(context.checkoutId.current, payload.client_id);
  assert.equal(checkout.hasPending(), false);
});

test('desktop cash and scan always use LAN transport even with an active old journal; no fallback on outage', async () => {
  const commands = [], requests = [], refreshes = [], output = {};
  let down = false;
  const state = { online: false, server_reachable: false, locked: false, journal_session: true, pending: [{ id: 'legacy' }] };
  const transport = { ...axios, create: () => axios.create({ adapter: async config => {
    requests.push(config);
    if (down) throw new axios.AxiosError('down', 'ERR_NETWORK', config);
    return { data: { id: 42 }, status: 200, statusText: 'OK', config, headers: {} };
  } }) };
  vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/api/client.ts`, 'utf8').replaceAll('import.meta.env.VITE_API_URL', 'undefined')), {
    exports: output, URL, Error,
    localStorage: { ...storage(), getItem: key => key === 'ri_server_url' ? 'http://192.168.1.20:8000' : 'token' },
    window: { location: { pathname: '/vente' } },
    require: name => name === 'axios' ? { __esModule: true, default: transport } : { desktopOffline: {
      available: () => true, writesEnabled: false, state: () => state,
      command: async (action, params) => { commands.push(action); return action === 'closure_check' ? { pending: params.cash_session_id === 42 ? state.pending.length : 0 } : undefined; }, refresh: async sync => { refreshes.push(sync); return state; },
    } },
  });
  for (const path of ['/cash-sessions/current', '/products/by-code/SCAN']) assert.equal((await output.default.get(path)).data.id, 42);
  down = true;
  for (const [method, path] of [['get', '/products/by-code/SCAN'], ['get', '/cash-sessions/current'], ['post', '/cash-sessions/open'], ['post', '/sales']]) {
    await assert.rejects(output.default[method](path), /Serveur local indisponible/);
  }
  assert.equal(commands.includes('request'), false);
  assert.equal(requests.every(request => request.baseURL === 'http://192.168.1.20:8000/api'), true);
  assert.equal(refreshes.every(Boolean), true);
  assert.equal(state.pending.length, 1);
  down = false;
  assert.equal((await output.default.post('/cash-sessions/close', { cash_session_id: 43 })).data.id, 42, 'Unrelated journals must not block a clean till');
  const beforeClose = requests.length;
  await assert.rejects(output.default.post('/cash-sessions/close', { cash_session_id: 42 }), /rapprocher/);
  assert.equal(requests.length, beforeClose, 'A closure must never reach the server before the legacy journal is reconciled');
  state.pending = [];
  assert.equal((await output.default.post('/cash-sessions/close', { cash_session_id: 42 })).data.id, 42);
});

test('real checkout keeps its cart on outage and never calls a local receipt path', async () => {
  const page = ts.createSourceFile('NouvelleVente.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = [];
  function visit(node) { if (ts.isFunctionDeclaration(node) && ['checkout', 'submitServerCheckout'].includes(node.name?.text)) functions.push(node.getText(page)); ts.forEachChild(node, visit); }
  visit(page);
  const disk = storage(), receipts = [], errors = [], posted = [];
  let down = true, reset = 0;
  const context = vm.createContext({
    axios, api: { post: async (_, body) => { posted.push(JSON.stringify(body)); if (down) throw new axios.AxiosError('down'); return { data: { reference: 'SERVER' } }; } },
    desktopOffline: { writesEnabled: false, available: () => true }, serverCheckout: helper.createServerCheckout(disk, 'shop:1'),
    saving: false, cart: [{ product: { id: 1 }, quantity: 1 }], gift: false, payment: 'Crédit', legs: {}, total: 100, customerQuery: '',
    checkoutId: { current: '' }, newClientId: () => 'stable', customer: null, session: { id: 42 },
    priceMode: 'detail', note: '', discount: 0, paidAmount: 100, linePrice: () => 100, priceWillBeSaved: () => false,
    setError: message => errors.push(message), setSaving() {}, setUnconfirmed() {},
    finishSale: receipt => receipts.push(receipt), resetCart: () => { reset++; }, loadProducts() {}, loadSession() {},
  });
  vm.runInContext(compile(functions.join('\n')), context);
  await vm.runInContext('checkout()', context);
  assert.equal(reset, 0);
  assert.equal(receipts.length, 0);
  assert.match(errors.at(-1), /panier est conservé/);
  context.payment = 'Espèces'; down = false;
  await vm.runInContext('checkout()', context);
  assert.equal(posted[0], posted[1]);
  assert.equal(receipts[0].reference, 'SERVER');
  assert.equal(reset, 1);
});

test('an unresolved server sale cannot be parked or replaced by a resumed ticket', () => {
  const page = ts.createSourceFile('NouvelleVente.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = [];
  function visit(node) { if (ts.isFunctionDeclaration(node) && ['parkCart', 'resumeCart'].includes(node.name?.text)) functions.push(node.getText(page)); ts.forEachChild(node, visit); }
  visit(page);
  const errors = [], disk = storage(), checkout = helper.createServerCheckout(disk, 'shop:1');
  disk.setItem('ri_server_checkout:' + encodeURIComponent('shop:1'), JSON.stringify(payload));
  const context = vm.createContext({
    saving: false, serverCheckout: checkout, desktopOffline: { writesEnabled: false, available: () => true },
    cart: [{ product: { id: 1 } }], customer: null, customerQuery: '', note: '', discount: 0, payment: 'Espèces', legs: {},
    readParked: () => [], setError: error => errors.push(error), localStorage: { setItem() { assert.fail('Unresolved sale must not be parked'); } },
    resetCart() { assert.fail('Unresolved sale must not lose its cart'); }, setParked() {}, setFlash() {}, PARK_KEY: 'parked', window: { setTimeout() {} },
  });
  vm.runInContext(compile(functions.join('\n')), context);
  vm.runInContext('parkCart(); resumeCart("old")', context);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /ticket original/);
  assert.match(errors[1], /ticket original/);
});
