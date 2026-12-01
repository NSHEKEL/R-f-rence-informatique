const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript'), test = require('node:test');
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const source = file => fs.readFileSync(`${__dirname}/src/${file}`, 'utf8');
test('sync polling sends a single request, pauses with the first failed probe and never overlaps on events', async () => {
  for (const pollingAllowed of [false, true]) {
    const calls = [], effects = [], timers = new Map(), events = {}, output = {}, poll = {};
    let release;
    vm.runInNewContext(compile(source('lib/backoffPoll.ts')), { exports: poll, Date, setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; }, clearTimeout: id => timers.delete(id) });
    const react = { createContext: () => ({ Provider: 'provider' }), useContext() {}, useEffect: fn => effects.push(fn), useRef: value => ({ current: value }), useState: value => [value, () => {}] };
    vm.runInNewContext(compile(source('context/SyncContext.tsx')), { exports: output,
      window: { addEventListener: (name, fn) => { events[name] = fn; }, removeEventListener() {} },
      require: name => name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx() {} } : name === './AuthContext' ? { useAuth: () => ({ user: { id: 7 } }) } : name === './NetworkContext' ? { useNetwork: () => ({ pollingAllowed }) } : name === '../lib/backoffPoll' ? poll : { __esModule: true, default: { get: path => { calls.push(path); return new Promise(resolve => { release = () => resolve({ data: { version: 1 } }); }); } } },
    });
    output.SyncProvider({ children: null }); const cleanup = effects.map(fn => fn()); await new Promise(setImmediate);
    if (pollingAllowed) { events['ri:synced'](); events['ri:synced'](); assert.equal(calls.length, 1); release(); await new Promise(setImmediate); assert.equal(timers.size, 1); }
    else { assert.equal(calls.length, 0); assert.equal(timers.size, 0); }
    cleanup.forEach(fn => fn?.());
  }
});

test('secondary POS polls are gated by probe health; printing settings and logo are loaded and cached at startup', () => {
  for (const file of ['components/NotificationBell.tsx', 'components/UndoRedo.tsx', 'context/LicenseContext.tsx', 'context/CompanyContext.tsx']) {
    assert.match(source(file), /if \(!pollingAllowed/);
  }
  const company = source('context/CompanyContext.tsx');
  assert.match(company, /Promise.allSettled/); assert.match(company, /cacheWrite\("receipt-logo", next.logo/);
  assert.match(company, /new Image\(\)/); assert.match(company, /reloading.current/);
  assert.doesNotMatch(source('components/AutomaticReceipt.tsx'), /api\.get|fetch\(/);
});
