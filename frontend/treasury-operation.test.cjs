const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const crypto = require('node:crypto').webcrypto;
function load(name, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/${name}.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, Date, crypto, Uint8Array, TextEncoder, btoa: value => Buffer.from(value, 'binary').toString('base64'), ...globals });
  return exports;
}
const { treasuryOperation, treasuryId } = load('treasuryOperation');
const fields = { amount: '123.50', date: '2026-01-02T12:30:00Z', reason: ' Test ', bank: '4', employee: '5', target: '6', method: 'Espèces' };
test('all mobile treasury forms create immutable relay payloads with stable client id and dates', () => {
  for (const action of ['deposit_create', 'expense_create', 'cash_in', 'cash_out', 'correction_in', 'correction_out', 'withdrawal_create', 'transfer_create', 'advance_create']) {
    const result = treasuryOperation(action, fields, 'stable-id');
    assert.equal(result.remote_id, 'stable-id');
    assert.equal(result.payload.client_id, 'stable-id');
    assert.equal(result.payload.amount, 123.5);
    assert.equal(result.payload.date, '2026-01-02T12:30:00.000Z');
    assert.equal(result.payload.reason, 'Test');
  }
  assert.equal(treasuryOperation('correction_out', fields, 'id').payload.kind, 'correction');
  assert.equal(treasuryOperation('cash_in', fields, 'id').payload.type, 'in');
  assert.equal(treasuryOperation('transfer_create', fields, 'id').payload.target_session_id, 6);
  assert.equal(treasuryOperation('advance_create', { ...fields, method: 'Banque' }, 'id').payload.bank_account_id, 4);
  assert.equal(fields.reason, ' Test ');
  assert.match(treasuryId(), /^[a-f0-9]{32}$/);
  assert.notEqual(treasuryId(), treasuryId());
});
test('forms reject empty/invalid amounts, dates, reasons and required accounts before posting', () => {
  for (const value of ['', '0', '-1', 'NaN', 'Infinity']) assert.throws(() => treasuryOperation('cash_in', { ...fields, amount: value }, 'id'));
  for (const invalid of [{ reason: ' ' }, { date: '' }, { date: 'invalid' }]) assert.throws(() => treasuryOperation('cash_out', { ...fields, ...invalid }, 'id'));
  for (const [action, invalid] of [['deposit_create', { bank: '' }], ['transfer_create', { target: '' }], ['advance_create', { employee: '' }], ['expense_create', { method: 'Banque', bank: '' }]]) {
    assert.throws(() => treasuryOperation(action, { ...fields, ...invalid }, 'id'));
  }
});
test('Android file bridge resolves only its own saved result, preserves UTF-8 and handles cancel/error', async () => {
  const listeners = new Set();
  let mode = 'saved';
  const window = {
    addEventListener(name, listener) { listeners.add(listener); },
    removeEventListener(name, listener) { listeners.delete(listener); },
    EasyGestFiles: { save(id, name, mime, encoded) {
      assert.equal(name, 'rapport.xls'); assert.equal(mime, 'application/vnd.ms-excel');
      assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'Dépenses');
      for (const listener of [...listeners]) listener({ detail: { id: 'other', path: 'wrong' } });
      for (const listener of [...listeners]) listener({ detail: { id, path: 'content://saved/report', error: mode === 'error' ? 'write failed' : '', cancelled: mode === 'cancel' } });
    } },
  };
  const { saveReportFile } = load('reportFiles', { window });
  assert.equal(await saveReportFile('rapport.xls', 'Dépenses', 'application/vnd.ms-excel'), 'content://saved/report');
  mode = 'cancel';
  assert.equal(await saveReportFile('rapport.xls', 'Dépenses', 'application/vnd.ms-excel'), '');
  mode = 'error';
  await assert.rejects(saveReportFile('rapport.xls', 'Dépenses', 'application/vnd.ms-excel'), /write failed/);
  assert.equal(listeners.size, 0);
});
test('mobile forms render required treasury fields, permission gates, period totals and relay statuses', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const source = ts.transpileModule(readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const permissions = ['caisse_operations', 'recette_enregistrer', 'versements_gerer', 'tresorerie_consulter', 'depenses_gerer', 'paie_payer', 'soldes_consulter', 'rapports_exporter'];
  function render(actions, rights = permissions, formAction = actions?.[0], override, failure = '') {
    let slot = 0;
    const data = override === null ? null : { permissions: rights, banks: [], sessions: [], employees: [], movements: [], deposits: [], withdrawals: [], advances: [{ id: 1, date: '2026-02-01', amount: 10, reason: 'Test', employee: 'Worker' }], available: true,
      totals: { sales: 270, expenses: 15, receipts: 10 }, stores: [{ uid: 'one', label: 'Magasin A' }, { uid: 'two', label: 'Magasin B' }], ...override };
    const exports = {};
    const hooks = { ...React, useEffect() {}, useCallback: callback => callback, useRef: value => ({ current: value }),
      useState(value) {
        const current = slot++;
        if (current === 0) return [data, () => {}];
        if (current === 1) return [['pending', 'applied', 'rejected'].map((status, id) => ({ id, kind: 'expense_create', status, detail: status === 'rejected' ? 'Droit insuffisant' : '', created_at: '2026-02-01T12:00:00Z' })), () => {}];
        if (current === 7) return [failure, () => {}];
        return [typeof value === 'function' ? value() : value, () => {}];
      } };
    function dependency(name) {
      if (name === 'react') return hooks;
      if (name === '../api/client') return { default: {} };
      if (name === '../lib/treasuryOperation') return { treasuryOperation, treasuryId };
      if (name === '../lib/apiErrors') return { apiErrorMessage: String };
      if (name === '../lib/exportCsv') return { exportCsv() {} };
      if (name === '../lib/mobileTreasury') return load('mobileTreasury');
      if (name === './FundingTill') return { __esModule: true, default: () => null };
      return require(name);
    }
    vm.runInNewContext(source, { exports, require: dependency, Date });
    return renderToStaticMarkup(exports.default({ mobile: true, actions, formAction, onFormActionChange() {}, period: { date_from: '2026-02-01', date_to: '2026-02-28' }, sort: 'asc' }));
  }
  const transfer = render(['transfer_create']);
  for (const label of ['Magasin A', 'Caisse destinataire', 'Montant', 'Date et heure', 'Motif obligatoire', '270 FCFA', '15 FCFA', 'Droit insuffisant', 'PDF', 'Excel']) assert.ok(transfer.includes(label), label);
  assert.match(transfer, /type="datetime-local"/);
  assert.ok(render(['advance_create']).includes('Travailleur'));
  assert.ok(render(['advance_create']).includes('Worker'));
  assert.ok(!transfer.includes('expense_create'));
  assert.ok(render(['withdrawal_create']).includes('Compte bancaire'));
  assert.ok(!render(['transfer_create'], []).includes('<form'));
  const closed = render();
  assert.ok(!closed.includes('<form'));
  for (const label of ['Versement', 'Retrait banque', 'Entrée', 'Sortie', 'Transfert', 'Dépense', 'Avance', 'Correction', 'Suivi des opérations']) assert.ok(closed.includes(label), label);
  assert.equal((closed.match(/aspect-square/g) || []).length, 8);
  assert.equal((render(undefined, ['recette_enregistrer']).match(/aspect-square/g) || []).length, 1);
  assert.ok(transfer.includes('Fermer'));
  const failed = render(undefined, [], undefined, null, 'Connexion indisponible');
  assert.ok(failed.includes('role="alert"'));
  assert.ok(failed.includes('Connexion indisponible'));
  assert.ok(!failed.includes('Synthèse de trésorerie'));
  assert.ok(!failed.includes('<form'));
});

test('opening a treasury form refreshes its date, but switching the current form preserves edited dates', () => {
  const fixed = '2026-12-06T15:00:00Z';
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [fixed])); }
  }
  const now = new Date(fixed);
  const expected = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const state = [{ permissions: ['caisse_operations'], banks: [], totals: {}, sessions: [], employees: [], movements: [], deposits: [], withdrawals: [], advances: [] }, [], '', 'cash_in', { ...fields, date: '2000-01-01T00:00' }, false, '', '', undefined];
  let slot = 0;
  const hooks = { ...require('react'), useEffect() {}, useRef: value => ({ current: value }), useCallback: fn => fn,
    useState() { const index = slot++; return [state[index], update => { state[index] = typeof update === 'function' ? update(state[index]) : update; }]; } };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, Date: Clock, require(name) {
    if (name === 'react') return hooks;
    if (name === '../lib/mobileTreasury') return load('mobileTreasury');
    if (name === './FundingTill') return { __esModule: true, default: () => null };
    if (name === '../lib/treasuryOperation') return { treasuryOperation, treasuryId };
    if (name === '../lib/apiErrors') return { apiErrorMessage: String };
    if (name === '../api/client' || name === '../lib/exportCsv') return {};
    return require(name);
  } });
  function tile(formAction) {
    slot = 0;
    const buttons = [];
    function visit(node) {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || !node.props) return;
      if (node.type === 'button' && Object.hasOwn(node.props, 'aria-pressed')) buttons.push(node);
      visit(node.props.children);
    }
    visit(exports.default({ mobile: true, formAction, onFormActionChange() {} }));
    return buttons[0];
  }
  tile(undefined).props.onClick();
  assert.equal(state[4].date, expected);
  assert.equal(state[4].amount, fields.amount);
  state[4].date = '2026-01-02T08:15';
  tile('cash_in').props.onClick();
  assert.equal(state[4].date, '2026-01-02T08:15');
  tile(undefined).props.onClick();
  assert.equal(state[4].date, expected);
});

test('treasury summary uses existing values only, preserves zero and hides unavailable balances', () => {
  const { treasurySummary } = load('mobileTreasury');
  const cards = treasurySummary({ expected_cash_sessions: 0, cash_in: 50, cash_out: null, deposits: 20, withdrawals: 5, expenses: 10, advances: 2 }, [
    { id: 1, label: 'Banque A', balance: 100 }, { id: 2, label: 'Banque B', balance: null },
  ], ['tresorerie_consulter', 'versements_gerer', 'soldes_consulter', 'paie_payer']);
  assert.deepEqual(JSON.parse(JSON.stringify(cards.map(card => [card.label, card.value]))), [
    ['Solde caisse', 0], ['Solde banque', 100], ['Entrées', 50], ['Versements', 20], ['Retraits', 5], ['Dépenses', 10], ['Avances', 2],
  ]);
  assert.equal(treasurySummary({}, [], []).length, 0);
  assert.equal(treasurySummary({ cash_in: NaN, cash_out: Infinity }, [], []).length, 0);
  assert.match(cards[0].detail, /sessions de la période/);
  assert.equal(cards[1].detail, 'Banque A');
  const hidden = { advances: 0, deposits: 0, withdrawals: 0 };
  const bank = [{ id: 1, label: 'Banque', balance: 0 }];
  assert.equal(treasurySummary(hidden, bank, []).length, 0);
  assert.equal(treasurySummary(hidden, bank, ['soldes_consulter']).length, 0);
  assert.equal(treasurySummary(hidden, bank, ['tresorerie_consulter']).length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(treasurySummary(hidden, bank, ['paie_payer']).map(card => card.key))), ['advances']);
  for (const right of ['versements_gerer', 'versements_valider']) {
    assert.deepEqual(JSON.parse(JSON.stringify(treasurySummary(hidden, bank, ['tresorerie_consulter', right]).map(card => card.key))), ['deposits', 'withdrawals']);
    assert.deepEqual(JSON.parse(JSON.stringify(treasurySummary(hidden, bank, ['tresorerie_consulter', right, 'soldes_consulter']).map(card => card.key))), ['bank-1', 'deposits', 'withdrawals']);
  }
});
