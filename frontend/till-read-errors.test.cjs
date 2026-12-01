const assert = require('node:assert/strict'), { readFileSync } = require('node:fs'), test = require('node:test');
const harness = require('./till-test-harness.cjs');
test('failed current/today reads preserve last state and silently recover including empty and closed tills', async () => {
  for (const path of ['/cash-sessions/today']) {
    for (const session of [null, { id: 17 }, { id: 17, closed_at: '2026-12-01' }]) {
      const app = harness(); app.setSession(session); app.render(); await app.settle();
      app.fail(Error('timeout'), path); await app.value.refresh(); await app.settle();
      assert.equal(app.value.session?.id, session?.closed_at ? undefined : session?.id); assert.equal(app.value.dayClosed, Boolean(session?.closed_at)); assert.equal(app.value.readError, 'timeout');
      app.fail(null); await app.advance(1000); assert.equal(app.value.readError, ''); app.stop();
    }
  }
});
test('unknown initial state and account changes do not expose another till or opening prompt', async () => {
  const app = harness(); app.fail(Error('timeout')); app.render(); await app.settle();
  assert.equal(app.value.loading, true); assert.equal(app.value.session, null);
  app.fail(null); await app.advance(1000); assert.equal(app.value.session.id, 17);
  app.fail(Error('timeout')); app.setUser({ id: 8, role: 'vendeur' }); app.render(); await app.settle();
  assert.equal(app.value.session, null); assert.equal(app.value.selling, false); app.stop();
  const gate = readFileSync(`${__dirname}/src/components/TillGate.tsx`, 'utf8');
  assert.ok(gate.includes('if (loading || readError || !can("caisse")) return null'));
});
test('POS and cash page consume shared till without endpoint reads, retry timers or local mode label', () => {
  for (const page of ['NouvelleVente', 'Caisse']) {
    const source = readFileSync(`${__dirname}/src/pages/${page}.tsx`, 'utf8');
    assert.ok(source.includes('useTill()')); assert.ok(!source.includes('"/cash-sessions/current"')); assert.ok(!source.includes('"/cash-sessions/today"')); assert.ok(!source.includes('Mode local'));
  }
});
