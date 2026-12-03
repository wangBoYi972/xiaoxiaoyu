// sampling 配额 / MCP 日志与参数补全 / MCP 白名单通配 / 跨文件分层诊断
// 运行：node _test/agent-hardening-check.cjs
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

const {
  SamplingBudget, SamplingQuotaExceeded, normalizeQuota, loadQuotaFromSettings,
  DEFAULT_SAMPLING_QUOTA,
} = require('../dist/main/agent/sampling-budget.js');
const { MCPManager } = require('../dist/main/mcp/mcp-client.js');
const { registerMcpTools } = require('../dist/main/agent/mcp-tools.js');
const {
  skillAllowsMcpTool, skillHasMcpGrant, invalidateSkillCache,
} = require('../dist/main/agent/skill-loader.js');
const { __setPermissionConfigForTest, checkSkillScope } = require('../dist/main/agent/permissions.js');
const {
  getFileDiagnostics, getAffectedDiagnostics, disposeServices,
} = require('../dist/main/agent/ts-service.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `xxy-${tag}-`));
const clean = (dirs) => {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
};
const fakeServer = path.join(__dirname, 'fixtures', 'fake-mcp-server.cjs');

(async () => {
  // ============ 1. sampling 配额 ============
  console.log('— sampling 配额（单轮次数 + token 双上限）—');

  const n1 = normalizeQuota({ maxCalls: '-3', maxTokens: '-5' });
  ok('配额下限被夹住（0 表示禁用）', n1.maxCalls === 0 && n1.maxTokens === 1, JSON.stringify(n1));
  const n2 = normalizeQuota({ maxCalls: '999', maxTokens: '9999999' });
  ok('配额上限被夹住', n2.maxCalls === 50 && n2.maxTokens === 200000, JSON.stringify(n2));
  const n3 = normalizeQuota(null);
  ok('缺省值正确', n3.maxCalls === DEFAULT_SAMPLING_QUOTA.maxCalls && n3.maxTokens === DEFAULT_SAMPLING_QUOTA.maxTokens);
  ok('用户设的严格上限不会被抬高', normalizeQuota({ maxTokens: '100' }).maxTokens === 100);

  const b0 = new SamplingBudget({ maxCalls: 0, maxTokens: 1000 });
  ok('maxCalls=0 时直接禁用', !b0.tryReserve(10).ok);

  const b1 = new SamplingBudget({ maxCalls: 2, maxTokens: 100_000 });
  ok('第 1 次放行', b1.tryReserve(10).ok);
  ok('第 2 次放行', b1.tryReserve(10).ok);
  const third = b1.tryReserve(10);
  ok('第 3 次被次数上限拒绝', !third.ok && /单轮上限/.test(third.reason || ''), third.reason);

  const b2 = new SamplingBudget({ maxCalls: 10, maxTokens: 100 });
  ok('token 够时放行', b2.tryReserve(60).ok);
  const over = b2.tryReserve(60);
  ok('token 不够时拒绝', !over.ok && /token 预算/.test(over.reason || ''), over.reason);
  ok('拒绝时已用 token 不被扣减', over.usedTokens === 60, String(over.usedTokens));

  // 并发预占：服务器同时发 5 个，不能全部通过（异步检查的经典坑）
  const b3 = new SamplingBudget({ maxCalls: 2, maxTokens: 100_000 });
  const results = Array.from({ length: 5 }, () => b3.tryReserve(5));
  ok('并发 5 个只放行 2 个', results.filter((r) => r.ok).length === 2,
    String(results.filter((r) => r.ok).length));

  ok('estimateCost 至少为 1', SamplingBudget.estimateCost(0, 0) >= 1);
  ok('estimateCost 含输入粗估', SamplingBudget.estimateCost(300, 512) >= 612,
    String(SamplingBudget.estimateCost(300, 512)));
  ok('SamplingQuotaExceeded 带 -32000', new SamplingQuotaExceeded('x').code === -32000);

  const settingsQuota = loadQuotaFromSettings();
  ok('设置读取失败时退回默认值', settingsQuota.maxCalls >= 1 && settingsQuota.maxTokens >= 256,
    JSON.stringify(settingsQuota));

  // ============ 2. MCP logging ============
  console.log('\n— MCP 服务端日志（setLevel + notifications/message）—');
  const logManager = new MCPManager();
  await logManager.addServer({
    id: 'log-srv', name: 'log-srv', command: process.execPath, args: [fakeServer, '--logging'],
  });
  ok('声明了 logging 能力', logManager.hasLoggingSupport());

  const levelTool = await logManager.callTool('log-srv', 'last_log_level', {});
  const levelText = JSON.stringify(levelTool);
  ok('初始化后自动下发了 logging/setLevel', /info/.test(levelText), levelText.slice(0, 160));

  await logManager.setLogLevel('debug');
  const afterDebug = JSON.stringify(await logManager.callTool('log-srv', 'last_log_level', {}));
  ok('可切换为 debug', /debug/.test(afterDebug), afterDebug.slice(0, 120));

  await sleep(250);
  const allLogs = logManager.getLogs({ level: 'debug', limit: 50 });
  ok('收到服务器推送的日志', allLogs.length >= 2, String(allLogs.length));
  ok('错误日志被单独记录', allLogs.some((e) => e.level === 'error' && /ECONNREFUSED|数据库连接失败/.test(e.message)),
    JSON.stringify(allLogs.map((e) => e.level)));
  ok('日志带 logger 名', allLogs.some((e) => e.source === 'db'), JSON.stringify(allLogs.map((e) => e.source)));

  const errOnly = logManager.getLogs({ level: 'error', limit: 50 });
  ok('按级别过滤（error 以上）', errOnly.length >= 1 && errOnly.every((e) => e.level === 'error'),
    JSON.stringify(errOnly.map((e) => e.level)));

  // ============ 3. MCP completions ============
  console.log('\n— MCP 参数补全（completion/complete）—');
  const cmpManager = new MCPManager();
  await cmpManager.addServer({
    id: 'cmp-srv', name: 'cmp-srv', command: process.execPath, args: [fakeServer, '--completions'],
  });
  ok('声明了 completions 能力', cmpManager.hasCompletionSupport());

  const full = await cmpManager.completeArgument({
    ref: { type: 'ref/prompt', name: 'review' },
    argument: { name: 'target' },
  });
  ok('返回候选值', full.values.length === 3, JSON.stringify(full.values));
  ok('候选值正确', full.values.includes('src/a.ts'), JSON.stringify(full.values));

  const partial = await cmpManager.completeArgument({
    ref: { type: 'ref/prompt', name: 'review' },
    argument: { name: 'target', value: 'src/a' },
  });
  ok('按已输入前缀过滤', partial.values.length === 1 && partial.values[0] === 'src/a.ts',
    JSON.stringify(partial.values));

  const unsupported = await cmpManager.completeArgument({
    ref: { type: 'ref/prompt', name: 'review' },
    argument: { name: 'x' },
    serverId: 'log-srv',
  });
  ok('不支持时给出原因而不是抛错', !!unsupported.reason, JSON.stringify(unsupported));

  // 工具层：mcp_complete / mcp_server_logs 应被注册且可调用
  const registered = new Map();
  const fakeService = {
    registerTool(tool) { registered.set(tool.id, tool); },
  };
  const summary = registerMcpTools(fakeService, cmpManager, {});
  ok('注册了 mcp_complete', registered.has('mcp_complete'));
  ok('未声明 logging 的服务器不注册 mcp_server_logs', !registered.has('mcp_server_logs'));

  const completeOut = await registered.get('mcp_complete').invoke({ argument: 'target', name: 'review', ref_type: 'prompt' });
  ok('mcp_complete 返回候选列表', completeOut.success && /src\/a\.ts/.test(completeOut.output),
    completeOut.output.slice(0, 120));
  ok('summary 记录了补全能力', summary.completionCount === 1);

  const logRegistered = new Map();
  registerMcpTools({ registerTool: (t) => logRegistered.set(t.id, t) }, logManager, {});
  ok('声明 logging 时注册 mcp_server_logs', logRegistered.has('mcp_server_logs'));
  const logsOut = await logRegistered.get('mcp_server_logs').invoke({ level: 'error' });
  ok('mcp_server_logs 能取到错误日志', logsOut.success && /数据库连接失败|ECONNREFUSED/.test(logsOut.output),
    logsOut.output.slice(0, 160));

  await logManager.removeServer('log-srv');
  await cmpManager.removeServer('cmp-srv');

  // ============ 4. MCP 白名单通配 ============
  console.log('\n— 技能对 MCP 工具的授权通配 —');
  const grantOf = (tools) => ({ skillId: 's', skillName: 'demo', tools, commands: [] });

  ok('mcp:* 放行任意服务器任意工具',
    skillAllowsMcpTool(grantOf(['mcp:*']), 'github', 'create_issue'));
  ok('mcp:<server>:* 只放行该服务器',
    skillAllowsMcpTool(grantOf(['mcp:github:*']), 'github', 'create_issue')
    && !skillAllowsMcpTool(grantOf(['mcp:github:*']), 'slack', 'post_message'));
  ok('mcp:<server>:<tool> 精确匹配',
    skillAllowsMcpTool(grantOf(['mcp:github:create_issue']), 'github', 'create_issue')
    && !skillAllowsMcpTool(grantOf(['mcp:github:create_issue']), 'github', 'delete_repo'));
  ok('服务器名大小写不敏感',
    skillAllowsMcpTool(grantOf(['mcp:GitHub:*']), 'github', 'create_issue'));
  ok('兼容裸工具名写法',
    skillAllowsMcpTool(grantOf(['create_issue']), 'github', 'create_issue'));
  ok('* 也放行 MCP', skillAllowsMcpTool(grantOf(['*']), 'a', 'b'));
  ok('没声明就拒绝', !skillAllowsMcpTool(grantOf(['read_file']), 'github', 'create_issue'));
  ok('mcp_call_tool 视为任意 MCP 授权', skillHasMcpGrant(grantOf(['mcp_call_tool'])));
  ok('普通工具不算 MCP 授权', !skillHasMcpGrant(grantOf(['read_file'])));

  __setPermissionConfigForTest({ mode: 'workspace-write', rules: [], skillScope: 'strict' });
  const scopeGrant = grantOf(['mcp:github:*']);
  ok('checkSkillScope 放行已声明的服务器',
    checkSkillScope(scopeGrant, 'create_issue', undefined, { serverName: 'github' }).allowed);
  const denied = checkSkillScope(scopeGrant, 'post_message', undefined, { serverName: 'slack' });
  ok('checkSkillScope 拒绝未声明的服务器', !denied.allowed);
  ok('拒绝信息给出修复办法', /mcp:slack:\*|mcp:slack:post_message/.test(denied.reason || ''),
    (denied.reason || '').slice(0, 200));
  ok('入口 mcp_call_tool 在有 MCP 授权时放行',
    checkSkillScope(scopeGrant, 'mcp_call_tool').allowed);
  ok('入口 mcp_call_tool 在无 MCP 授权时拒绝',
    !checkSkillScope(grantOf(['read_file']), 'mcp_call_tool').allowed);
  ok('只读 MCP 枚举工具不受影响',
    checkSkillScope(grantOf(['read_file']), 'mcp_list_tools').allowed);
  __setPermissionConfigForTest(null);

  // ============ 5. 跨文件分层诊断 ============
  console.log('\n— 跨文件诊断分层与层数上限 —');
  const ws = tmpDir('depth');
  fs.writeFileSync(path.join(ws, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
    include: ['*.ts'],
  }));
  fs.writeFileSync(path.join(ws, 'a.ts'), 'export function greet() { return 1; }\n');
  fs.writeFileSync(path.join(ws, 'b.ts'), "import { greet } from './a';\nexport const v = greet();\n");
  fs.writeFileSync(path.join(ws, 'c.ts'), "import { v } from './b';\nexport const w: number = v;\n");
  fs.writeFileSync(path.join(ws, 'd.ts'), "import { w } from './c';\nexport const x = w;\n");
  fs.writeFileSync(path.join(ws, 'e.ts'), "import { x } from './d';\nexport const y = x;\n");

  ok('改动前全绿', getFileDiagnostics(ws, 'a.ts').diagnostics.length === 0
    && getFileDiagnostics(ws, 'c.ts').diagnostics.length === 0);
  // 同时制造两种破坏：b 少传参数（near）、c 拿到 string 赋给 number（far）
  fs.writeFileSync(path.join(ws, 'a.ts'), 'export function greet(name: string) { return name; }\n');
  ok('改 a 后 a 自身仍干净', getFileDiagnostics(ws, 'a.ts').diagnostics.length === 0);

  const d1 = getAffectedDiagnostics(ws, 'a.ts', { depth: 1, maxFiles: 10, budgetMs: 3000 });
  ok('1 层抓到 b 的调用错误', d1.diagnostics.some((x) => x.file === 'b.ts' && x.code === 2554),
    JSON.stringify(d1.diagnostics.map((x) => `${x.file}:TS${x.code}`)));
  ok('1 层抓不到 c', !d1.diagnostics.some((x) => x.file === 'c.ts'));

  const d2 = getAffectedDiagnostics(ws, 'a.ts', { depth: 2, maxFiles: 10, budgetMs: 3000 });
  ok('2 层抓到 c 的链式类型错误', d2.diagnostics.some((x) => x.file === 'c.ts' && x.code === 2322),
    JSON.stringify(d2.diagnostics.map((x) => `${x.file}:TS${x.code}`)));
  ok('诊断带 distance 标注', d2.diagnostics.every((x) => typeof x.distance === 'number'));
  ok('b 是 distance=1', d2.diagnostics.filter((x) => x.file === 'b.ts').every((x) => x.distance === 1));
  ok('c 是 distance=2', d2.diagnostics.filter((x) => x.file === 'c.ts').every((x) => x.distance === 2));
  ok('nearCount / farCount 分开统计', d2.nearCount > 0 && d2.farCount > 0,
    `near=${d2.nearCount} far=${d2.farCount}`);

  const d9 = getAffectedDiagnostics(ws, 'a.ts', { depth: 9, maxFiles: 10, budgetMs: 3000 });
  ok('depth 被夹到 3：查到 d 但不会继续捞 e',
    d9.checkedFiles.includes('d.ts') && !d9.checkedFiles.includes('e.ts'),
    JSON.stringify(d9.checkedFiles));

  disposeServices();
  clean([ws]);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((error) => {
  console.error('测试崩溃:', error);
  process.exitCode = 1;
});
