const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

test('logout notifies the shop with the captured token without blocking local logout on failure', async () => {
  const file = ts.createSourceFile('AuthContext.tsx', readFileSync(`${__dirname}/src/context/AuthContext.tsx`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'logout') declaration = node;
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(declaration);
  for (const native of [false, true]) {
    const disk = new Map([['ri_token', 'shop-token']]);
    const commands = [], requests = [], state = {};
    const logout = vm.runInNewContext(ts.transpileModule(`(${declaration.getText(file)})`, {}).outputText, {
      localStorage: { getItem: key => disk.get(key), removeItem: key => disk.delete(key) },
      api: { post: async (url, body, config) => {
        requests.push({ url, config });
        await Promise.resolve();
        assert.equal(disk.has('ri_token'), false);
        throw new Error('Network unavailable');
      } },
      desktopOffline: { available: () => native, command: async action => commands.push(action), refresh: async () => {} },
      setRecoveryWarning() {}, setDesktopBound() {}, clearAuthCache() { state.cleared = true; },
      setUser(value) { state.user = value; }, setRights(value) { state.rights = value; },
    });
    logout();
    assert.equal(requests[0].url, '/auth/logout');
    assert.equal(requests[0].config.headers.Authorization, 'Bearer shop-token');
    assert.equal(state.user, null);
    assert.equal(state.rights.length, 0);
    assert.equal(state.cleared, true);
    assert.deepEqual(commands, native ? ['logout'] : []);
    await new Promise(resolve => setImmediate(resolve));
    logout();
    assert.equal(requests.length, 1);
    await new Promise(resolve => setImmediate(resolve));
  }
});
