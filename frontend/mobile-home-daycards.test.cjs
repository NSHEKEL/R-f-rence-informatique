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
function mount(summary, error = '', update = null, dismissed = null, { tab = 'accueil', returns = false } = {}) {
  let slot = 0;
  const state = [];
  const exports = {};
  const hooks = { ...React, useEffect() {}, useCallback: fn => fn, useRef: value => ({ current: value }), useState(initial) {
    const index = slot++;
    if (!(index in state)) state[index] = index === 9 ? summary : index === 4 ? error : index === 18 ? update : index === 20 ? { tab, opened: '' } : index === 8 ? returns : typeof initial === 'function' ? initial() : initial;
    return [state[index], update => { state[index] = typeof update === 'function' ? update(state[index]) : update; }];
  } };
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/pages/Mobile.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, Date, localStorage: { getItem: key => key === 'easygest_mobile_session' ? JSON.stringify({ token: 'mock', name: 'Compte test', company: 'Magasin', role: 'admin', full_view: true }) : key === 'easygest_mobile_update_dismissed' ? dismissed : null, setItem() {} },
    require(name) {
      if (name === 'react') return hooks;
      if (name === '../context/ThemeContext') return { useTheme: () => ({ theme: 'light', toggle() {} }) };
      if (name === '../lib/mobilePeriod') return load('mobilePeriod');
      if (name === '../lib/mobileUpdate') return load('mobileUpdate');
      if (name === '../lib/whatsapp') return load('whatsapp');
      if (name === '../../package.json') return require('./package.json');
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
  if (typeof node.type === 'function' && node.type.name === 'SummaryCards') return find(node.type(node.props), predicate);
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
for (const returns of [false, true]) {
  test(`${returns ? 'returns' : 'sales'} uses the shared collapsed day cards and preserves all expanded details`, () => {
    const location = { tab: 'ventes', returns };
    const summary = { today_total: 100, today_count: 2, month_total: 1000, month_count: 20, today_returns_total: 5, today_returns_count: 1, today_expected_cash: 75, today_remitted_cash: 25, today_remaining_cash: 50,
      today_cash_detail: { cash_sales: 60, mobile_money_sales: 40, other_sales: 0, expenses_total: 10, refunds_total: 5, entries_total: 8, exits_total: 25, mobile_money_to_cash: 1 } };
    const render = mount(summary, '', null, null, location);
    let tree = render();
    const html = renderToStaticMarkup(tree);
    const visible = html.split('id="mobile-day-details"')[0];
    assert.ok(visible.includes('Ventes espèces'));
    assert.ok(visible.includes('Ventes Mobile Money'));
    assert.ok(visible.includes('Net après retours'));
    assert.ok(!visible.includes('Autres modes'));
    assert.equal(find(tree, node => node.props.id === 'mobile-day-details').props.hidden, true);
    find(tree, node => node.props['aria-controls'] === 'mobile-day-details').props.onClick();
    tree = render();
    assert.equal(find(tree, node => node.props.id === 'mobile-day-details').props.hidden, false);
    const expanded = renderToStaticMarkup(tree);
    for (const label of ['Autres modes', 'Dépenses', 'Retours / remboursements', 'Apports', 'Retraits / remises', 'Mobile Money converti', 'Solde physique attendu', 'remis au patron', 'restant en caisse', 'Afficher moins']) assert.ok(expanded.includes(label), label);
    find(tree, node => node.props['aria-controls'] === 'mobile-day-details').props.onClick();
    assert.equal(find(render(), node => node.props.id === 'mobile-day-details').props.hidden, true);
    assert.ok(!renderToStaticMarkup(mount(null, 'Connexion indisponible', null, null, location)()).includes('Afficher plus'));
    const unavailable = mount({ today_total: 0, today_count: 0, month_total: 0, month_count: 0 }, '', null, null, location)();
    assert.equal(find(unavailable, node => node.props.id === 'mobile-day-details').props.hidden, true);
    assert.ok(renderToStaticMarkup(unavailable).includes('non disponible (synchronisation / droits)'));
  });
}
test('mobile update banner compares the frontend build and dismisses only its release', () => {
  const { version } = require('./package.json');
  const same = { available: true, latest_version: version, current_version: '2.18.19' };
  const close = tree => find(tree, node => node.props['aria-label'] === 'Masquer la mise à jour');
  assert.equal(close(mount(null, '', same)()), undefined);
  assert.equal(close(mount(null, '', { ...same, latest_version: 'v1.0.0' })()), undefined);
  const newer = { ...same, latest_version: '999.0.0' };
  const render = mount(null, '', newer);
  close(render()).props.onClick();
  assert.equal(close(render()), undefined);
  assert.equal(close(mount(null, '', newer, newer.latest_version)()), undefined);
  assert.ok(close(mount(null, '', newer, '998.0.0')()));
  const { isNewerVersion } = load('mobileUpdate');
  assert.equal(isNewerVersion('v2.18.65', '2.18.9'), true);
  assert.equal(isNewerVersion('2.18.65.0', '2.18.65'), false);
});
