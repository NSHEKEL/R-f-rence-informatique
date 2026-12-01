const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

test('write-license and unknown pre-routing refusals cannot erase an unconfirmed sale after reload', async () => {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(`${__dirname}/src/lib/serverCheckout.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports });
  for (const detail of ['Votre licence EasyGest a expiré.', 'Installation révoquée', 'Unknown middleware refusal']) {
    const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
    const original = { client_id: 'original', items: [{ product_id: 1, quantity: 0.5 }], payment_method: 'Crédit' };
    const checkout = exports.createServerCheckout(storage, 'shop:cashier');
    await assert.rejects(checkout.send(original, async () => { throw Error('committed but response lost'); }));
    const restarted = exports.createServerCheckout(storage, 'shop:cashier');
    await assert.rejects(restarted.send(undefined, async () => { throw { response: { status: 403, data: { detail } } }; }, { restore() { assert.fail('Middleware refusal is not a sale rejection'); } }));
    assert.equal(restarted.hasPending(), true);
    await restarted.send({ ...original, client_id: 'changed', payment_method: 'Espèces' }, async body => {
      assert.equal(JSON.stringify(body), JSON.stringify(original));
      return { id: 1 };
    });
    assert.equal(restarted.hasPending(), false);
  }
});
