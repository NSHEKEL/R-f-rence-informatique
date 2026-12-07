const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const lib = {};
vm.runInNewContext(ts.transpileModule(readFileSync(`${__dirname}/src/lib/whatsapp.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: lib });
test('keeps the leading 0 of Ivorian numbers', () => {
  for (const input of ['0710069059', '07 10 06 90 59', '+225 07 10 06 90 59', '2250710069059', '002250710069059'])
    assert.equal(lib.whatsappNumber(input), '2250710069059', input);
  assert.equal(lib.whatsappNumber(''), '');
  assert.equal(lib.whatsappLink('0710069059'), 'https://wa.me/2250710069059');
});
