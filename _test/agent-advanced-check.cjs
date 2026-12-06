// 五项高级能力验收：容错编辑 / 原子补丁 / 权限分级 / 技能加载 / Language Service 诊断
// 运行：node _test/agent-advanced-check.cjs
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
const { applyEdit, findMatch } = require('../dist/main/agent/edit-utils.js');
const { __setPermissionConfigForTest, decidePermission } =
  require('../dist/main/agent/permissions.js');
const { formatSkillCatalog, invalidateSkillCache } =
  require('../dist/main/agent/skill-loader.js');
const { getFileDiagnostics } = require('../dist/main/agent/ts-service.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`); }
}

function tmpWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-adv-'));
  return root;
}

(async () => {
  console.log('— 工具清单 —');
  const names = getBuiltinToolDefinitions().map((d) => d.name);
  ok('工具数 = 25', names.length === 25, String(names.length));
  for (const n of ['apply_patch', 'list_skills', 'use_skill']) {
    ok(`有 ${n}`, names.includes(n));
  }
  const schemaTokens = Math.round(JSON.stringify(getBuiltinToolDefinitions()).length / 3.2);
  console.log(`  · schema 约 ${schemaTokens} tokens`);

  // ============ 1. 容错匹配 ============
  console.log('\n— edit_file 容错匹配 —');
  const src = 'function a() {\n  const x = 1;\n  return x;\n}\n';

  const indent = applyEdit(src, 'function a() {\n const x = 1;\n  return x;\n}', 'function a() {\n  const x = 2;\n  return x;\n}');
  ok('缩进差 1 空格仍能匹配', indent.ok && indent.strategy === 'indent', indent.error || indent.strategy);

  fs.writeFileSync; // noop
  const crlfSrc = 'line1\r\nline2\r\n';
  const crlf = applyEdit(crlfSrc, 'line1\nline2', 'line1\nline2-changed');
  ok('CRLF 文件用 LF 匹配', crlf.ok && crlf.strategy === 'crlf', crlf.error || crlf.strategy);
  ok('替换后保持 CRLF 风格', crlf.ok && crlf.content.includes('line2-changed\r\n'), JSON.stringify(crlf.content));

  const wrongContent = applyEdit(src, 'function b() {\n  const x = 1;\n  return x;\n}', 'x');
  ok('内容不同仍然拒绝（不放宽语义）', !wrongContent.ok, wrongContent.error?.slice(0, 60));

  const twoSame = 'const a = 1;\nconst a = 1;\n';
  const ambiguous = applyEdit(twoSame, 'const a = 1;', 'const a = 2;');
  ok('多处命中时报不唯一', !ambiguous.ok && /不唯一/.test(ambiguous.error || ''), ambiguous.error?.slice(0, 60));

  // ============ 2. apply_patch 原子性 ============
  console.log('\n— apply_patch 原子补丁 —');
  const ws = tmpWorkspace();
  fs.writeFileSync(path.join(ws, 'a.ts'), 'export const value = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'old.ts'), 'to be deleted\n', 'utf8');
  const ctx = { cwd: ws };

  let r = await executeBuiltinTool('apply_patch', {
    patches: [
      { path: 'a.ts', old_string: 'value = 1', new_string: 'value = 2' },
      { path: 'b.ts', op: 'create', new_string: 'export const extra = true;\n' },
    ],
  }, ctx);
  ok('多文件补丁成功', r.success, r.output);
  ok('a.ts 已改', fs.readFileSync(path.join(ws, 'a.ts'), 'utf8').includes('value = 2'));
  ok('b.ts 已创建', fs.existsSync(path.join(ws, 'b.ts')));

  // 原子性：第二个 patch 故意写错 old_string
  const beforeA = fs.readFileSync(path.join(ws, 'a.ts'), 'utf8');
  r = await executeBuiltinTool('apply_patch', {
    patches: [
      { path: 'a.ts', old_string: 'value = 2', new_string: 'value = 99' },
      { path: 'old.ts', old_string: '这行不存在', new_string: 'x' },
    ],
  }, ctx);
  ok('有失败 patch 时整批拒绝', !r.success, r.output.slice(0, 100));
  ok('第一个文件未被改（原子回滚）', fs.readFileSync(path.join(ws, 'a.ts'), 'utf8') === beforeA);

  r = await executeBuiltinTool('apply_patch', {
    patches: [{ path: 'old.ts', op: 'delete' }],
  }, ctx);
  ok('delete 操作生效', r.success && !fs.existsSync(path.join(ws, 'old.ts')), r.output);

  r = await executeBuiltinTool('apply_patch', {
    patches: [
      { path: 'a.ts', old_string: 'value = 2', new_string: 'value = 3' },
      { path: 'a.ts', old_string: 'value = 3', new_string: 'value = 4' },
    ],
  }, ctx);
  ok('同一文件重复 patch 被拒', !r.success && /重复修改/.test(r.output), r.output.slice(0, 80));

  r = await executeBuiltinTool('apply_patch', {
    patches: [{ path: 'nope.ts', op: 'create', new_string: 'x' }, { path: 'b.ts', op: 'create', new_string: 'x' }],
  }, ctx);
  ok('create 已存在文件被拒', !r.success, r.output.slice(0, 80));

  // ============ 3. 权限分级 ============
  console.log('\n— 权限分级 —');
  __setPermissionConfigForTest({ mode: 'read-only', rules: [] });
  ok('只读：写文件被拒', !decidePermission({ tool: 'write_file', insideWorkspace: true }).allowed);
  ok('只读：命令被拒', !decidePermission({ tool: 'run_command', target: 'npm test' }).allowed);
  ok('只读：启动进程被拒', !decidePermission({ tool: 'start_process' }).allowed);
  ok('只读：读文件放行', decidePermission({ tool: 'read_file' }).allowed);

  __setPermissionConfigForTest({ mode: 'workspace-write', rules: [] });
  const ww = decidePermission({ tool: 'write_file', insideWorkspace: true });
  ok('工作区写入：需要确认', ww.allowed && ww.needsConfirm === true);

  __setPermissionConfigForTest({ mode: 'full', rules: [] });
  const fullWrite = decidePermission({ tool: 'write_file', insideWorkspace: true });
  ok('完全授权：写文件免确认', fullWrite.allowed && fullWrite.needsConfirm === false);
  const fullCmd = decidePermission({ tool: 'run_command', target: 'npm run build' });
  ok('完全授权：命令仍需确认', fullCmd.needsConfirm === true);

  __setPermissionConfigForTest({
    mode: 'full',
    rules: [{ tool: 'run_command', pattern: '^npm run (build|test)', effect: 'allow' }],
  });
  ok('白名单命中免确认', decidePermission({ tool: 'run_command', target: 'npm run build' }).needsConfirm === false);
  ok('白名单不匹配仍需确认', decidePermission({ tool: 'run_command', target: 'rm -rf dist' }).needsConfirm === true);

  __setPermissionConfigForTest({
    mode: 'full',
    rules: [
      { tool: 'run_command', pattern: '.*', effect: 'allow' },
      { tool: 'run_command', pattern: 'rm -rf', effect: 'deny' },
    ],
  });
  const denied = decidePermission({ tool: 'run_command', target: 'rm -rf dist' });
  ok('deny 优先于 allow', !denied.allowed, denied.reason);

  __setPermissionConfigForTest({ mode: 'read-only', rules: [{ tool: '*', pattern: '.*', effect: 'allow' }] });
  ok('allow 规则不能绕过只读模式', !decidePermission({ tool: 'write_file' }).allowed);

  // 工具层验证：只读模式下真的不写文件
  __setPermissionConfigForTest({ mode: 'read-only', rules: [] });
  const beforeA2 = fs.readFileSync(path.join(ws, 'a.ts'), 'utf8');
  r = await executeBuiltinTool('edit_file', { path: 'a.ts', old_string: 'value = 2', new_string: 'value = 77' }, ctx);
  ok('只读模式下 edit_file 被工具层拦截', !r.success && /只读/.test(r.output), r.output.slice(0, 80));
  ok('文件确实没被改', fs.readFileSync(path.join(ws, 'a.ts'), 'utf8') === beforeA2);
  __setPermissionConfigForTest(null);

  // ============ 4. 技能加载 ============
  console.log('\n— 技能加载（渐进式披露）—');
  const skillDir = path.join(ws, '.xxy', 'skills', 'pdf-report');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: pdf-report',
    'description: 把数据整理成 PDF 报告',
    'when_to_use: 用户要求导出 PDF 或排版报告时',
    '---',
    '',
    '## 步骤',
    '1. 收集数据',
    '2. 调用 scripts/build.py',
  ].join('\n'), 'utf8');
  invalidateSkillCache();

  const catalog = formatSkillCatalog(ws);
  ok('技能目录注入系统提示', catalog.includes('pdf-report') && catalog.includes('导出 PDF'), catalog.slice(0, 80));
  ok('目录不含正文（省 token）', !catalog.includes('调用 scripts/build.py'));

  r = await executeBuiltinTool('list_skills', {}, ctx);
  ok('list_skills 能看到技能', r.output.includes('pdf-report'), r.output.slice(0, 80));

  r = await executeBuiltinTool('use_skill', { id: 'pdf-report' }, ctx);
  ok('use_skill 返回完整正文', r.success && r.output.includes('调用 scripts/build.py'), r.output.slice(0, 100));

  r = await executeBuiltinTool('use_skill', { id: 'not-exist' }, ctx);
  ok('未知技能给出可用列表', !r.success && /找不到技能/.test(r.output), r.output.slice(0, 80));

  // ============ 5. Language Service 诊断 ============
  console.log('\n— Language Service 单文件诊断 —');
  const tsWs = tmpWorkspace();
  fs.writeFileSync(path.join(tsWs, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
    include: ['*.ts'],
  }), 'utf8');
  fs.writeFileSync(path.join(tsWs, 'a.ts'), 'export const n: number = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tsWs, 'b.ts'), "import { n } from './a';\nexport const s: string = n;\n", 'utf8');
  fs.writeFileSync(path.join(tsWs, 'c.ts'), 'export const ok: number = 2;\n', 'utf8');

  const t1 = Date.now();
  const first = getFileDiagnostics(tsWs, 'b.ts');
  const firstMs = Date.now() - t1;
  ok('语言服务可用', first.available, first.reason);
  ok('抓到类型错误', first.diagnostics.length === 1 && first.diagnostics[0].code === 2322,
    JSON.stringify(first.diagnostics?.[0]));
  ok('定位到正确行列', first.diagnostics[0]?.line === 2, JSON.stringify(first.diagnostics[0]));

  const t2 = Date.now();
  const second = getFileDiagnostics(tsWs, 'c.ts');
  const secondMs = Date.now() - t2;
  ok('干净文件无错误', second.available && second.diagnostics.length === 0);
  ok(`增量诊断够快（${secondMs}ms）`, secondMs < 1500, `${secondMs}ms`);
  console.log(`  · 首次 ${firstMs}ms（建 Program）/ 增量 ${secondMs}ms`);

  const t3 = Date.now();
  const viaTool = await executeBuiltinTool('run_diagnostics', { file: 'b.ts' }, { cwd: tsWs });
  const toolMs = Date.now() - t3;
  ok('run_diagnostics 走语言服务', /Language Service/.test(viaTool.output), viaTool.output.slice(0, 120));
  console.log(`  · 工具层耗时 ${toolMs}ms`);
  console.log(`  · 输出: ${viaTool.output.split('\n')[0]}`);

  console.log('\n— 写入后自动回灌诊断（边写边报）—');
  r = await executeBuiltinTool('edit_file', {
    path: 'c.ts',
    old_string: 'export const ok: number = 2;',
    new_string: 'export const ok: number = "bad";',
  }, { cwd: tsWs });
  ok('edit_file 成功', r.success, r.output.slice(0, 80));
  ok('自动报出类型错误', /类型错误/.test(r.output) && /TS2322/.test(r.output), r.output.slice(0, 160));

  r = await executeBuiltinTool('edit_file', {
    path: 'c.ts',
    old_string: 'export const ok: number = "bad";',
    new_string: 'export const ok: number = 2;',
  }, { cwd: tsWs });
  ok('修复后不再报警', r.success && !/类型错误/.test(r.output), r.output.slice(0, 120));

  console.log('\n— 冷启动不阻塞 —');
  const coldWs = tmpWorkspace();
  fs.writeFileSync(path.join(coldWs, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
    include: ['*.ts'],
  }), 'utf8');
  fs.writeFileSync(path.join(coldWs, 'd.ts'), 'export const ok: number = 2;\n', 'utf8');
  const tCold = Date.now();
  r = await executeBuiltinTool('edit_file', {
    path: 'd.ts',
    old_string: '= 2',
    new_string: '= 3',
  }, { cwd: coldWs });
  const coldMs = Date.now() - tCold;
  ok('冷启动时提示预热而不是卡住', /预热/.test(r.output), r.output.slice(0, 120));
  ok('冷启动编辑仍很快（<1.5s）', coldMs < 1500, `${coldMs}ms`);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
  for (const dir of [ws, tsWs, coldWs]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error('验收异常:', e); process.exit(1); });
