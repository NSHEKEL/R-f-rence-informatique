const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

test('stale-price refusal restores editable cart; session refusals and unknown outcomes retain exact original', async () => {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(`${__dirname}/src/lib/serverCheckout.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports });
  for (const [status, detail, retained] of [[403, "Vous n'avez pas le droit de modifier le prix de vente", false], [403, 'Compte désactivé', true], [401, 'Invalid', true], [403, undefined, true], [408, 'Timeout', true], [429, 'Retry', true], [500, 'Unknown', true]]) {
    const values = new Map(), disk = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
    const checkout = exports.createServerCheckout(disk, 'shop:cashier');
    const original = { client_id: 'original', items: [{ product_id: 1, unit_price: 50 }] };
    let restores = 0;
    await assert.rejects(checkout.send(original, async () => { throw { response: { status, data: { detail } } }; }, { restore: () => { restores++; } }));
    assert.equal(checkout.hasPending(), retained);
    assert.equal(restores, retained ? 0 : 1);
    const corrected = { ...original, items: [{ product_id: 1, unit_price: 100 }] };
    await checkout.send(corrected, async body => { assert.equal(body.items[0].unit_price, retained ? 50 : 100); return {}; });
  }
});
