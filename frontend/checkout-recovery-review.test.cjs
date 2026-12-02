const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkoutHarness, queueLibrary, storage } = require('./receipt-queue-harness.cjs');

test('large catalogue photos are never copied into the provisional receipt queue; exact payload survives retry', async () => {
  const image = 'x'.repeat(1024 * 1024);
  const app = checkoutHarness({ cart: [1, 2, 3].map(id => ({ product: { id, image }, quantity: 1 })) });
  await app.click();
  const serialized = JSON.stringify((await app.queue.entries()));
  assert.ok(serialized.length < 10000);
  assert.equal((await app.queue.entries())[0].payload.items.length, 3);
  const requests = [];
  await assert.rejects(app.queue.drain(async body => { requests.push(JSON.stringify(body)); throw Error('lost response'); }));
  await app.queue.drain(async body => { requests.push(JSON.stringify(body)); return { id: 1, reference: 'VNT-1' }; });
  assert.equal(requests[0], requests[1]); assert.equal(app.native.length, 1);
});

test('refused tickets preserve their original customer and lines without a potentially failing customer lookup', async () => {
  for (const customer of [null, { id: 7, name: 'Original customer' }]) {
    const app = checkoutHarness({ customer });
    await app.click();
    await app.queue.drain(async () => { throw { response: { status: 409, data: { detail: 'Packaging changed' } } }; });
    const original = (await app.queue.entries())[0];
    assert.equal(original.sale.customer?.id ?? null, customer?.id ?? null);
    assert.equal(original.sale.items[0].quantity, 1);
    assert.equal(original.state, 'refused');
    assert.equal(app.context.cart.length, 0);
    assert.ok(app.errors.every(message => message === ''));
  }
});

test('uncertain legacy ticket migration preserves the customer and entire draft without a catalogue lookup', async () => {
  const disk = storage(), original = { payload: { client_id: 'legacy', customer_id: 7, items: [{ product_id: 1, quantity: 0.5 }] }, draft: { customer: { id: 7, name: 'Original' } } };
  disk.setItem('ri_server_checkout:' + encodeURIComponent('shop:7'), JSON.stringify(original));
  const migrated = (await queueLibrary.createReceiptQueue(disk, 'shop:7').entries())[0];
  assert.equal(migrated.legacy.draft.customer.name, 'Original');
  assert.equal(migrated.payload.items[0].quantity, 0.5);
});
