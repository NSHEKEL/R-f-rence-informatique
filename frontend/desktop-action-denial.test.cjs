const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');

test('desktop business and write-license denials preserve session; disabled account and invalid token disconnect', async () => {
  for (const [path, status, detail, denied] of [
    ['/sales', 403, 'Licence expirée', false], ['/sales', 403, "Vous n’avez pas le droit de modifier le prix de vente", false],
    ['/sales', 403, 'Compte désactivé', true], ['/auth/me', 403, 'Compte désactivé', true], ['/sales', 401, 'Identifiants invalides', true],
    ['/sales', 503, 'Unavailable', false],
  ]) {
    const exports = {}, removed = [], events = [];
    const transport = { ...axios, create: () => axios.create({ adapter: async config => {
      throw new axios.AxiosError('refused', 'ERR_BAD_RESPONSE', config, undefined, { status, data: { detail }, config });
    } }) };
    const code = ts.transpileModule(fs.readFileSync(`${__dirname}/src/api/client.ts`, 'utf8').replaceAll('import.meta.env.VITE_API_URL', 'undefined'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInNewContext(code, { exports, URL, Event,
      localStorage: { getItem: () => 'token', removeItem: key => removed.push(key) },
      window: { location: { pathname: '/login' }, dispatchEvent: event => events.push(event.type) },
      require: name => name === 'axios' ? { __esModule: true, default: transport } : { desktopOffline: {
        writesEnabled: false, available: () => true, state: () => ({ locked: true }), command: async () => {}, refresh: async () => {},
      } },
    });
    await assert.rejects(exports.default.post(path, {}));
    assert.equal(removed.includes('ri_token'), denied, `${status} ${detail}`);
    assert.equal(events.includes('ri:account-denied'), denied);
  }
});
