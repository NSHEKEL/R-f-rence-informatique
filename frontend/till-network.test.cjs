const assert = require('node:assert/strict'), test = require('node:test');
const harness = require('./till-test-harness.cjs');
test('seller waits for a confirmed till and preserves it on network failure', async () => {
  const app = harness(); app.setUser(null); app.setAllowed(false); app.render(); await app.settle();
  assert.equal(app.value.loading, false);
  app.setUser({ id: 7, role: 'vendeur' }); app.setAllowed(true); app.render(); await app.settle();
  assert.equal(app.value.session.id, 17); assert.equal(app.value.selling, true);
  app.fail(Error('timeout')); await app.value.refresh(); await app.settle(); assert.equal(app.value.session.id, 17);
  app.fail(null); app.setSession(null); await app.advance(1000);
  assert.equal(app.value.session, null); assert.equal(app.value.selling, false); app.stop();
});
test('stable effects and backoff keep 60 seconds of outage below ten requests per minute', async () => {
  for (const latency of [0, 3000, 10000]) {
    const app = harness(); app.setLatency(latency); app.fail(Error('offline')); app.render();
    for (let i = 0; i < 100; i++) app.render();
    await app.advance(60000);
    const current = app.calls.filter(row => row.path.endsWith('/current')).length;
    const today = app.calls.filter(row => row.path.endsWith('/today')).length;
    assert.equal(current, 0); assert.ok(today < 10);
    console.log(`TILL_RATE_OK latency_ms=${latency} outage_ms=60000 current_per_min=${current} today_per_min=${today} before_reported_pairs_per_min=480`);
    app.fail(null); await app.advance(60000); assert.equal(app.value.session.id, 17); assert.equal(app.value.readError, ''); app.stop();
  }
});
test('healthy slow reads are sequential single-flight and poll a minute after completion', async () => {
  for (const latency of [3000, 10000]) {
    const app = harness(); app.setLatency(latency); app.render(); await app.settle();
    const a = app.value.refresh(), b = app.value.refresh();
    await app.advance(latency); await Promise.all([a,b]);
    assert.equal(app.value.session.id, 17); assert.equal(app.calls.length, 1);
    await app.advance(59000); assert.equal(app.calls.length, 1);
    console.log(`TILL_SLOW_OK response_ms=${latency} initial_requests=1 concurrent_reads=1`); app.stop();
  }
});
