// 技能白名单 / 跨文件 2 层诊断 / MCP roots+sampling+热更新 / run_command cwd
// 运行：node _test/agent-scope-check.cjs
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

const { executeBuiltinTool } = require('../dist/main/agent/builtin-tools.js');
const {
  loadSkills, buildSkillGrant, invalidateSkillCache, scriptCommand,
} = require('../dist/main/agent/skill-loader.js');
const { __setPermissionConfigForTest, checkSkillScope } = require('../dist/main/agent/permissions.js');
const {
  getFileDiagnostics, getAffectedDiagnostics, disposeServices,
} = require('../dist/main/agent/ts-service.js');
const { MCPManager } = require('../dist/main/mcp/mcp-client.js');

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

(async () => {
  const ws = tmpDir('scope');

  // ============ 1. 技能 allowed-tools = 白名单 ============
  console.log('— 技能 allowed-tools 的「限制」语义 —');
  const skillDir = path.join(ws, '.xxy', 'skills', 'build');
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'scripts', 'run.cjs'), 'console.log("skill ran");\n');
  fs.writeFileSync(path.join(skillDir, 'scripts', 'helper.py'), 'print("hi")\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: build',
    'description: 构建技能',
    'entry: scripts/run.cjs',
    'allowed-tools:',
    '  - read_file',
    '  - Bash(npm test:*)',
    '---',
    '',
    '按步骤构建。',
  ].join('\n'));

  const looseDir = path.join(ws, '.xxy', 'skills', 'loose');
  fs.mkdirSync(looseDir, { recursive: true });
  fs.writeFileSync(path.join(looseDir, 'SKILL.md'), '---\nname: loose\ndescription: 无范围声明\n---\n\n正文\n');

  invalidateSkillCache();
  const skills = loadSkills(ws);
  const build = skills.find((s) => s.id === 'build');
  const loose = skills.find((s) => s.id === 'loose');

  ok('扫描到技能脚本（scripts/ 下两个）', build && build.scripts.length === 2,
    JSON.stringify(build?.scripts.map((s) => s.name)));
  ok('frontmatter entry 被解析', build?.entry === 'scripts/run.cjs', String(build?.entry));
  ok('脚本命令按扩展名生成', scriptCommand('.xxy/skills/build/scripts/run.cjs', '.cjs') === 'node ".xxy/skills/build/scripts/run.cjs"',
    scriptCommand('.xxy/skills/build/scripts/run.cjs', '.cjs'));

  const grant = buildSkillGrant(build);
  ok('授权对象包含 read_file + run_command', grant && grant.tools.includes('read_file') && grant.tools.includes('run_command'),
    JSON.stringify(grant?.tools));

  __setPermissionConfigForTest({ mode: 'workspace-write', rules: [], skillScope: 'strict' });
  ok('严格模式：声明的工具放行', checkSkillScope(grant, 'read_file').allowed);
  ok('严格模式：未声明的写工具被拒', !checkSkillScope(grant, 'write_file').allowed);
  ok('严格模式：apply_patch 也拒（技能没声明编辑类）', !checkSkillScope(grant, 'apply_patch').allowed);
  ok('严格模式：命中命令前缀放行', checkSkillScope(grant, 'run_command', 'npm test -- --runInBand').allowed);
  ok('严格模式：范围外命令被拒', !checkSkillScope(grant, 'run_command', 'node evil.js').allowed);
  ok('严格模式：控制面工具不被卡死（use_skill）', checkSkillScope(grant, 'use_skill').allowed);
  ok('严格模式：只读工具始终放行', checkSkillScope(grant, 'search_files').allowed);
  ok('严格模式：未声明范围的技能不构成限制', checkSkillScope(buildSkillGrant(loose), 'write_file').allowed);

  __setPermissionConfigForTest({ mode: 'workspace-write', rules: [], skillScope: 'grant' });
  ok('仅免确认模式：未声明工具不被拦', checkSkillScope(grant, 'write_file').allowed);

  // 真正走工具层：严格模式下 write_file 直接拒绝，且不弹窗、不落盘
  __setPermissionConfigForTest({ mode: 'workspace-write', rules: [], skillScope: 'strict' });
  let confirmCalls = 0;
  const ctx = (g) => ({
    cwd: ws,
    requestConfirm: async () => { confirmCalls++; return true; },
    getActiveSkill: () => g,
  });
  confirmCalls = 0;
  const blockedWrite = await executeBuiltinTool('write_file', { path: 'forbidden.txt', content: 'x' }, ctx(grant));
  ok('严格模式：write_file 被拒绝且不落盘、不弹窗',
    !blockedWrite.success && !fs.existsSync(path.join(ws, 'forbidden.txt')) && confirmCalls === 0,
    `calls=${confirmCalls}`);
  ok('拒绝信息说明范围与出路', /不在授权范围内/.test(blockedWrite.output) && /use_skill/.test(blockedWrite.output),
    blockedWrite.output.slice(0, 120));

  // 免确认路径仍然有效
  confirmCalls = 0;
  const allowedRead = await executeBuiltinTool('read_file', { path: '.xxy/skills/build/SKILL.md' }, ctx(grant));
  ok('严格模式：声明过的 read_file 正常工作', allowedRead.success, allowedRead.output.slice(0, 60));

  // 换到没有范围声明的技能 → 限制解除
  invalidateSkillCache();
  let active = null;
  const switchCtx = {
    cwd: ws,
    requestConfirm: async () => { confirmCalls++; return true; },
    getActiveSkill: () => active,
    onSkillActivated: (g) => { active = g; },
  };
  await executeBuiltinTool('use_skill', { id: 'build' }, switchCtx);
  const blockedUnderBuild = await executeBuiltinTool('write_file', { path: 'a.txt', content: '1' }, switchCtx);
  await executeBuiltinTool('use_skill', { id: 'loose' }, switchCtx);
  confirmCalls = 0;
  const allowedUnderLoose = await executeBuiltinTool('write_file', { path: 'b.txt', content: '2' }, switchCtx);
  ok('切到无范围技能后限制解除', !blockedUnderBuild.success && allowedUnderLoose.success && fs.existsSync(path.join(ws, 'b.txt')),
    `calls=${confirmCalls}`);

  // use_skill 输出真实脚本路径
  const usedOut = await executeBuiltinTool('use_skill', { id: 'build' }, { cwd: ws });
  ok('use_skill 给出可直接执行的脚本命令',
    /node "\.xxy\/skills\/build\/scripts\/run\.cjs"/.test(usedOut.output), usedOut.output.slice(-200));
  ok('use_skill 给出 cwd 约定', /cwd/.test(usedOut.output) && /\.xxy\/skills\/build/.test(usedOut.output));

  // ============ 2. run_command 的 cwd ============
  console.log('\n— run_command 的 cwd —');
  __setPermissionConfigForTest({ mode: 'full', rules: [], skillScope: 'grant' });
  const pkgDir = path.join(ws, 'packages', 'sub');
  fs.mkdirSync(pkgDir, { recursive: true });
  const inSub = await executeBuiltinTool('run_command', {
    command: 'node -e "console.log(process.cwd())"',
    cwd: 'packages/sub',
  }, { cwd: ws });
  ok('cwd 生效（在子目录里执行）', inSub.success && /packages[\\/]sub/.test(inSub.output), inSub.output.slice(0, 120));

  const escape = await executeBuiltinTool('run_command', { command: 'echo x', cwd: '../..' }, { cwd: ws });
  ok('cwd 越界被拒', !escape.success && /越界/.test(escape.output), escape.output.slice(0, 80));
  __setPermissionConfigForTest(null);

  // ============ 3. 跨文件诊断 2 层 ============
  console.log('\n— 跨文件诊断（2 层链式） —');
  const ts = tmpDir('depth');
  fs.writeFileSync(path.join(ts, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
    include: ['*.ts'],
  }));
  fs.writeFileSync(path.join(ts, 'a.ts'), 'export function make(): { n: number } { return { n: 1 }; }\n');
  fs.writeFileSync(path.join(ts, 'b.ts'), "import { make } from './a';\nexport const obj = make();\n");
  fs.writeFileSync(path.join(ts, 'c.ts'), "import { obj } from './b';\nexport const num: number = obj.n;\n");

  getFileDiagnostics(ts, 'a.ts'); // 预热并建立依赖索引
  const d1 = getAffectedDiagnostics(ts, 'a.ts', { depth: 1, maxFiles: 8 });
  const d2 = getAffectedDiagnostics(ts, 'a.ts', { depth: 2, maxFiles: 8 });
  ok('1 层只找到直接引用者 b', d1.checkedFiles.length === 1 && d1.checkedFiles[0] === 'b.ts',
    JSON.stringify(d1.checkedFiles));
  ok('2 层能找到 b 和 c', d2.checkedFiles.includes('b.ts') && d2.checkedFiles.includes('c.ts'),
    JSON.stringify(d2.checkedFiles));

  // 改 a 的返回结构：b 仍能编译，c 会报错 —— 只有 2 层才看得到
  fs.writeFileSync(path.join(ts, 'a.ts'), "export function make(): { s: string } { return { s: 'x' }; }\n");
  getFileDiagnostics(ts, 'a.ts');
  const shallow = getAffectedDiagnostics(ts, 'a.ts', { depth: 1, maxFiles: 8 });
  const deep = getAffectedDiagnostics(ts, 'a.ts', { depth: 2, maxFiles: 8 });
  ok('1 层看不出 c 被改坏（0 错误）', shallow.diagnostics.length === 0,
    shallow.diagnostics.map((d) => `${d.file}:${d.code}`).join(','));
  ok('2 层抓到 c 的类型错误', deep.diagnostics.some((d) => d.file === 'c.ts' && (d.code === 2322 || d.code === 2339)),
    deep.diagnostics.map((d) => `${d.file}:TS${d.code}`).join(','));

  // 新增 import 后，反向索引要能增量更新（否则新调用方永远查不到）
  const ws2 = tmpDir('importer');
  fs.writeFileSync(path.join(ws2, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
    include: ['*.ts'],
  }));
  fs.writeFileSync(path.join(ws2, 'lib.ts'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(ws2, 'user.ts'), 'export const x = 1;\n');
  getFileDiagnostics(ws2, 'lib.ts');
  const before = getAffectedDiagnostics(ws2, 'lib.ts', { depth: 1 });
  fs.writeFileSync(path.join(ws2, 'user.ts'), "import { value } from './lib';\nexport const x: string = value;\n");
  getFileDiagnostics(ws2, 'user.ts'); // 触发该文件的 import 刷新
  const after = getAffectedDiagnostics(ws2, 'lib.ts', { depth: 1 });
  ok('新加的 import 进了反向索引', before.checkedFiles.length === 0 && after.checkedFiles.includes('user.ts'),
    `before=${JSON.stringify(before.checkedFiles)} after=${JSON.stringify(after.checkedFiles)}`);
  ok('并且查出了新调用方的错误', after.diagnostics.some((d) => d.file === 'user.ts' && d.code === 2322),
    after.diagnostics.map((d) => `${d.file}:TS${d.code}`).join(','));
  disposeServices();

  // ============ 4. MCP roots / sampling / 热更新 ============
  console.log('\n— MCP roots / sampling / tools.list_changed —');
  const fixture = path.join(__dirname, 'fixtures', 'fake-mcp-server.cjs');
  const manager = new MCPManager();
  manager.setRoots([{ uri: 'file:///tmp/fake-workspace', name: 'fake-workspace' }]);

  let sampled = 0;
  manager.setSamplingHandler(async (params) => {
    sampled++;
    return {
      role: 'assistant',
      content: { type: 'text', text: `SAMPLED_OK:${Array.isArray(params.messages) ? params.messages.length : 0}` },
      model: 'test-model',
    };
  });

  const changed = [];
  const unsubscribe = manager.onChanged((kind, serverId) => changed.push(`${kind}:${serverId}`));

  await manager.addServer({
    id: 'fake-hot',
    name: 'fake-hot',
    command: process.execPath,
    args: [fixture, '--hot'],
    timeout: 8000,
  });

  let hotTool = null;
  for (let i = 0; i < 40 && !hotTool; i++) {
    await sleep(100);
    hotTool = manager.findServerByToolName('hot_added');
  }

  ok('服务器反向 roots/list 得到应答', !!hotTool && /file:\/\/\/tmp\/fake-workspace/.test(hotTool.description),
    hotTool ? hotTool.description.slice(0, 160) : '没有 hot_added 工具');
  ok('sampling/createMessage 被处理并返回文本',
    !!hotTool && /SAMPLED_OK:1/.test(hotTool.description) && sampled === 1,
    hotTool ? hotTool.description.slice(0, 200) : `sampled=${sampled}`);
  ok('tools/list_changed 触发重新拉取（无需重启）', manager.getAllTools().some((t) => t.name === 'hot_added'));
  ok('onChanged 通知到上层（用于刷新工具注册）',
    changed.some((c) => c === 'tools:fake-hot'), JSON.stringify(changed));

  // 关掉 sampling 后必须显式报不支持，而不是悄悄挂住
  manager.setSamplingHandler(null);
  await manager.addServer({
    id: 'fake-nosampling',
    name: 'fake-nosampling',
    command: process.execPath,
    args: [fixture, '--hot'],
    timeout: 8000,
  });
  let noSample = null;
  for (let i = 0; i < 40 && !noSample; i++) {
    await sleep(100);
    // 两个服务器都有 hot_added，必须按服务器名区分
    noSample = manager.getAllTools().find((t) => t.name === 'hot_added' && t.serverName === 'fake-nosampling') || null;
  }
  ok('未启用 sampling 时明确报错（不静默）',
    !!noSample && /未启用 sampling/.test(noSample.description),
    noSample ? noSample.description.slice(0, 160) : '没有 hot_added 工具');

  unsubscribe();
  await manager.shutdownAll();
  clean([ws, ts, ws2]);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((error) => {
  console.error('测试异常:', error);
  process.exitCode = 1;
});
