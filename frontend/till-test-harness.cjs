const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
const flush = () => new Promise(setImmediate);
module.exports = function tillHarness() {
  let now = 0, serial = 0, cursor = 0, value, dirty = true, user = { id: 7, role: 'vendeur' }, allowed = true;
  let session = { id: 17 }, failure = null, failPath = '/cash-sessions/today', latency = 0;
  const slots = [], effects = [], timers = new Map(), calls = [];
  const clock = { setTimeout(fn, ms) { const id = ++serial; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout(id) { timers.delete(id); } };
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const react = {
    createContext: () => ({ Provider: 'provider' }), useContext() {},
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], next => { const v = typeof next === 'function' ? next(slots[i]) : next; if (!Object.is(slots[i], v)) { slots[i] = v; dirty = true; } }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useMemo(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  react.useCallback = (fn, deps) => react.useMemo(() => fn, deps);
  const load = (file, dependencies) => { const exports = {}; vm.runInNewContext(ts.transpileModule(fs.readFileSync(`${__dirname}/src/${file}`, 'utf8'), options).outputText, { exports, require: name => dependencies[name], ...clock, Date: { now: () => now } }); return exports; };
  const poll = load('lib/backoffPoll.ts', {});
  const api = { get: async path => { calls.push({ path, at: now }); if (latency) await new Promise(resolve => clock.setTimeout(resolve, latency)); if (failure && path === failPath) throw failure; return { data: session }; } };
  const output = load('context/TillContext.tsx', { react, 'react/jsx-runtime': { jsx: (_, props) => { value = props.value; } }, '../api/client': { __esModule: true, default: api, getServerUrl: () => 'http://shop:8000' }, '../lib/apiErrors': { apiErrorMessage: (data, fallback) => typeof data === 'string' ? data : data?.detail || fallback }, '../lib/backoffPoll': poll, './AuthContext': { useAuth: () => ({ user, can: () => allowed }) } });
  function render() { dirty = false; cursor = 0; output.TillProvider({ children: null }); effects.splice(0).forEach(fn => fn()); return value; }
  async function settle() { await flush(); for (let i = 0; dirty && i < 30; i++) { render(); await flush(); } if (dirty) throw Error('render loop'); }
  async function advance(ms) { const end = now + ms; await settle(); for (;;) { const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a,b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].fn(); await settle(); } now = end; await settle(); }
  return { render, settle, advance, calls, get value() { return value; }, fail(error, path = '/cash-sessions/today') { failure = error; failPath = path; }, setSession(next) { session = next; }, setUser(next) { user = next; }, setAllowed(next) { allowed = next; }, setLatency(ms) { latency = ms; }, stop() { slots.forEach(slot => slot?.cleanup?.()); } };
};
