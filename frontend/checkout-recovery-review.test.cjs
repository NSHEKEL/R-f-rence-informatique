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
    checkoutId: { current: '' }, setError: value => errors.push(value), setSaving() {}, setUnconfirmed() {}, apiErrorMessage: detail => detail, finishSale() {}, resetCart() {}, loadProducts() {}, loadSession() {}, ...overrides,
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
