// 新增能力验收：后台进程 / gitignore 感知搜索 / 上下文压缩配对保护
// 运行：node _test/agent-capabilities-check.cjs
const Module = require('module');
const os = require('os');
const fs = require('fs');
const path = require('path');

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { getPath: () => os.tmpdir() },
      ipcMain: { handle() {}, on() {} },
      dialog: {}, contextBridge: {}, BrowserWindow: class {},
    };
  }
  return origLoad.apply(this, arguments);
};

const { executeBuiltinTool, getBuiltinToolDefinitions } =
  require('../dist/main/agent/builtin-tools.js');
const { compactForModel } = require('../dist/main/agent/compact.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const defs = getBuiltinToolDefinitions();
  const names = defs.map(d => d.name);

  console.log('— 工具清单 —');
  ok('工具数 = 25', defs.length === 25, String(defs.length));
  ok('含 memory 工具', defs.some((d) => d.name === 'memory'), defs.map((d) => d.name).includes('memory') ? 'memory' : '缺失');
  ok('含 install_skill 工具', defs.some((d) => d.name === 'install_skill'), defs.map((d) => d.name).includes('install_skill') ? 'install_skill' : '缺失');
  for (const n of ['start_process', 'read_process_output', 'kill_process', 'list_processes', 'web_fetch', 'web_search', 'run_diagnostics', 'apply_patch', 'list_skills', 'use_skill']) {
    ok(`有 ${n}`, names.includes(n));
  }
  const schemaTokens = Math.round(JSON.stringify(defs).length / 3.2);
  console.log(`  · schema 约 ${schemaTokens} tokens`);

  console.log('— gitignore 感知搜索 —');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-cap-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n*.log\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'keep.ts'), 'const UNIQUE_TOKEN_XXY = 1;\n', 'utf8');
  fs.writeFileSync(path.join(root, 'ignored', 'skip.ts'), 'const UNIQUE_TOKEN_XXY = 2;\n', 'utf8');
  fs.writeFileSync(path.join(root, 'debug.log'), 'UNIQUE_TOKEN_XXY\n', 'utf8');
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'dep.js'), 'UNIQUE_TOKEN_XXY\n', 'utf8');

  const ctx = { cwd: root };
  let r = await executeBuiltinTool('search_files', { content: 'UNIQUE_TOKEN_XXY' }, ctx);
  ok('命中真实源码', /src[\\/]keep\.ts/.test(r.output), r.output);
  ok('跳过 .gitignore 目录', !/ignored/.test(r.output), r.output);
  ok('跳过 .gitignore 通配 (*.log)', !/debug\.log/.test(r.output), r.output);
  ok('跳过 node_modules', !/node_modules/.test(r.output), r.output);

  r = await executeBuiltinTool('search_files', { query: 'keep', glob: '**/*.ts' }, ctx);
  ok('glob 过滤生效', /keep\.ts/.test(r.output) && !/dep\.js/.test(r.output), r.output);

  console.log('— 仓库根搜索性能 —');
  const repo = path.resolve(__dirname, '..');
  const t0 = Date.now();
  const rs = await executeBuiltinTool('search_files', { content: 'toolCallId' }, { cwd: repo });
  const ms = Date.now() - t0;
  ok(`仓库搜索完成（${ms} ms）`, ms < 3000, `${ms}ms`);

  console.log('— 后台进程生命周期 —');
  const script = path.join(root, 'server.js');
  fs.writeFileSync(script, `
    console.log('boot: ready on 5173');
    let n = 0;
    setInterval(() => console.log('tick ' + (++n)), 150);
  `, 'utf8');

  const startAt = Date.now();
  const started = await executeBuiltinTool('start_process', {
    command: `"${process.execPath}" "${script}"`,
  }, ctx);
  const startMs = Date.now() - startAt;
  ok('start_process 立即返回（<2s）', startMs < 2000, `${startMs}ms · ${started.output.slice(0, 120)}`);
  ok('返回进程 id', /已启动进程 \w+/.test(started.output), started.output.slice(0, 120));
  const id = (/已启动进程 (\w+)/.exec(started.output) || [])[1];

  await sleep(700);
  let out = await executeBuiltinTool('read_process_output', { id, offset: 0, wait_ms: 1000 }, ctx);
  ok('能读到初始输出', /ready on 5173/.test(out.output), out.output.slice(0, 160));
  ok('状态为运行中', /running|运行中/.test(out.output) || /运行中/.test(out.output), out.output.slice(0, 80));
  const nextOffset = Number((/nextOffset=(\d+)/.exec(out.output) || [])[1] || 0);

  const out2 = await executeBuiltinTool('read_process_output', { id, offset: nextOffset, wait_ms: 1200 }, ctx);
  ok('增量读取拿到新日志', /tick/.test(out2.output), out2.output.slice(0, 160));

  const listed = await executeBuiltinTool('list_processes', {}, ctx);
  ok('list_processes 能看到进程', listed.output.includes(id), listed.output);

  const killed = await executeBuiltinTool('kill_process', { id }, ctx);
  ok('kill_process 成功', killed.success, killed.output);
  await sleep(500);
  const after = await executeBuiltinTool('read_process_output', { id, offset: 0, tail: 300 }, ctx);
  ok('kill 后状态不再是 running', !/状态 running/.test(after.output) && !/：running/.test(after.output), after.output.slice(0, 120));

  console.log('— 上下文压缩配对保护 —');
  const messages = [];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: 'user', content: `第 ${i} 轮需求 ` + 'x'.repeat(4000) });
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `call_${i}`, name: 'read_file', arguments: '{}' }] });
    messages.push({ role: 'tool', toolCallId: `call_${i}`, content: 'y'.repeat(4000) });
  }
  const packed = compactForModel(messages, 8000);
  ok('触发了压缩', packed.compacted === true);
  ok('摘要非空', packed.digest.includes('历史对话摘要'), packed.digest.slice(0, 60));
  ok('结果不以孤立 tool 开头', packed.messages[0]?.role !== 'tool', String(packed.messages[0]?.role));
  const last = packed.messages[packed.messages.length - 1];
  ok('结尾不是悬空 tool_calls', !(last?.role === 'assistant' && Array.isArray(last.toolCalls)), JSON.stringify(last)?.slice(0, 80));
  // 配对完整性：每个 tool 消息都能找到前一条 assistant(tool_calls)
  let pairingOk = true;
  for (let i = 0; i < packed.messages.length; i++) {
    const m = packed.messages[i];
    if (m.role !== 'tool') continue;
    const prev = packed.messages[i - 1];
    if (!(prev && prev.role === 'assistant' && (prev.toolCalls || []).some(c => c.id === m.toolCallId))) pairingOk = false;
  }
  ok('tool 结果都有配对的 assistant', pairingOk);
  console.log(`  · 压缩后 ${packed.messages.length} 条 / 丢弃 ${packed.droppedCount} 条`);

  console.log('— 联网工具 —');
  const { htmlToText, webFetch } = require('../dist/main/agent/web-tools.js');
  const text = htmlToText('<html><head><style>b{}</style></head><body><h1>标题</h1><p>foo &amp; bar</p><script>x()</script></body></html>');
  ok('HTML 转文本去标签', text.includes('标题') && text.includes('foo & bar') && !text.includes('x()'), text);
  let blocked = false;
  try { await webFetch('http://127.0.0.1:8090/api/login'); } catch (e) { blocked = /内网|本机/.test(e.message); }
  ok('拒绝访问本机/内网地址（防 SSRF）', blocked);
  let nonHttp = false;
  try { await webFetch('file:///etc/passwd'); } catch (e) { nonHttp = /http/.test(e.message); }
  ok('拒绝非 http(s) 协议', nonHttp);

  console.log('— 诊断闭环 —');
  const t1 = Date.now();
  const diag = await executeBuiltinTool('run_diagnostics', {}, { cwd: repo });
  const diagMs = Date.now() - t1;
  ok('run_diagnostics 可执行', diag.output.length > 0, diag.output.slice(0, 100));
  ok('能解析出错误条目', /发现 \d+ 个问题|诊断通过/.test(diag.output), diag.output.slice(0, 160));
  console.log(`  · 耗时 ${diagMs} ms`);
  console.log('  · 输出前 3 行:');
  console.log(diag.output.split('\n').slice(0, 3).map((l) => `    ${l}`).join('\n'));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
})().catch(e => { console.error('验收异常:', e); process.exit(1); });
