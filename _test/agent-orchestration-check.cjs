// 编排层验收：只读工具并行 / 跨文件诊断 / MCP resources+prompts+懒加载 / 技能 allowed-tools
// 运行：node _test/agent-orchestration-check.cjs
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

const { isParallelSafeTool, planToolBatches, runWithConcurrency } =
  require('../dist/main/agent/tool-scheduler.js');
const { getFileDiagnostics, getAffectedDiagnostics, disposeServices } =
  require('../dist/main/agent/ts-service.js');
const { MCPManager } = require('../dist/main/mcp/mcp-client.js');
const { registerMcpTools, buildMcpHint, shouldLazyLoadMcpTools, MCP_LAZY_THRESHOLD, formatResourceContent } =
  require('../dist/main/agent/mcp-tools.js');
const { executeBuiltinTool } = require('../dist/main/agent/builtin-tools.js');
const { loadSkills, buildSkillGrant, skillAllowsTool, skillAllowsCommand, parseFrontMatter, invalidateSkillCache } =
  require('../dist/main/agent/skill-loader.js');
const { __setPermissionConfigForTest } = require('../dist/main/agent/permissions.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `xxy-${tag}-`));

(async () => {
  // ============ 1. 工具调度 ============
  console.log('— 只读工具并行 —');
  ok('read_file 可并行', isParallelSafeTool('read_file'));
  ok('search_files 可并行', isParallelSafeTool('search_files'));
  ok('web_fetch 可并行', isParallelSafeTool('web_fetch'));
  ok('write_file 串行', !isParallelSafeTool('write_file'));
  ok('run_command 串行', !isParallelSafeTool('run_command'));
  ok('use_skill 串行（会改授权上下文）', !isParallelSafeTool('use_skill'));
  ok('mcp_call_tool 串行（副作用未知）', !isParallelSafeTool('mcp_call_tool'));
  ok('未知工具默认串行', !isParallelSafeTool('brand_new_tool'));

  const calls = [
    { name: 'read_file' }, { name: 'read_file' }, { name: 'write_file' },
    { name: 'read_file' }, { name: 'search_files' },
  ];
  const batches = planToolBatches(calls, (c) => c.name, 6);
  ok('批次划分：读读 / 写 / 读搜', batches.length === 3 && batches[0].items.length === 2 && !batches[1].parallel && batches[2].items.length === 2,
    JSON.stringify(batches.map((b) => ({ n: b.items.length, p: b.parallel }))));

  const many = Array.from({ length: 10 }, () => ({ name: 'read_file' }));
  const capped = planToolBatches(many, (c) => c.name, 6);
  ok('并发上限 6 → 两批 6+4', capped.length === 2 && capped[0].items.length === 6 && capped[1].items.length === 4,
    JSON.stringify(capped.map((b) => b.items.length)));

  const t0 = Date.now();
  const seq = [];
  const results = await runWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7], 4, async (i) => {
    seq.push(i);
    await sleep(50);
    return i * 10;
  });
  const elapsed = Date.now() - t0;
  ok('8 个 50ms 任务、并发 4 → 明显快于串行 400ms', elapsed < 260, `${elapsed}ms`);
  ok('结果顺序与输入一致', results.join(',') === '0,10,20,30,40,50,60,70', results.join(','));

  // ============ 2. 跨文件诊断 ============
  console.log('\n— 跨文件诊断 —');
  const tsWs = tmpDir('xsig');
  fs.writeFileSync(path.join(tsWs, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
    include: ['*.ts'],
  }));
  fs.writeFileSync(path.join(tsWs, 'a.ts'), 'export function greet() { return 1; }\n');
  fs.writeFileSync(path.join(tsWs, 'b.ts'), "import { greet } from './a';\nexport const v = greet();\n");
  fs.writeFileSync(path.join(tsWs, 'c.ts'), "import { v } from './b';\nexport const w = v;\n");

  ok('改之前 a 自身无错', getFileDiagnostics(tsWs, 'a.ts').diagnostics.length === 0);
  let aff = getAffectedDiagnostics(tsWs, 'a.ts');
  ok('改之前引用方也无错', aff.diagnostics.length === 0, JSON.stringify(aff.checkedFiles));

  // 改签名：a 自己合法，但 b 的调用变成参数不匹配
  fs.writeFileSync(path.join(tsWs, 'a.ts'), 'export function greet(name: string) { return name.length; }\n');
  ok('改签名后 a 自身仍然无错（单文件诊断抓不到）', getFileDiagnostics(tsWs, 'a.ts').diagnostics.length === 0);
  aff = getAffectedDiagnostics(tsWs, 'a.ts');
  ok('受影响文件里报出 TS2554', aff.diagnostics.some((d) => d.code === 2554 && d.file === 'b.ts'),
    JSON.stringify(aff.diagnostics.map((d) => `${d.file}:${d.code}`)));

  const deep = getAffectedDiagnostics(tsWs, 'a.ts', { depth: 2 });
  ok('depth=2 能扩到间接引用方 c.ts', deep.checkedFiles.includes('c.ts'), JSON.stringify(deep.checkedFiles));

  const budget = getAffectedDiagnostics(tsWs, 'a.ts', { maxFiles: 1, depth: 2 });
  ok('maxFiles 生效并报告跳过数', budget.checkedFiles.length === 1 && budget.skipped >= 1,
    `checked=${budget.checkedFiles.length} skipped=${budget.skipped}`);

  // ============ 3. MCP：真实 stdio 连接 ============
  console.log('\n— MCP 资源 / 提示词 —');
  const fixture = path.join(__dirname, 'fixtures', 'fake-mcp-server.cjs');
  const mgr = new MCPManager();
  await mgr.addServer({ id: 'fake', name: 'fake', command: process.execPath, args: [fixture], timeout: 8000 });

  const mcpTools = mgr.getAllTools();
  ok('列出 2 个工具', mcpTools.length === 2, String(mcpTools.length));
  ok('识别 resources 能力', mgr.hasResourceSupport());
  ok('识别 prompts 能力', mgr.hasPromptSupport());
  ok('资源清单可用', mgr.getAllResources().length === 1 && mgr.getAllResources()[0].uri === 'fake://doc/readme');
  ok('提示词清单可用', mgr.getAllPrompts().length === 1 && mgr.getAllPrompts()[0].name === 'review');

  const res = await mgr.readResource('fake', 'fake://doc/readme');
  ok('resources/read 返回正文', /这是资源正文/.test(formatResourceContent(res)), formatResourceContent(res).slice(0, 60));

  const prompt = await mgr.getPrompt('fake', 'review', { target: 'main.ts' });
  ok('prompts/get 渲染出参数', JSON.stringify(prompt).includes('请审查 main.ts'));

  ok('按工具名反查服务器', mgr.findServerByToolName('add')?.serverId === 'fake');

  // 真实 manager + 注册器：验证 resources/prompts 入口被注册且能打通
  const svc = {
    tools: new Map(),
    registerTool(t) { this.tools.set(t.id, t); },
  };
  const summary = registerMcpTools(svc, mgr, {});
  ok('直连模式注册了 MCP 工具本身', svc.tools.has('echo') && svc.tools.has('add'),
    [...svc.tools.keys()].join(','));
  ok('注册了资源读取入口', svc.tools.has('mcp_list_resources') && svc.tools.has('mcp_read_resource'));
  ok('注册了提示词入口', svc.tools.has('mcp_list_prompts') && svc.tools.has('mcp_get_prompt'));

  const readOut = await svc.tools.get('mcp_read_resource').invoke({ uri: 'fake://doc/readme' });
  ok('mcp_read_resource 走通真实服务器', readOut.success && /这是资源正文/.test(readOut.output), readOut.output.slice(0, 60));

  const promptOut = await svc.tools.get('mcp_get_prompt').invoke({ name: 'review', arguments: { target: 'x.ts' } });
  ok('mcp_get_prompt 走通真实服务器', promptOut.success && /请审查 x\.ts/.test(promptOut.output), promptOut.output.slice(0, 60));

  const listOut = await svc.tools.get('mcp_list_resources').invoke({});
  ok('mcp_list_resources 列出 uri', listOut.output.includes('fake://doc/readme'));
  ok('MCP 摘要写进系统提示', /MCP 外部能力/.test(buildMcpHint(summary)) && summary.toolCount === 2);

  await mgr.shutdownAll();

  // ============ 4. MCP 懒加载策略 ============
  console.log('\n— MCP 工具懒加载 —');
  ok(`阈值 ${MCP_LAZY_THRESHOLD}：不超过不懒加载`, !shouldLazyLoadMcpTools(MCP_LAZY_THRESHOLD));
  ok('超过阈值触发懒加载', shouldLazyLoadMcpTools(MCP_LAZY_THRESHOLD + 1));

  const callsMade = [];
  const stub = {
    getAllTools: () => Array.from({ length: 20 }, (_, i) => ({
      serverId: 's1', serverName: 'stub', name: `t${i}`, description: `工具 ${i}`,
      inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    })),
    getAllResources: () => [{ serverId: 's1', serverName: 'stub', uri: 'stub://r', name: 'R' }],
    getAllPrompts: () => [],
    hasResourceSupport: () => true,
    hasPromptSupport: () => false,
    callTool: async (sid, name, args) => { callsMade.push([sid, name, args]); return { content: [{ type: 'text', text: `ok:${name}` }] }; },
    readResource: async () => ({ contents: [{ uri: 'stub://r', text: 'r-body' }] }),
    getPrompt: async () => ({}),
    findServerByToolName: (n) => (n.startsWith('t') ? { serverId: 's1', serverName: 'stub', name: n } : null),
    findServerByResourceUri: () => ({ serverId: 's1', serverName: 'stub', uri: 'stub://r' }),
    findServerByPromptName: () => null,
  };
  const lazySvc = { tools: new Map(), registerTool(t) { this.tools.set(t.id, t); } };
  const lazySummary = registerMcpTools(lazySvc, stub, {});
  ok('20 个工具时不逐个注册', lazySummary.lazy && !lazySvc.tools.has('t0'), [...lazySvc.tools.keys()].join(','));
  ok('提供清单与调用入口', lazySvc.tools.has('mcp_list_tools') && lazySvc.tools.has('mcp_call_tool'));

  const listed = await lazySvc.tools.get('mcp_list_tools').invoke({});
  ok('mcp_list_tools 列出 20 个', (listed.output.match(/^- t\d+/gm) || []).length === 20, String((listed.output.match(/^- t\d+/gm) || []).length));

  const schema = await lazySvc.tools.get('mcp_list_tools').invoke({ tool: 't7' });
  ok('按需返回单个工具的完整 schema', schema.output.includes('"properties"') && schema.output.includes('t7'));

  const called = await lazySvc.tools.get('mcp_call_tool').invoke({ tool: 't9', arguments: { x: 'v' } });
  ok('mcp_call_tool 路由到正确服务器', called.success && callsMade.length === 1
    && callsMade[0][0] === 's1' && callsMade[0][1] === 't9', JSON.stringify(callsMade));

  const refused = await (async () => {
    const s = { tools: new Map(), registerTool(t) { this.tools.set(t.id, t); } };
    registerMcpTools(s, stub, { requestConfirm: async () => false });
    return s.tools.get('mcp_call_tool').invoke({ tool: 't1', arguments: {} });
  })();
  ok('用户拒绝后不调用 MCP', !refused.success && callsMade.length === 1);

  // ============ 5. 技能 allowed-tools ============
  console.log('\n— 技能 allowed-tools —');
  const skillWs = tmpDir('skill');
  const skillDir = path.join(skillWs, '.xxy', 'skills', 'demo');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: demo',
    'description: 演示技能',
    'allowed-tools:',
    '  - read_file',
    '  - Bash(echo:*)',
    'allowed-commands: npm test, npm   run build',
    '---',
    '',
    '这是技能正文。',
  ].join('\n'));

  const plainDir = path.join(skillWs, '.xxy', 'skills', 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(path.join(plainDir, 'SKILL.md'), '---\nname: plain\ndescription: 无授权声明\n---\n\n正文\n');

  invalidateSkillCache();
  const skills = loadSkills(skillWs);
  const demo = skills.find((s) => s.id === 'demo');
  ok('解析出 allowed-tools', demo && demo.allowedTools.includes('read_file'), JSON.stringify(demo?.allowedTools));
  ok('Claude Code 的 Bash(...) 归一化为 run_command', demo && demo.allowedTools.includes('run_command'), JSON.stringify(demo?.allowedTools));
  ok('Bash(echo:*) 转成命令前缀', demo && demo.allowedCommands.includes('echo*'), JSON.stringify(demo?.allowedCommands));
  ok('allowed-commands 的逗号列表被拆开', demo && demo.allowedCommands.includes('npm test') && demo.allowedCommands.includes('npm run build'),
    JSON.stringify(demo?.allowedCommands));

  const grant = buildSkillGrant(demo);
  ok('生成授权对象', !!grant && grant.tools.length === 2);
  ok('授权命中工具', skillAllowsTool(grant, 'read_file'));
  ok('未声明工具不命中', !skillAllowsTool(grant, 'write_file'));
  ok('命令前缀匹配（多余空格也认）', skillAllowsCommand(grant, 'echo   hello'));
  ok('命令不匹配时不放行', !skillAllowsCommand(grant, 'node -e "1"'));
  ok('无授权声明的技能返回 null', buildSkillGrant(skills.find((s) => s.id === 'plain')) === null);

  const fm = parseFrontMatter('---\nname: x\nallowed_tools: [Edit, Write]\n---\nbody');
  ok('下划线写法 + 内联数组都支持', fm.meta.allowedTools.includes('edit_file') && fm.meta.allowedTools.includes('write_file'),
    JSON.stringify(fm.meta.allowedTools));

  // ---- 授权真的能免掉弹窗，但绕不过只读档与 deny ----
  let confirmCalls = 0;
  const denyAll = async () => { confirmCalls++; return false; };
  const ctxWith = (g) => ({
    cwd: skillWs,
    requestConfirm: denyAll,
    getActiveSkill: () => g,
  });

  confirmCalls = 0;
  const noGrant = await executeBuiltinTool('run_command', { command: 'echo hi' }, ctxWith(null));
  ok('没有授权时命令被拒绝（弹窗返回 false）', !noGrant.success && confirmCalls === 1, `calls=${confirmCalls}`);

  confirmCalls = 0;
  const withGrant = await executeBuiltinTool('run_command', { command: 'echo hi' }, ctxWith(grant));
  ok('授权范围内命令免确认并执行成功', withGrant.success && confirmCalls === 0 && /hi/.test(withGrant.output),
    `calls=${confirmCalls} out=${withGrant.output.slice(0, 40)}`);

  confirmCalls = 0;
  const outOfScope = await executeBuiltinTool('run_command', { command: 'node -e "console.log(2)"' }, ctxWith(grant));
  ok('严格模式下范围外命令直接拒绝（连弹窗都不给）',
    !outOfScope.success && confirmCalls === 0 && /不在授权范围内/.test(outOfScope.output),
    `calls=${confirmCalls} out=${outOfScope.output.slice(0, 60)}`);

  // 只读档 / deny 要单独验证：把技能范围放开，否则会被技能闸门先拦掉，测不到真正的权限逻辑
  __setPermissionConfigForTest({ mode: 'read-only', rules: [], skillScope: 'grant' });
  confirmCalls = 0;
  const readOnly = await executeBuiltinTool('write_file', { path: 'blocked.txt', content: 'x' }, ctxWith(grant));
  ok('只读档不会被技能授权绕过', !readOnly.success && !fs.existsSync(path.join(skillWs, 'blocked.txt')));

  __setPermissionConfigForTest({
    mode: 'workspace-write',
    rules: [{ tool: 'run_command', pattern: '^echo', effect: 'deny' }],
    skillScope: 'grant',
  });
  confirmCalls = 0;
  const denied = await executeBuiltinTool('run_command', { command: 'echo hi' }, ctxWith(grant));
  ok('deny 规则优先于技能授权', !denied.success && confirmCalls === 0, denied.output.slice(0, 60));
  __setPermissionConfigForTest(null);

  // ---- use_skill 会登记 / 撤销授权 ----
  invalidateSkillCache();
  let captured = 'unset';
  const skillCtx = {
    cwd: skillWs,
    onSkillActivated: (g) => { captured = g; },
  };
  const used = await executeBuiltinTool('use_skill', { id: 'demo' }, skillCtx);
  ok('use_skill 返回授权摘要', used.success && /本技能的授权范围/.test(used.output) && /echo/.test(used.output), used.output.slice(-120));
  ok('use_skill 登记授权', !!captured && captured.skillId === 'demo');

  const usedPlain = await executeBuiltinTool('use_skill', { id: 'plain' }, skillCtx);
  ok('无授权技能会把授权清空', usedPlain.success && captured === null);

  // 清理
  disposeServices();
  for (const dir of [tsWs, skillWs]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((error) => {
  console.error('验收脚本异常：', error);
  process.exitCode = 1;
});
