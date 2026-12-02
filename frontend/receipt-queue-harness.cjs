const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
const { performance } = require('node:perf_hooks');
const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
const compile = source => ts.transpileModule(source, options).outputText;
const queueLibrary = {};
vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/receiptQueue.ts`, 'utf8')), { exports: queueLibrary, Date, Promise, require: () => ({}) });
function storage() {
  const values = new Map();
  return { values, get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}
function checkoutHarness(overrides = {}) {
  const disk = storage(), queue = queueLibrary.createReceiptQueue(disk, 'shop:7'), errors = [], native = [];
  let sequence = 0;
  const effects = [], runner = {};
  vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/lib/printJob.ts`, 'utf8')), { exports: runner, performance, setTimeout, clearTimeout });
  const receipt = {};
  vm.runInNewContext(compile(fs.readFileSync(`${__dirname}/src/components/AutomaticReceipt.tsx`, 'utf8')), { exports: receipt, performance,
    document: { getElementById: () => ({ cloneNode: () => ({ style: { removeProperty() {} }, querySelectorAll: () => [], remove() {} }) }), body: { appendChild() {} } },
    require: name => name === 'react' ? { useEffect: fn => effects.push(fn), useRef: value => ({ current: value }), useState: value => [value, () => {}], useSyncExternalStore: () => false }
      : name === 'react/jsx-runtime' ? { jsx() {}, jsxs() {} }
      : name === '../lib/printJob' ? runner
      : name === '../lib/print' ? { printReceipt: async () => { native.push(performance.now()); return false; } }
      : { default() {} },
  });
  const context = vm.createContext({ console, saving: false, session: { id: 42 }, desktopOffline: { writesEnabled: false },
    cart: [{ product: { id: 1 }, quantity: 1 }], gift: false, payment: 'Espèces', legs: {}, checkoutId: { current: '' }, newClientId: () => `client-${++sequence}`,
    customer: null, priceMode: 'detail', note: '', discount: 0, paidAmount: 500, total: 500, user: { id: 7, name: 'Vendeur' }, company: {},
    linePrice: () => 500, priceWillBeSaved: () => false, checkoutScope: 'shop:7', localReceiptQueue: () => queue, provisionalReference: queueLibrary.provisionalReference,
    offlineSale: (reference, cart, customer) => ({ id: -1, reference, customer, items: cart.map(line => ({ product_id: line.product.id, product_name: 'Article', quantity: line.quantity, unit_price: 500, subtotal: 500 * line.quantity })), total: 500, pending_sync: true }),
    printing: { receipt: { width: '80mm', printer_name: 'FAKE' } }, receiptKick: () => [], searchRef: { current: null },
    setError: value => errors.push(value), setSaving: value => { context.saving = value; }, resetCart: () => { context.cart = []; context.checkoutId.current = ''; }, ...overrides });
  const source = ts.createSourceFile('pos.tsx', fs.readFileSync(`${__dirname}/src/pages/NouvelleVente.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let checkout;
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'checkout') checkout = node.getText(source); ts.forEachChild(node, visit); }
  visit(source); vm.runInContext(compile(checkout), context);
  async function printPending() {
    for (const entry of (await queue.entries()).filter(row => !row.printStarted && row.sale)) {
      receipt.default({ sale: entry.sale, company: entry.company, config: entry.config, kick: [], silent: true,
        beforePrint: async () => queue.claimPrint(entry.payload.client_id), onPrinted() {}, onDone() {} });
      effects.splice(0).forEach(fn => fn());
      await new Promise(setImmediate);
    }
  }
  return { context, disk, queue, errors, native, printPending, async click() { const start = performance.now(); await vm.runInContext('checkout()', context); await printPending(); return native.at(-1) - start; } };
}
module.exports = { queueLibrary, storage, checkoutHarness };
