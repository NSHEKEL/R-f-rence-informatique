const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('server-only admin can resolve received conflicts without enabling or preparing offline sales', () => {
  for (const admin of [true, false]) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(`${__dirname}/src/components/OfflineSettings.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    vm.runInNewContext(code, { exports, require: name => name === 'react' ? { ...React, useState: initial => [Array.isArray(initial) ? [{ id: 'old', kind: 'sale', state: 'conflict', user_id: 1, result: { reason: 'Original retained' } }] : initial, () => {}] }
      : name === './ReconciliationStatus' ? { __esModule: true, default: () => null } : name === 'react/jsx-runtime' ? require(name) : name.includes('AuthContext') ? { useAuth: () => ({ isAdmin: admin }) } : {} });
    const html = renderToStaticMarkup(React.createElement(exports.default, { reconciliationOnly: true }));
    if (admin) {
      assert.match(html, /Vérifier et réessayer/);
      assert.match(html, /Original retained/);
      assert.doesNotMatch(html, /Autoriser le mode|Enregistrer la politique|Empreinte du serveur/);
    } else assert.equal(html, '');
  }
  assert.match(fs.readFileSync(`${__dirname}/src/pages/Settings.tsx`, 'utf8'), /tab === "reseau" && <OfflineSettings reconciliationOnly=/);
});
