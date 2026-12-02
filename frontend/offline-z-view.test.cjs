const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
const page = ts.createSourceFile('Caisse.tsx', readFileSync(`${__dirname}/src/pages/Caisse.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let showZ;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'showZ') showZ = node.getText(page);
  ts.forEachChild(node, visit);
}
visit(page);

async function openReport(data, failure) {
  const errors = [], jobs = [];
  const context = vm.createContext({ Error, printJob: null, axios,
    api: { get: async () => { if (failure) throw failure; return { data }; } },
    apiErrorMessage: (detail, fallback) => typeof detail === 'string' ? detail : fallback,
    setError: value => { if (value) errors.push(value); }, setPrintJob: value => jobs.push(value),
  });
  vm.runInContext(ts.transpileModule(showZ, options).outputText, context);
  await vm.runInContext('showZ(-17)', context);
  return { errors, jobs };
}

test('an unavailable offline Z is shown as an error and is never sent to ZReport', async () => {
  const native = new Error('État Z indisponible hors ligne : reconnectez ce poste');
  const response = new axios.AxiosError('503', 'ERR_BAD_RESPONSE', {}, {}, { status: 503, data: { detail: native.message } });
  for (const error of [native, response]) {
    const view = await openReport(null, error);
    assert.equal(view.jobs.length, 0);
    assert.match(view.errors.at(-1) || '', /État Z indisponible/);
  }
});

test('a server-shaped cached Z including deposits renders in the actual ZReport', async () => {
  const report = { session_id: 7, company: 'Shop', cashier: 'Caissier', opened_at: null, closed_at: null,
    business_day: '2026-11-28', opening_balance: 170000, total_sales: 200, sales_count: 1,
    cancelled_total: 0, cancelled_count: 0, gift_total: 0, payments: { 'Espèces': 200 },
    expenses_total: 0, expenses: [], deposits_total: 500,
    deposits: [{ id: 1, bank: 'BANQUE', amount: 500, status: 'validated' }],
    expected_cash: 169700, counted_cash: null, difference: null, note: '', generated_at: null, sales: [] };
  const view = await openReport(report);
  assert.deepEqual(view.errors, []);
  assert.equal(view.jobs[0].report, report);
  const output = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/components/ZReport.tsx`, 'utf8'), options).outputText, {
    exports: output, require: path => path === '../api/client' ? { formatXOF: value => String(value ?? 0) } : require(path),
  });
  const html = renderToStaticMarkup(React.createElement(output.default, { report: view.jobs[0].report, company: null, format: '80', inline: true }));
  assert.match(html, /BANQUE/);
  assert.match(html, /500/);
});
