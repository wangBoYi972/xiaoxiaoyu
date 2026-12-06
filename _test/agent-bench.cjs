// Agent 能力基准探针（临时件）
// 目的：用真实数据量化 builtin-tools 的短板，而不是靠读代码猜。
// 运行：node _test/agent-bench.cjs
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

const REPO = path.resolve(__dirname, '..');
const ctx = { cwd: REPO };
const results = [];
function rec(name, value, note) {
  results.push({ name, value, note });
  console.log(`  ${name}: ${value}${note ? '  ' + note : ''}`);
}

(async () => {
  console.log('=== 1. 工具 schema 体积 ===');
  const defs = getBuiltinToolDefinitions();
  const schemaChars = JSON.stringify(defs).length;
  rec('工具数', defs.length);
  rec('schema 字符数', schemaChars, `≈ ${Math.round(schemaChars / 3.2)} tokens（每轮都随请求发送）`);

  console.log('\n=== 2. 内容搜索性能（search_files, 仓库根）===');
  let t = Date.now();
  const s1 = await executeBuiltinTool('search_files', { content: 'toolCallId' }, ctx);
  const msRepo = Date.now() - t;
  rec('仓库根搜索耗时', `${msRepo} ms`, `命中 ${(s1.output.match(/\n/g) || []).length + 1} 行`);

  t = Date.now();
  const s2 = await executeBuiltinTool('search_files', { content: 'toolCallId', path: 'src' }, ctx);
  const msSrc = Date.now() - t;
  rec('仅 src 搜索耗时', `${msSrc} ms`, `命中 ${(s2.output.match(/\n/g) || []).length + 1} 行`);

  console.log('\n=== 3. search_files 是否遵守 .gitignore ===');
  const gitignore = fs.existsSync(path.join(REPO, '.gitignore'))
    ? fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
    : [];
  rec('.gitignore 条目数', gitignore.length);
  const ignored = gitignore.filter(g => !g.startsWith('!') && !g.startsWith('#')).slice(0, 5);
  rec('忽略规则样例', ignored.join(' | ') || '(无)');
  // 探针：gitignore 里若有 release/datasets，搜索是否仍会进入
  const inOutput = /[\\/](release|datasets|data|logs)[\\/]/.test(s1.output);
  rec('搜索是否进入 gitignore 目录', inOutput ? '是（未遵守）' : '否');

  console.log('\n=== 4. edit_file 容错性 ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-bench-'));
  const f = path.join(tmp, 'sample.ts');
  fs.writeFileSync(f, 'function a() {\n  const x = 1;\n  return x;\n}\n', 'utf8');
  const tctx = { cwd: tmp };

  // 4a. 缩进只差一个空格（模型常见的输出错误）
  let r = await executeBuiltinTool('edit_file', {
    path: 'sample.ts',
    old_string: 'function a() {\n const x = 1;\n  return x;\n}', // 少一个空格
    new_string: 'function a() {\n  const x = 2;\n  return x;\n}',
  }, tctx);
  rec('缩进差 1 空格', r.success ? '成功（有容错）' : '失败 ' + JSON.stringify(r.output).slice(0, 90));

  // 4b. 换行符 CRLF
  fs.writeFileSync(f, 'line1\r\nline2\r\n', 'utf8');
  r = await executeBuiltinTool('edit_file', {
    path: 'sample.ts', old_string: 'line1\nline2', new_string: 'line1\nline2changed',
  }, tctx);
  rec('CRLF 文件用 LF 匹配', r.success ? '成功（有容错）' : '失败 ' + JSON.stringify(r.output).slice(0, 90));

  // 4c. 是否有多文件补丁
  rec('多文件原子补丁工具', getBuiltinToolDefinitions().some(d => /patch|apply/i.test(d.name)) ? '有' : '无');
  // 4d. 是否有联网工具
  rec('联网工具 web_fetch/search', getBuiltinToolDefinitions().some(d => /web|fetch|search_web/i.test(d.name)) ? '有' : '无');
  // 4e. 是否有诊断工具
  rec('诊断工具 lint/diagnostics', getBuiltinToolDefinitions().some(d => /lint|diagnos|typecheck/i.test(d.name)) ? '有' : '无');
  // 4f. 是否有后台进程工具
  rec('后台进程工具', getBuiltinToolDefinitions().some(d => /process|background|server/i.test(d.name)) ? '有' : '无');

  console.log('\n=== 5. run_command 长任务行为（模拟 dev server）===');
  const script = path.join(tmp, 'server.js');
  fs.writeFileSync(script, `
    console.log('server: listening on 5173');
    setInterval(() => console.log('tick'), 200);
  `, 'utf8');
  const t3 = Date.now();
  const cmd = await executeBuiltinTool('run_command', {
    command: `"${process.execPath}" "${script}"`,
    timeout_ms: 3000,
  }, tctx);
  const msCmd = Date.now() - t3;
  rec('阻塞时长', `${msCmd} ms`, '期间 Agent 完全停住，无法继续推理');
  rec('是否拿到早期输出', /listening on 5173/.test(cmd.output) ? '是' : '否（进程被杀，输出丢失）');
  rec('是否返回进程句柄', /pid|handle/i.test(cmd.output) ? '是' : '否（无法 kill / 无法继续读日志）');
  rec('命令退出状态', cmd.success ? 'success' : 'failure');
  console.log('  输出片段:', JSON.stringify(cmd.output.slice(0, 160)));

  console.log('\n=== 6. read_file 重复读取是否有缓存 ===');
  const big = path.join(REPO, 'src', 'main', 'agent', 'agent-runner.ts');
  const t4 = Date.now();
  const a = await executeBuiltinTool('read_file', { path: 'src/main/agent/agent-runner.ts' }, ctx);
  const d1 = Date.now() - t4;
  const t5 = Date.now();
  const b = await executeBuiltinTool('read_file', { path: 'src/main/agent/agent-runner.ts' }, ctx);
  const d2 = Date.now() - t5;
  rec('首次读取', `${d1} ms / ${a.output.length} 字符`);
  rec('二次读取', `${d2} ms / ${b.output.length} 字符`, '内容相同 → 无去重，双倍占用上下文');

  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('\n=== 汇总 ===');
  console.log(JSON.stringify({
    schemaTokens: Math.round(schemaChars / 3.2),
    searchRepoMs: msRepo,
    searchSrcMs: msSrc,
    blockingCmdMs: msCmd,
    tools: defs.map(d => d.name),
  }, null, 2));
})().catch(e => { console.error('探针失败:', e); process.exit(1); });
