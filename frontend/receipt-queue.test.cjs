const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { performance } = require('node:perf_hooks');
const { queueLibrary: exported, storage, checkoutHarness } = require('./receipt-queue-harness.cjs');
const entry = id => ({ payload: { client_id: id, cash_session_id: 42, items: [{ product_id: 1, quantity: 1 }], paid_amount: 500 }, sale: { id: -1, reference: exported.provisionalReference(id), total: 500, pending_sync: true }, config: { width: '80mm' } });

test('three rapid tickets print before five-second server responses, serially persist as three sales, and never erase the next basket', async () => {
  const app = checkoutHarness(), posted = [], committed = new Map(), latencies = [];
  let inFlight = 0, maximum = 0;
  const post = async payload => {
    maximum = Math.max(maximum, ++inFlight); posted.push(payload.client_id);
    await new Promise(resolve => setTimeout(resolve, 5000)); inFlight--;
    if (!committed.has(payload.client_id)) committed.set(payload.client_id, { id: committed.size + 1, reference: `VNT-${committed.size + 1}` });
    return committed.get(payload.client_id);
  };
  let sending;
  for (let index = 0; index < 3; index++) {
    app.context.cart = [{ product: { id: index + 1 }, quantity: 1 }];
    latencies.push(await app.click());
    sending = app.queue.drain(post);
  }
  assert.equal(app.native.length, 3); assert.equal(committed.size, 0);
  app.context.cart = [{ product: { id: 99 }, quantity: 3 }];
  await sending; await app.printPending();
  assert.equal(app.context.cart[0].product.id, 99); assert.equal(app.native.length, 3);
  assert.equal(maximum, 1); assert.equal(committed.size, 3); assert.equal(posted.length, 3);
  assert.ok((await app.queue.entries()).every(row => row.state === 'confirmed' && row.official.reference));
  assert.ok(Math.max(...latencies) < 50);
  console.log(`RECEIPT_QUEUE_SLOW_OK server_ms=5000 tickets=3 immediate_print_calls=${app.native.length} sales=${committed.size} duplicates=0 max_in_flight=${maximum} click_to_print_call_max_ms=${Math.max(...latencies).toFixed(2)}`);
});
test('snapshot is immutable, reload retains print claims, and a lost response retries the exact id without another print', async () => {
  const disk = storage(), queue = exported.createReceiptQueue(disk, 'shop:7'), snapshot = entry('stable');
  const inserting = queue.enqueue(snapshot); snapshot.payload.items[0].quantity = 999; await inserting;
  assert.equal((await queue.entries())[0].payload.items[0].quantity, 1);
  assert.equal(await queue.claimPrint('stable'), true);
  const committed = new Map(); let attempts = 0;
  const post = async payload => {
    committed.set(payload.client_id, { id: 1, reference: 'VNT-1' });
    if (++attempts === 1) throw Error('response lost after commit');
    return committed.get(payload.client_id);
  };
  await assert.rejects(queue.drain(post));
  const reloaded = exported.createReceiptQueue(disk, 'shop:7');
  assert.equal(await reloaded.claimPrint('stable'), false);
  await reloaded.drain(post);
  assert.equal(committed.size, 1); assert.equal(attempts, 2);
  assert.equal((await reloaded.entries())[0].official.reference, 'VNT-1');
});
test('a business refusal is retained for admin reconciliation without stopping later sales', async () => {
  const queue = exported.createReceiptQueue(storage(), 'shop:7');
  await queue.enqueue(entry('refused')); await queue.enqueue(entry('accepted'));
  await queue.drain(async payload => {
    if (payload.client_id === 'refused') throw { response: { status: 403, data: { detail: 'Prix refusé' } } };
    return { id: 2, reference: 'VNT-2' };
  });
  assert.equal((await queue.entries())[0].state, 'refused');
  assert.equal((await queue.entries())[0].reason, 'Prix refusé');
  assert.equal((await queue.entries())[1].state, 'confirmed');
  await queue.update('refused', { state: 'reviewed', reason: 'Pièces vérifiées par administrateur' });
  assert.equal((await queue.entries()).length, 2);
  const admin = fs.readFileSync(`${__dirname}/src/components/ReceiptQueueSettings.tsx`, 'utf8');
  assert.match(admin, /if \(!isAdmin\) return null/);
  assert.match(admin, /Vérifier et réessayer/); assert.match(admin, /Classer vérifié/);
  assert.doesNotMatch(fs.readFileSync(`${__dirname}/src/components/ReceiptQueueHost.tsx`, 'utf8'), /alert\(|prompt\(|setError/);
});
test('legacy migration preserves the entire original before removing the single-ticket key, without reprinting an uncertain receipt', async () => {
  const disk = storage(), key = 'ri_server_checkout:' + encodeURIComponent('shop:7');
  const original = { payload: entry('legacy').payload, draft: { note: 'Original à conserver', cart: [1, 2] } };
  disk.setItem(key, JSON.stringify(original));
  const queue = exported.createReceiptQueue(disk, 'shop:7'), [migrated] = await queue.entries();
  assert.equal(disk.getItem(key), null);
  assert.equal(JSON.stringify(migrated.legacy), JSON.stringify(original));
  assert.equal(migrated.sale, undefined);
  assert.equal((await exported.createReceiptQueue(disk, 'shop:7').entries()).length, 1);
});
test('empty queue, invalid entry, storage failure and corrupt migration preserve originals', async () => {
  const disk = storage(), queue = exported.createReceiptQueue(disk, 'shop:7');
  await queue.drain(() => assert.fail('empty queue must not send'));
  await assert.rejects(queue.enqueue({ payload: { client_id: '', items: [] } }));
  const key = 'ri_server_checkout:' + encodeURIComponent('shop:bad');
  disk.setItem(key, '{broken');
  await assert.rejects(exported.createReceiptQueue(disk, 'shop:bad').entries());
  assert.equal(disk.getItem(key), '{broken');
  const full = { ...storage(), setItem() { throw Error('quota'); } };
  await assert.rejects(exported.createReceiptQueue(full, 'shop:7').enqueue(entry('full')), /quota/);
});
test('independent workstation queues submit distinct ids to one server without duplicates', async () => {
  const queues = [exported.createReceiptQueue(storage(), 'shop:7'), exported.createReceiptQueue(storage(), 'shop:8')];
  const committed = new Map();
  for (const [index, queue] of queues.entries()) await queue.enqueue(entry(`workstation-${index}`));
  await Promise.all(queues.map(queue => queue.drain(async payload => {
    await new Promise(setImmediate);
    if (!committed.has(payload.client_id)) committed.set(payload.client_id, { id: committed.size + 1, reference: `VNT-${committed.size + 1}` });
    return committed.get(payload.client_id);
  })));
  assert.equal(committed.size, 2);
});
test('two readers cannot claim the same persisted print; simultaneous confirmation preserves the claim', async () => {
  const disk = storage(), left = exported.createReceiptQueue(disk, 'shop:7'), right = exported.createReceiptQueue(disk, 'shop:7');
  await left.enqueue(entry('atomic'));
  const claims = await Promise.all([left.claimPrint('atomic'), right.claimPrint('atomic')]);
  assert.equal(claims.filter(Boolean).length, 1);
  await Promise.all([left.confirm('atomic', { id: 1, reference: 'VNT-1' }), right.claimPrint('atomic')]);
  const [saved] = await left.entries();
  assert.equal(saved.state, 'confirmed'); assert.ok(saved.printStarted);
});
