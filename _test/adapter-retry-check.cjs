// 适配器重试验收：429 退避重试 / 4xx 不重试 / 中止不重试
// 运行：node _test/adapter-retry-check.cjs
const http = require('http');
const { BaseModelAdapter } = require('../dist/adapters/base-adapter.js');

class TestAdapter extends BaseModelAdapter {
  constructor(baseUrl) {
    super({ id: 'test', name: 'test', apiKey: 'k', baseUrl });
  }
  async validateApiKey() { return true; }
  async listModels() { return []; }
  async *chat() { /* 不用 */ }
}

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}

const hits = { flaky: 0, auth: 0, aborted: 0 };
let server;
let baseUrl;

server = http.createServer((req, res) => {
  const key = req.url.replace(/^\//, '').split('?')[0];
  hits[key] = (hits[key] || 0) + 1;

  if (key === 'flaky') {
    // 前两次 429，第三次成功
    if (hits.flaky < 3) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"rate limited"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (key === 'auth') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"invalid api key"}}');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  const adapter = new TestAdapter(baseUrl);

  console.log('— 429 退避重试 —');
  const t0 = Date.now();
  const res = await adapter.fetchStream(`${baseUrl}/flaky`, { ping: true });
  const ms = Date.now() - t0;
  ok('最终成功', res.ok === true);
  ok('共尝试 3 次', hits.flaky === 3, String(hits.flaky));
  ok('有退避等待（≥500ms）', ms >= 500, `${ms}ms`);
  console.log(`  · 总耗时 ${ms} ms`);

  console.log('— 401 不重试 —');
  let err = null;
  try { await adapter.fetchStream(`${baseUrl}/auth`, {}); } catch (e) { err = e; }
  ok('抛出错误', !!err, String(err && err.message));
  ok('错误信息含状态码', /\[401\]/.test(err?.message || ''), err?.message);
  ok('只请求 1 次', hits.auth === 1, String(hits.auth));

  console.log('— 用户中止不重试 —');
  const controller = new AbortController();
  controller.abort();
  err = null;
  try { await adapter.fetchStream(`${baseUrl}/ok`, {}, controller.signal); } catch (e) { err = e; }
  ok('中止后立即失败', !!err && /中止/.test(err.message), err?.message);
  ok('中止的请求没有发出', (hits.ok || 0) === 0, String(hits.ok || 0));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  server.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('验收异常:', e); server?.close(); process.exit(1); });
