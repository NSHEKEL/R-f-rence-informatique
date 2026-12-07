const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
function load(name) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/${name}.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, Date });
  return exports;
}
function mount(summary, error = '') {
  let slot = 0;
  const state = [];
  const exports = {};
  const hooks = { ...React, useEffect() {}, useCallback: fn => fn, useRef: value => ({ current: value }), useState(initial) {
    const index = slot++;
    if (!(index in state)) state[index] = index === 9 ? summary : index === 4 ? error : typeof initial === 'function' ? initial() : initial;
    return [state[index], update => { state[index] = typeof update === 'function' ? update(state[index]) : update; }];
  } };
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/pages/Mobile.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, Date, localStorage: { getItem: key => key === 'easygest_mobile_session' ? JSON.stringify({ token: 'mock', name: 'Compte test', company: 'Magasin', role: 'admin', full_view: true }) : null },
    require(name) {
      if (name === 'react') return hooks;
      if (name === '../context/ThemeContext') return { useTheme: () => ({ theme: 'light', toggle() {} }) };
      if (name === '../lib/mobilePeriod') return load('mobilePeriod');
      if (name === '../lib/mobileNavigation') return load('mobileNavigation');
      if (name === '../lib/mobileNotifications') return { mobileNotifications: () => [] };
      if (name === '../lib/apiErrors' || name === '../lib/publisher' || name === '../components/TreasuryOperations') return {};
      return require(name);
    },
  });
  return () => { slot = 0; return exports.default(); };
}
function find(node, predicate) {
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  if (!node?.props) return undefined;
  return predicate(node) ? node : find(node.props.children, predicate);
}
test('home day cards precede shortcuts and toggle only extra day details', () => {
  const render = mount({ today_total: 100, today_count: 2, month_total: 1000, month_count: 20, today_cash_detail: { cash_sales: 60, mobile_money_sales: 40, other_sales: 0, mobile_money_to_cash: 1 } });
  let tree = render();
  const html = renderToStaticMarkup(tree);
  assert.ok(html.indexOf('Compte test') < html.indexOf("Aujourd&#x27;hui"));
  assert.ok(html.indexOf("Aujourd&#x27;hui") < html.indexOf('Rechercher'));
  const beforeDetails = html.split('id="mobile-day-details"')[0];
  assert.ok(beforeDetails.includes('Ventes espèces'));
  assert.ok(beforeDetails.includes('Ventes Mobile Money'));
  assert.ok(!beforeDetails.includes('Autres modes'));
  assert.equal(find(tree, node => node.props.id === 'mobile-day-details').props.hidden, true);
  find(tree, node => node.props['aria-controls'] === 'mobile-day-details').props.onClick();
  tree = render();
  assert.equal(find(tree, node => node.props.id === 'mobile-day-details').props.hidden, false);
  assert.ok(renderToStaticMarkup(tree).includes('Afficher moins'));
  find(tree, node => node.props['aria-controls'] === 'mobile-day-details').props.onClick();
  assert.equal(find(render(), node => node.props.id === 'mobile-day-details').props.hidden, true);
});
test('home day cards handle absent data and unavailable financial details', () => {
  assert.ok(!renderToStaticMarkup(mount(null, 'Connexion indisponible')()).includes('Afficher plus'));
  const tree = mount({ today_total: 0, today_count: 0, month_total: 0, month_count: 0 })();
  assert.ok(renderToStaticMarkup(tree).includes('non disponible (synchronisation / droits)'));
});
