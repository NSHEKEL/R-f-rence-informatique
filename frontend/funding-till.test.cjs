const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { renderToStaticMarkup } = require('react-dom/server');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const logic = {};
vm.runInNewContext(compile(readFileSync(`${__dirname}/src/lib/fundingTill.ts`, 'utf8')), { exports: logic });
const options = { funding_sessions: [{ id: 1, label: 'Caisse A', expected_cash: 1000 }, { id: 2, label: 'Caisse B', expected_cash: 2000 }], recommended_funding_id: 2 };

test('form default is richest, insufficient fallback does not block, and manual override is preserved', () => {
  assert.equal(logic.fundingChoice(options, '', 100).selected.id, 2);
  const fallback = logic.fundingChoice(options, '', 5000);
  assert.equal(fallback.selected.id, 2);
  assert.equal(fallback.insufficient, true);
  assert.equal(logic.fundingChoice(options, '1', 100).selected.id, 1);
  assert.equal(logic.fundingChoice({}, '', 100).selected, undefined);
  assert.equal(logic.fundingChoice({ funding_sessions: [{ id: 3, label: 'Own', expected_cash: null }], recommended_funding_id: 3 }, '', 100).selected.id, 3);
});

test('shared desktop/mobile form shows chosen till, changes manually, and warns without disabling', () => {
  const output = {}, state = [], effects = [], resolved = [];
  let cursor = 0;
  const react = { useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = value; }]; }, useEffect(fn) { effects.push(fn); } };
  vm.runInNewContext(compile(readFileSync(`${__dirname}/src/components/FundingTill.tsx`, 'utf8')), {
    exports: output, AbortController,
    require: name => name === 'react' ? react : name === 'react/jsx-runtime' ? require(name)
      : name === '../lib/fundingTill' ? logic : { __esModule: true, default: { get() { assert.fail('Provided mobile options must not contact shop API'); } }, formatXOF: String },
  });
  function render(data = options) {
    cursor = 0; effects.length = 0;
    const element = output.default({ options: data, amount: 5000, onChange: id => resolved.push(id) });
    effects.forEach(fn => fn());
    return element;
  }
  const first = render();
  assert.equal(resolved.at(-1), undefined);
  assert.doesNotMatch(renderToStaticMarkup(first), /Caisse choisie : Caisse B/);
  assert.match(renderToStaticMarkup(first), /Automatique — la plus remplie/);
  assert.doesNotMatch(renderToStaticMarkup(first), /Automatique[^<]*#/);
  assert.doesNotMatch(renderToStaticMarkup(first), /Solde insuffisant/);
  assert.match(renderToStaticMarkup(first), /plus remplie/);
  assert.doesNotMatch(renderToStaticMarkup(first), /disabled/);
  first.props.children[0].props.children[1].props.onChange({ target: { value: '1' } });
  assert.match(renderToStaticMarkup(render()), /Caisse choisie : Caisse A/);
  assert.equal(resolved.at(-1), 1);
  first.props.children[0].props.children[1].props.onChange({ target: { value: '' } });
  render({ ...options, recommended_funding_id: 1 });
  assert.equal(resolved.at(-1), undefined);
  assert.match(renderToStaticMarkup(render({})), /Aucune caisse disponible/);
});

test('desktop reloads funding options after every recorded movement and treasury reloads its report', () => {
  const page = readFileSync(`${__dirname}/src/pages/Caisse.tsx`, 'utf8');
  assert.match(page, /setFundingRevision\(\(current\) => current \+ 1\)/);
  assert.match(page, /FundingTill key=\{fundingRevision\}/);
  const treasury = readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8');
  assert.match(treasury, /await load\(\);/);
  assert.match(treasury, /options=\{data \?\? \{\}\}/);
});

test('hidden balances retain neutral automatic selection without exposing a till', () => {
  const options = { funding_sessions: [{ id: 1, label: 'A', expected_cash: null }, { id: 2, label: 'B', expected_cash: null }], recommended_funding_id: null };
  assert.equal(logic.fundingChoice(options, '', 100).selected, undefined);
  assert.equal(logic.fundingChoice(options, '2', 100).selected.id, 2);
});

test('all cash expense/exit forms wire the explicit funding till without changing other operations', () => {
  for (const file of ['pages/Comptabilite.tsx', 'pages/Caisse.tsx', 'components/TreasuryOperations.tsx']) {
    const source = readFileSync(`${__dirname}/src/${file}`, 'utf8');
    assert.match(source, /<FundingTill/);
    assert.match(source, /cash_session_id/);
  }
  const source = readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8');
  assert.ok(source.includes('selected === "cash_out" || (selected === "expense_create" && fields.method === "Espèces")'));
  assert.ok(source.includes('operation.payload.cash_session_id = pending.current.fundingId'));
});

test('unavailable funding options produce a non-blocking warning rather than a broken form', async () => {
  const output = {}, state = [], effects = [];
  let cursor = 0;
  vm.runInNewContext(compile(readFileSync(`${__dirname}/src/components/FundingTill.tsx`, 'utf8')), {
    exports: output, AbortController,
    require: name => name === 'react' ? {
      useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = value; }]; },
      useEffect(fn) { effects.push(fn); },
    } : name === 'react/jsx-runtime' ? require(name) : name === '../lib/fundingTill' ? logic
      : { __esModule: true, default: { get: async () => { throw new Error('Unavailable'); } }, formatXOF: String },
  });
  output.default({ amount: 100, onChange() {} });
  effects.forEach(fn => fn());
  await new Promise(resolve => setImmediate(resolve));
  cursor = 0;
  const html = renderToStaticMarkup(output.default({ amount: 100, onChange() {} }));
  assert.match(html, /Choix indisponible/);
  assert.doesNotMatch(html, /disabled/);
});

test('a retry retains the original till and client id even if the richest till changes after a refresh', async () => {
  const source = readFileSync(`${__dirname}/src/components/TreasuryOperations.tsx`, 'utf8');
  const file = ts.createSourceFile('TreasuryOperations.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === 'submit') declaration = node; ts.forEachChild(node, visit); }
  visit(file);
  const operations = {};
  vm.runInNewContext(compile(readFileSync(`${__dirname}/src/lib/treasuryOperation.ts`, 'utf8')), { exports: operations });
  let sequence = 0;
  const requests = [], pending = { current: null };
  const context = { selected: 'cash_out', busy: false, fields: { amount: '100', date: '2026-11-09T10:00:00Z', reason: 'Charge' },
    store: 'shop', data: {}, fundingId: 1, pending, mobile: false, onApplied: undefined,
    treasuryId: () => `id-${++sequence}`, treasuryOperation: operations.treasuryOperation, dateTouched: { current: false },
    setBusy() {}, setError() {}, setMessage() {}, setFields() {}, fieldsNow: () => ({ date: '2026-11-09T10:00:00Z' }), load: async () => {}, apiErrorMessage: String,
    api: { post: async (path, payload) => { requests.push({ ...payload }); if (requests.length < 3) throw new Error('Network'); return { data: {} }; } },
  };
  const submit = vm.runInNewContext(compile(`(${declaration.getText(file)})`), context);
  await submit({ preventDefault() {} });
  context.fundingId = 2;
  await submit({ preventDefault() {} });
  assert.equal(requests[0].cash_session_id, 1);
  assert.equal(requests[1].cash_session_id, 1);
  assert.equal(requests[0].client_id, requests[1].client_id);
  pending.current = null;
  await submit({ preventDefault() {} });
  assert.equal(requests[2].cash_session_id, 2);
  assert.notEqual(requests[0].client_id, requests[2].client_id);
});
