const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const compile = text => ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const helper = {};
vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/serverCheckout.ts`, 'utf8')), { exports: helper });
const page = ts.createSourceFile('page.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler;
function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'submitServerCheckout') handler = node.getText(page); ts.forEachChild(node, visit); }
visit(page);
function setup(overrides = {}) {
  const values = new Map(), restored = {}, errors = [];
  const storage = { getItem: key => values.get(key) ?? null, setItem(key, value) { if (value.length > 5 * 1024 * 1024) throw Error('quota'); values.set(key, value); }, removeItem: key => values.delete(key) };
  const context = vm.createContext({
    axios, serverCheckout: helper.createServerCheckout(storage, 'shop:1'), cart: [], customer: null, customerQuery: '', note: '', discount: 0, payment: 'Espèces', legs: {}, paidAmount: 0, priceMode: 'detail', gift: false,
    setCart: value => { restored.cart = value; }, setCustomer: value => { restored.customer = value; }, setCustomerQuery: value => { restored.customerQuery = value; }, setNote() {}, setDiscount() {}, setPayment() {}, setLegs() {}, setPaidAmount() {}, setPriceMode() {}, setGift() {},
    serverSending: { current: false }, checkoutId: { current: '' }, setError: value => errors.push(value), setSaving() {}, setUnconfirmed() {}, apiErrorMessage: detail => detail, finishSale() {}, resetCart() {}, loadProducts() {}, loadSession() {}, ...overrides,
  });
  vm.runInContext(compile(handler), context);
  return { context, values, restored, errors, send: payload => { context.payload = payload; return vm.runInContext('submitServerCheckout(payload)', context); } };
}

test('three large photos do not exceed ticket storage quota; exact payload survives lost response and retry', async () => {
  const image = 'x'.repeat(1024 * 1024), requests = [];
  let down = true;
  const cart = [1, 2, 3].map(id => ({ product: { id, image }, sourceProduct: { id, image }, quantity: 0.5 }));
  const app = setup({ cart, api: { post: async (_, body) => { requests.push(JSON.stringify(body)); if (down) throw Error('lost'); return { data: {} }; } } });
  const payload = { client_id: 'original', items: cart.map(line => ({ product_id: line.product.id, quantity: line.quantity })) };
  await app.send(payload);
  assert.equal(requests.length, 1);
  const saved = JSON.parse([...app.values.values()][0]);
  assert.equal(saved.draft.cart[0].product.image, '');
  assert.equal(saved.draft.cart[0].sourceProduct.image, '');
  assert.equal(cart[0].product.image.length, 1024 * 1024);
  down = false;
  await app.send({ ...payload, client_id: 'changed' });
  assert.equal(requests[0], requests[1]);
  assert.equal(app.values.size, 0);
});

test('old refused tickets restore existing or deleted customers; transport failure preserves recovery', async () => {
  for (const outcome of ['found', 'deleted', 'network', 'none']) {
    const gets = [], customer = { id: 7, name: 'Original customer' };
    const app = setup({ withPackaging: product => product, api: {
      post: async () => { throw new axios.AxiosError('refused', 'ERR_BAD_REQUEST', undefined, undefined, { status: 409, data: { detail: 'Packaging changed' } }); },
      get: async path => {
        gets.push(path);
        if (path === '/products/pos') return { data: [{ id: 1 }] };
        assert.equal(path, '/customers/7');
        if (outcome === 'deleted') throw new axios.AxiosError('deleted', 'ERR_BAD_REQUEST', undefined, undefined, { status: 404 });
        if (outcome === 'network') throw new axios.AxiosError('network');
        return { data: customer };
      },
    } });
    app.values.set('ri_server_checkout:' + encodeURIComponent('shop:1'), JSON.stringify({ client_id: 'original', items: [{ product_id: 1, quantity: 0.5 }], customer_id: outcome === 'none' ? null : 7 }));
    await app.send();
    assert.equal(app.context.serverCheckout.hasPending(), outcome === 'network');
    if (outcome !== 'network') {
      assert.equal(app.restored.cart[0].quantity, 0.5);
      assert.equal(app.restored.customer?.id ?? null, outcome === 'found' ? 7 : null);
    }
    assert.equal(gets.includes('/customers/7'), outcome !== 'none');
  }
});
