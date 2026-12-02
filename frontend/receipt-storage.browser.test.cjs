const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn } = require('node:child_process');
const ts = require('typescript');
const edge = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

test('real WebView-family IndexedDB persists snapshots across reload and atomically claims one print', { skip: !fs.existsSync(edge), timeout: 60000 }, async () => {
  const compile = file => ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src/lib', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const html = `<script>globalThis.storageLibrary={};(function(exports){${compile('receiptStorage.ts')}})(storageLibrary);globalThis.queueLibrary={};(function(exports,require){${compile('receiptQueue.ts')}})(queueLibrary,()=>storageLibrary);</script>`;
  const server = http.createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end(html); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const home = process.env.EASYGEST_TEST_HOME || path.join(require('node:os').homedir(), 'EasyGestTests');
  fs.mkdirSync(home, { recursive: true });
  const profile = fs.mkdtempSync(path.join(home, 'receipt-browser-'));
  const child = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  try {
    const url = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(Error('Edge did not expose a debugging endpoint')), 15000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', code => { clearTimeout(timer); reject(Error(`Edge exited ${code}`)); });
      child.stderr.on('data', chunk => {
        output += chunk;
        const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    socket = new WebSocket(url);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let next = 0;
    const pending = new Map();
    const loaded = [];
    socket.onmessage = event => {
      const message = JSON.parse(event.data), wait = pending.get(message.id);
      if (message.method === 'Page.loadEventFired') loaded.splice(0).forEach(resolve => resolve());
      if (wait) { pending.delete(message.id); clearTimeout(wait.timer); message.error ? wait.reject(Error(JSON.stringify(message.error))) : wait.resolve(message.result); }
    };
    function call(method, params = {}, sessionId) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 20000);
        pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    }
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    const initialLoad = new Promise(resolve => loaded.push(resolve));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}` }, sessionId);
    await initialLoad;
    async function evaluate(expression) {
      const result = await call('Runtime.evaluate', { expression: `(async()=>{for(let n=0;n<100&&!globalThis.queueLibrary;n++)await new Promise(r=>setTimeout(r,20));return (${expression});})()`, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    const first = await evaluate(`(async()=>{
      const storage=storageLibrary.durableReceiptStorage();
      const left=queueLibrary.createReceiptQueue(storage,'browser:7'),right=queueLibrary.createReceiptQueue(storage,'browser:7');
      await left.entries();
      const times=[];
      for(let i=0;i<3;i++){
        const start=performance.now();
        await left.enqueue({payload:{client_id:'browser-'+i,cash_session_id:42,items:[{product_id:1,quantity:1}]},sale:{id:-i,reference:'T-BROWSER-'+i,total:500},config:{width:'80mm'}});
        if(!await left.claimPrint('browser-'+i))throw Error('missing print claim');
        times.push(performance.now()-start);
      }
      await left.enqueue({payload:{client_id:'atomic',items:[{product_id:1,quantity:1}]}});
      const claims=await Promise.all([left.claimPrint('atomic'),right.claimPrint('atomic')]);
      await Promise.all([left.confirm('atomic',{id:9,reference:'VNT-9'}),right.claimPrint('atomic')]);
      return {times,claims,entries:await left.entries()};
    })()`);
    assert.equal(first.entries.length, 4); assert.equal(first.claims.filter(Boolean).length, 1);
    assert.equal(first.entries.find(entry => entry.payload.client_id === 'atomic').official.reference, 'VNT-9');
    const reloaded = new Promise(resolve => loaded.push(resolve));
    await call('Page.reload', {}, sessionId); await reloaded;
    const second = await evaluate(`(async()=>{const queue=queueLibrary.createReceiptQueue(storageLibrary.durableReceiptStorage(),'browser:7');return {entries:await queue.entries(),reprint:await queue.claimPrint('browser-0')};})()`);
    assert.equal(second.entries.length, 4); assert.equal(second.reprint, false);
    assert.equal(second.entries.filter(entry => entry.printStarted).length, 4);
    console.log(`INDEXEDDB_BROWSER_OK tickets=4 persisted_after_reload=true atomic_print_claims=1 warm_enqueue_to_claim_max_ms=${Math.max(...first.times).toFixed(2)} profile=${profile}`);
    await call('Browser.close').catch(() => {});
  } finally {
    socket?.close(); child.kill(); await new Promise(resolve => server.close(resolve));
  }
});
