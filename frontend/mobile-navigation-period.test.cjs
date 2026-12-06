const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
function load(name) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/${name}.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, Date });
  return exports;
}
const { mobilePeriod } = load('mobilePeriod');
const { mobileBackTarget, createMobileHistory } = load('mobileNavigation');
const plain = value => JSON.parse(JSON.stringify(value));

test('mobile back closes the detail, returns home, then delegates exit', () => {
  assert.deepEqual(plain(mobileBackTarget({ tab: 'ventes', opened: 'V-1' })), { tab: 'ventes', opened: '' });
  assert.deepEqual(plain(mobileBackTarget({ tab: 'ventes', opened: '' })), { tab: 'accueil', opened: '' });
  assert.equal(mobileBackTarget({ tab: 'accueil', opened: '' }), null);
});
test('WebView history and page arrow share a bounded detail-tab-home stack', () => {
  const entries = [{ routerState: 'preserved' }];
  let index = 0, current;
  const history = {
    get state() { return entries[index]; },
    replaceState(state) { entries[index] = state; },
    pushState(state) { entries.splice(++index, entries.length, state); },
    go(delta) { index += delta; controller.pop(); },
  };
  const controller = createMobileHistory(history, value => { current = value; });
  controller.navigate({ tab: 'ventes', opened: '' });
  controller.navigate({ tab: 'comptabilite', opened: '' });
  assert.equal(index, 1);
  controller.navigate({ tab: 'ventes', opened: '' });
  controller.navigate({ tab: 'ventes', opened: 'V-1' });
  assert.equal(index, 2);
  history.go(-1);
  assert.equal(current.opened, '');
  assert.equal(current.tab, 'ventes');
  controller.navigate(mobileBackTarget(current));
  assert.equal(current.tab, 'accueil');
  assert.equal(index, 0);
  assert.equal(history.state.routerState, 'preserved');
});
test('reload restores the current mobile history entry without extra history', () => {
  let state = { easygestMobile: { tab: 'ventes', opened: 'V-2' } }, current;
  createMobileHistory({ get state() { return state; }, replaceState(value) { state = value; }, pushState() { assert.fail(); }, go() { assert.fail(); } }, value => { current = value; });
  assert.equal(current.opened, 'V-2');
});
test('treasury form Back closes the form before leaving treasury and switching action adds no depth', () => {
  const entries = [{}];
  let index = 0, current;
  const history = {
    get state() { return entries[index]; },
    replaceState(state) { entries[index] = state; },
    pushState(state) { entries.splice(++index, entries.length, state); },
    go(delta) { index += delta; controller.pop(); },
  };
  const controller = createMobileHistory(history, value => { current = value; });
  controller.navigate({ tab: 'tresorerie', opened: '' });
  controller.navigate({ tab: 'tresorerie', opened: 'treasury:cash_in' });
  controller.navigate({ tab: 'tresorerie', opened: 'treasury:transfer_create' });
  assert.equal(index, 2);
  controller.navigate(mobileBackTarget(current));
  assert.equal(index, 1);
  assert.deepEqual(plain(current), { tab: 'tresorerie', opened: '' });
  history.go(-1);
  assert.deepEqual(plain(current), { tab: 'accueil', opened: '' });
});
test('presets use store UTC inclusive dates across week, month, leap-year and year boundaries', () => {
  const range = (preset, year, month, day) => plain(mobilePeriod(preset, new Date(Date.UTC(year, month - 1, day, 23, 59))));
  assert.deepEqual(range('today', 2026, 1, 1), { date_from: '2026-01-01', date_to: '2026-01-01' });
  assert.deepEqual(range('yesterday', 2026, 1, 1), { date_from: '2025-12-31', date_to: '2025-12-31' });
  assert.deepEqual(range('week', 2026, 1, 1), { date_from: '2025-12-29', date_to: '2026-01-01' });
  assert.deepEqual(range('week', 2026, 1, 5), { date_from: '2026-01-05', date_to: '2026-01-05' });
  assert.deepEqual(range('month', 2024, 2, 29), { date_from: '2024-02-01', date_to: '2024-02-29' });
  assert.deepEqual(range('year', 2026, 12, 31), { date_from: '2026-01-01', date_to: '2026-12-31' });
  assert.deepEqual(plain(mobilePeriod('today', new Date('2026-01-01T01:00:00+02:00'))), { date_from: '2025-12-31', date_to: '2025-12-31' });
});
