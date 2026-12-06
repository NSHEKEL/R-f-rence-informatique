const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function loadSource() {
  const page = ts.createSourceFile('Caisse.tsx', readFileSync(`${__dirname}/src/pages/Caisse.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let load;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(page) === 'load') load = node.initializer.arguments[0].getText(page);
    ts.forEachChild(node, visit);
  }
  visit(page);
  return ts.transpileModule(`(async () => { const load = ${load}; await load(); })();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

test('Caisse loads movements using the returned today identity, not an older journal', async () => {
  for (const canClosures of [false, true]) {
    const calls = [], state = {};
    const today = { id: 42, opening_balance: 190000 };
    const movements = [{ session_id: 42, reason: 'REPLACEMENT', amount: 91 }];
    const context = vm.createContext({ canClosures, loadGeneration: { current: 0 },
      api: { get: async path => { calls.push(path); return { data: path === '/cash-sessions/today' ? today : path === '/cash-sessions/42/movements' ? movements : [] }; } },
      setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; }, setMovementsStatus: value => { state.status = value; },
    });
    await vm.runInContext(loadSource(), context);
    assert.equal(state.today.id, 42);
    assert.equal(state.movements, movements);
    assert.equal(state.status, 'ready');
    assert.equal(calls.at(-1), '/cash-sessions/42/movements');
  }
});

test('replacement detail remains visible while its unavailable movements never inherit the old list', async () => {
  const old = { id: -17 }, movements = [{ reason: 'ORIGINAL', session_id: -17 }];
  const state = { today: old, movements, status: 'ready' };
  let unavailable = true;
  const context = vm.createContext({ canClosures: false, loadGeneration: { current: 0 },
    api: { get: async path => { if (path.endsWith('/movements')) { if (unavailable) throw new Error('503 unavailable'); return { data: [] }; } return { data: { id: 42, opening_balance: 190000 } }; } },
    setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; }, setMovementsStatus: value => { state.status = value; },
  });
  await vm.runInContext(loadSource(), context);
  assert.equal(state.today.id, 42);
  assert.equal(state.today.opening_balance, 190000);
  assert.equal(state.movements.length, 0);
  assert.equal(state.status, 'unavailable');
  unavailable = false;
  await vm.runInContext(loadSource(), context);
  assert.equal(state.today.id, 42);
  assert.equal(state.movements.length, 0);
  assert.equal(state.status, 'ready');
});

test('a missing till is distinct from unavailable movements; a failed detail read is not absence', async () => {
  const state = {}, calls = [];
  let failure = false;
  const context = vm.createContext({ canClosures: false, loadGeneration: { current: 0 },
    api: { get: async path => { calls.push(path); if (failure) throw new Error('detail unavailable'); return { data: null }; } },
    setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; }, setMovementsStatus: value => { state.status = value; },
  });
  await vm.runInContext(loadSource(), context);
  assert.equal(state.today, null);
  assert.equal(state.movements.length, 0);
  assert.equal(state.status, 'ready');
  assert.deepEqual(calls, ['/cash-sessions/today']);
  const known = { id: 42 };
  state.today = known;
  failure = true;
  await assert.rejects(vm.runInContext(loadSource(), context), /detail unavailable/);
  assert.equal(state.today, known);
});

test('a slower previous load cannot put old movements under the newly confirmed till', async () => {
  const state = {};
  let next = 17, finishOld, started;
  const oldStarted = new Promise(resolve => { started = resolve; });
  const context = vm.createContext({ canClosures: false, loadGeneration: { current: 0 },
    api: { get: async path => {
      if (path === '/cash-sessions/today') return { data: { id: next } };
      if (path === '/cash-sessions/17/movements') { started(); return new Promise(resolve => { finishOld = resolve; }); }
      return { data: [{ session_id: 42, reason: 'NEW' }] };
    } },
    setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; }, setMovementsStatus: value => { state.status = value; },
  });
  const first = vm.runInContext(loadSource(), context);
  await oldStarted;
  next = 42;
  await vm.runInContext(loadSource(), context);
  finishOld({ data: [{ session_id: 17, reason: 'OLD' }] });
  await first;
  assert.equal(state.today.id, 42);
  assert.equal(state.movements[0].session_id, 42);
  assert.equal(state.status, 'ready');
});

test('the movement panel distinguishes unavailable, loading and genuinely empty', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const page = ts.createSourceFile('Caisse.tsx', readFileSync(`${__dirname}/src/pages/Caisse.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let section;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(page) === 'div' && node.openingElement.getText(page).includes('card space-y-4 p-5') && node.getText(page).includes('Recettes et sorties de caisse')) section = node.getText(page);
    ts.forEachChild(node, visit);
  }
  visit(page);
  assert.ok(section);
  for (const [status, expected] of [['unavailable', 'Mouvements indisponibles'], ['loading', 'Chargement des mouvements'], ['ready', 'Aucun mouvement de caisse']]) {
    const output = {};
    vm.runInNewContext(ts.transpileModule(`exports.Panel = () => (${section});`, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
      exports: output, require, closed: true, movements: [], movementsStatus: status,
    });
    const html = renderToStaticMarkup(React.createElement(output.Panel));
    assert.ok(html.includes(expected));
    if (status !== 'ready') assert.ok(!html.includes('Aucun mouvement de caisse'));
  }
});
