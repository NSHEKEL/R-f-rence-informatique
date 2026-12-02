const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');

const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } };
const page = ts.createSourceFile('NouvelleVente.tsx', readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let checkout;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(page);
  ts.forEachChild(node, visit);
}
visit(page);

function setup(online, journal_session) {
  const original = { id: 'old-sale', state: 'conflict', reference: 'ORIGINAL' };
  const state = { online, journal_session, locked: false, pending: [original] };
  const requests = [], local = [], receipts = [], errors = [];
  const current = { id: 42, opening_balance: 190000 };
  const native = { available: () => true, state: () => state,
    command: async (action, params) => {
      if (action === 'remember') return { cached: true };
      local.push(params);
      return journal_session ? { id: -17 } : current;
    },
    sale: async payload => { local.push(payload); return { reference: 'LOCAL', total: 100 }; },
  };
  const transport = { ...axios, create: () => axios.create({ adapter: async config => {
    requests.push(config);
    return { data: config.method === 'get' ? current : { id: 99, reference: 'SERVER', cash_session_id: JSON.parse(config.data).cash_session_id }, status: 200, statusText: 'OK', headers: {}, config };
  } }) };
  const output = {};
  const context = vm.createContext({ exports: output, Error, URL, axios,
    localStorage: { getItem: key => key === 'ri_server_url' ? 'http://shop:8000' : null, setItem() {} },
    window: { location: { pathname: '/vente' } },
    require: path => path === 'axios' ? { __esModule: true, default: transport } : { desktopOffline: native },
  });
  vm.runInContext(ts.transpileModule(readFileSync(`${__dirname}/src/api/client.ts`, 'utf8').replaceAll('import.meta.env.VITE_API_URL', 'undefined'), options).outputText, context);
  Object.assign(context, { api: output.default, desktopOffline: native, saving: false,
    cart: [{ product: { id: 1 }, quantity: 1 }], gift: false, payment: 'Espèces', legs: {}, total: 100,
    checkoutId: { current: '' }, newClientId: () => 'new-sale', customer: null, user: { name: 'Caissier' },
    priceMode: 'detail', note: '', discount: 0, paidAmount: 100,
    linePrice: () => 100, priceWillBeSaved: () => false,
    setSaving: value => { context.saving = value; }, setError: value => { if (value) errors.push(value); },
    finishSale: value => receipts.push(value), resetCart() {}, loadProducts: async () => {}, loadSession: async () => {},
    offlineSale: () => ({ reference: 'OFFLINE', total: 100 }),
  });
  vm.runInContext(ts.transpileModule(checkout, options).outputText, context);
  return { requests, local, receipts, errors, state, original, async run() {
    context.session = (await output.default.get('/cash-sessions/current')).data;
    await vm.runInContext('checkout()', context);
  } };
}

test('confirmed current server till wins online despite pending events from an older journal', async () => {
  const view = setup(true, false);
  await view.run();
  assert.equal(view.requests.length, 2);
  assert.equal(view.requests[0].url, '/cash-sessions/current');
  assert.equal(view.requests[1].url, '/sales');
  assert.equal(JSON.parse(view.requests[1].data).cash_session_id, 42);
  assert.equal(view.receipts[0].reference, 'SERVER');
  assert.deepEqual(view.local, []);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.state.pending, [view.original]);
  console.log('SERVER_TILL_CHECKOUT_OK current_id=42 server_post=True broker_sale=False old_pending_preserved=True');
});

test('genuine active provisional tills and offline checkout still use the durable broker', async () => {
  for (const [online, journal] of [[true, true], [false, false], [false, true]]) {
    const view = setup(online, journal);
    await view.run();
    assert.equal(view.requests.length, 0);
    assert.equal(view.local.length, 2);
    assert.equal(view.receipts[0].reference, 'LOCAL');
    assert.deepEqual(view.errors, []);
    assert.deepEqual(view.state.pending, [view.original]);
  }
});
