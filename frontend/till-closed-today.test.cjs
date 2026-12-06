const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('a retained closed today view suppresses reopening; a genuinely absent till still asks to open', () => {
  let today = { id: -17, closed_at: '2026-12-01T12:00:00' };
  const output = {};
  const dependencies = {
    react: React, 'lucide-react': { Wallet: () => null }, axios: {}, '../api/client': {}, '../lib/apiErrors': {},
    'react-router-dom': { Link: ({ children }) => children },
    '../context/AuthContext': { useAuth: () => ({ can: () => true, isAdmin: false }) },
    '../context/TillContext': { useTill: () => ({ session: null, dayClosed: Boolean(today?.closed_at), loading: false }) },
  };
  vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/components/TillGate.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports: output, require: path => dependencies[path] || require(path),
  });
  assert.equal(renderToStaticMarkup(React.createElement(output.default)), '');
  today = null;
  assert.match(renderToStaticMarkup(React.createElement(output.default)), /Ouvrir/);
});
