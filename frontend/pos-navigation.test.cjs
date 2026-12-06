const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
const { test } = require('node:test');
const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
const flush = () => new Promise(setImmediate);

function harness() {
  let slots = [], cursor = 0, effects = [], dirty = false, tree, slow = false, fail = false, user = 7;
  const requests = [], waiting = [], storage = new Map();
  const product = { id: 1, name: 'Riz', active: true, quantity: 100, sale_price: 500, price: 500, vat_rate: 0 };
  let catalogue = [product];
  const same = (a,b) => a && b && a.length === b.length && a.every((v,i) => Object.is(v,b[i]));
  const react = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], next => { const value = typeof next === 'function' ? next(slots[i]) : next; if (!Object.is(value, slots[i])) { slots[i] = value; dirty = true; } }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useMemo(fn,deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps,deps)) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useEffect(fn,deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps,deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  react.useCallback = (fn,deps) => react.useMemo(() => fn,deps);
  react.useSyncExternalStore = (subscribe,snapshot) => {
    const [,update] = react.useState(snapshot);
    react.useEffect(() => subscribe(() => update(snapshot())),[subscribe,snapshot]);
    return snapshot();
  };
  const listeners = new Map();
  const window = { addEventListener: (name,fn) => listeners.set(name,fn), removeEventListener() {}, setTimeout, clearTimeout, confirm: () => true };
  const api = { get: async path => { requests.push(path); return { data: path === '/products/best-sellers' ? [product] : [] }; } };
  const cache = {};
  function load(file) {
    if (cache[file]) return cache[file];
    const exports = {}; cache[file] = exports;
    let source = fs.readFileSync(`${__dirname}/src/${file}`, 'utf8');
    if (file === 'pages/NouvelleVente.tsx') source = source.replace('  if (tillLoaded && !session && !sessionUnverified)', '  globalThis.inspect = { products, filtered, cart, setCart, addToCart, resetCart, note, setNote, payment, setPayment, customer, setCustomer };\n  if (tillLoaded && !session && !sessionUnverified)');
    vm.runInNewContext(ts.transpileModule(source,options).outputText, { exports, console, window, setTimeout, clearTimeout, URL, document: { addEventListener() {}, removeEventListener() {} }, localStorage: { getItem: key => key === 'ri_token' ? `token-${user}` : storage.get(key) ?? null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
      require(name) {
        if (name === 'react') return react;
        if (name === 'react/jsx-runtime') return { jsx: (type,props) => ({ type,props }), jsxs: (type,props) => ({ type,props }) };
        if (name === 'axios') return require('axios');
        if (name === 'react-router-dom') return { useNavigate: () => () => {}, Link: 'a' };
        if (name === 'lucide-react') return new Proxy({}, { get: (_,key) => key });
        if (name.includes('/components/')) return { __esModule: true, default: name.split('/').at(-1) };
        if (name.endsWith('/api/client')) return { __esModule: true, default: api, localApi: api, getServerUrl: () => 'http://shop:8000', formatXOF: n => String(n) };
        if (name.endsWith('/AuthContext')) return { useAuth: () => ({ user: { id: user, role: 'vendeur' }, can: () => true }) };
        if (name.endsWith('/CompanyContext')) return { useCompany: () => ({ company: {}, printing: { receipt: {} } }) };
        if (name.endsWith('/NetworkContext')) return { useNetwork: () => ({ online: true }) };
        if (name.endsWith('/TillContext')) return { useTill: () => ({ session: { id: 42 }, loading: false, refresh: async () => {} }) };
        if (name.endsWith('/SyncContext')) return { useCatalogueVersion: () => 1, useSyncVersion: () => 1 };
        if (name.endsWith('/desktopOffline')) return { desktopOffline: { writesEnabled: false, available: () => false, local: () => true } };
        if (name.endsWith('/usePanelSize')) return { usePanelMeasure: () => ({ width: 1000, height: 800 }), usePanelSize: () => ({ value: 420 }) };
        if (name.endsWith('/useScanner')) return { useScanner() {} };
        if (name.endsWith('/offline')) return { fetchCached: async path => { requests.push(path); if (slow) await new Promise(resolve => waiting.push(resolve)); if (fail) throw Error('slow server timeout'); return { data: path.startsWith('/products/pos') ? catalogue : path === '/categories' ? [] : {} }; }, newClientId: () => 'client-1' };
        const resolved = require('node:path').posix.normalize(require('node:path').posix.join(file.slice(0,file.lastIndexOf('/')),name));
        return load(resolved + '.ts');
      },
      get inspect() { return tree; }, set inspect(value) { tree = value; },
    });
    return exports;
  }
  const Page = load('pages/NouvelleVente.tsx').default;
  function render() { cursor = 0; dirty = false; Page(); effects.splice(0).forEach(fn => fn()); }
  async function settle() { await flush(); for (let i=0; dirty && i<30; i++) { render(); await flush(); } assert.equal(dirty,false,'render loop'); }
  return { requests, product, get value() { return tree; }, render, settle,
    unmount() { slots.forEach(slot => slot?.cleanup?.()); slots = []; effects = []; },
    slow(value) { slow = value; }, fail(value) { fail = value; }, user(value) { user = value; },
    catalogue(value) { catalogue = value; },
    async release() { slow = false; waiting.splice(0).forEach(resolve => resolve()); await settle(); },
  };
}

for (const slow of [false,true]) test(`NouvelleVente → Caisse → NouvelleVente retains the rendered catalogue and editable basket; slow=${slow}`, async () => {
  const h = harness(); h.render(); await h.settle();
  assert.equal(h.value.filtered.length,1);
  h.value.addToCart(h.product); h.value.setNote('Client en cours'); await h.settle();
  assert.equal(h.value.cart.length,1);
  h.unmount(); h.slow(slow); h.render();
  assert.equal(h.value.filtered.length,1,'returning to POS must not blank the grid while revalidating');
  assert.equal(h.value.cart.length,1,'navigation must not discard the active basket');
  assert.equal(h.value.note,'Client en cours');
  await h.release(); assert.equal(h.value.filtered.length,1);
  assert.equal(h.requests.filter(path => path.startsWith('/products/pos')).length,2,'one catalogue revalidation per mount');
  assert.equal(h.requests.filter(path => path.startsWith('/cash-sessions')).length,0);
  h.value.resetCart(); await h.settle(); h.unmount(); h.render();
  assert.equal(h.value.cart.length,0,'a confirmed/cleared basket must not reappear');
  await h.settle(); h.unmount();
});

test('failed refresh preserves articles and basket; another account cannot inherit them', async () => {
  const h = harness(); h.render(); await h.settle(); h.value.addToCart(h.product); await h.settle();
  h.unmount(); h.fail(true); h.render(); await h.settle();
  assert.equal(h.value.filtered.length,1); assert.equal(h.value.cart.length,1);
  h.unmount(); h.user(8); h.render();
  assert.equal(h.value.products.length,0); assert.equal(h.value.cart.length,0);
  await h.settle(); h.unmount();
});

test('confirmation from the unmounted POS clears its basket on the remounted POS too', async () => {
  const h = harness(); h.render(); await h.settle(); h.value.addToCart(h.product); await h.settle();
  const confirmed = h.value.resetCart;
  h.unmount(); h.render(); assert.equal(h.value.cart.length,1);
  confirmed(); await h.settle(); assert.equal(h.value.cart.length,0);
  h.unmount(); h.render(); assert.equal(h.value.cart.length,0);
  await h.settle(); h.unmount();
});

test('an authoritative empty catalogue replaces retained articles without discarding the basket', async () => {
  const h = harness(); h.render(); await h.settle(); h.value.addToCart(h.product); await h.settle();
  h.unmount(); h.catalogue([]); h.render(); assert.equal(h.value.filtered.length,1);
  await h.settle(); assert.equal(h.value.filtered.length,0); assert.equal(h.value.cart.length,1);
  h.unmount();
});
