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
  return ts.transpileModule(`const load = ${load}; load();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

test('Caisse loads movements using the returned today identity, not an older journal', async () => {
  for (const canClosures of [false, true]) {
    const calls = [], state = {};
    const today = { id: 42, opening_balance: 190000 };
    const movements = [{ session_id: 42, reason: 'REPLACEMENT', amount: 91 }];
    const context = vm.createContext({ canClosures,
      api: { get: async path => { calls.push(path); return { data: path === '/cash-sessions/today' ? today : path === '/cash-sessions/42/movements' ? movements : [] }; } },
      setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; },
    });
    await vm.runInContext(loadSource(), context);
    assert.equal(state.today.id, 42);
    assert.equal(state.movements, movements);
    assert.equal(calls.at(-1), '/cash-sessions/42/movements');
  }
});

test('a replacement whose movements are unavailable never inherits the old movement list', async () => {
  const old = { id: -17 }, movements = [{ reason: 'ORIGINAL', session_id: -17 }];
  const state = { today: old, movements };
  const context = vm.createContext({ canClosures: false,
    api: { get: async path => { if (path.endsWith('/movements')) throw new Error('503 unavailable'); return { data: { id: 42 } }; } },
    setToday: value => { state.today = value; }, setHistory() {}, setMovements: value => { state.movements = value; },
  });
  await assert.rejects(vm.runInContext(loadSource(), context), /503 unavailable/);
  assert.equal(state.today, old);
  assert.equal(state.movements, movements);
});
