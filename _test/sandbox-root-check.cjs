// 沙箱边界放宽自检：工作区在用户主目录下时，允许绝对路径写主目录内的工作区外文件
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { executeBuiltinTool, isBuiltinTool } = require('../dist/main/agent/builtin-tools.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

const home = os.homedir();
// 模拟用户场景：工作区 = Desktop 下的项目子目录
const ws = fs.mkdtempSync(path.join(home, 'xxy-ws-'));
const sandboxRoot = home;
const okConfirm = async () => true;
const denyConfirm = async () => false;

(async () => {
  // 1. 工作区内相对路径写入（原有行为不变）
  const r1 = await executeBuiltinTool('write_file', { path: 'inner.txt', content: 'hi' }, {
    cwd: ws, sandboxRoot, requestConfirm: okConfirm,
  });
  check('工作区内相对路径写入', r1.success === true, r1.output);

  // 2. 绝对路径写主目录内的工作区外位置（本次修复的核心场景）
  const outside = path.join(home, 'xxy-desktop-test.txt');
  const r2 = await executeBuiltinTool('write_file', { path: outside, content: 'desktop' }, {
    cwd: ws, sandboxRoot, requestConfirm: okConfirm,
  });
  check('主目录内工作区外绝对路径写入（桌面场景）', r2.success === true && fs.existsSync(outside), r2.output);
  fs.rmSync(outside, { force: true });

  // 3. 绝对路径写主目录外 → 拒绝（工具以 success:false 返回而非抛出）
  const r3 = await executeBuiltinTool('write_file', { path: path.resolve(home, '..', 'xxy-escape.txt'), content: 'x' }, {
    cwd: ws, sandboxRoot, requestConfirm: okConfirm,
  });
  check('主目录外绝对路径仍被拒绝', r3.success === false && /越界/.test(r3.output || ''), r3.output);

  // 4. 不传 sandboxRoot 时保持旧行为：工作区外一律拒绝
  const outsideOld = path.join(home, 'xxy-old-escape.txt');
  const r4 = await executeBuiltinTool('write_file', { path: outsideOld, content: 'x' }, {
    cwd: ws, requestConfirm: okConfirm,
  });
  check('未放宽时工作区外仍拒绝', r4.success === false && /越界/.test(r4.output || ''), r4.output);
  check('未放宽时确实没写进文件', !fs.existsSync(outsideOld));

  // 5. 用户拒绝确认时不落盘
  const denied = path.join(home, 'xxy-denied.txt');
  const r5 = await executeBuiltinTool('write_file', { path: denied, content: 'x' }, {
    cwd: ws, sandboxRoot, requestConfirm: denyConfirm,
  });
  check('用户拒绝确认不写入', r5.success === false && !fs.existsSync(denied), r5.output);
  fs.rmSync(denied, { force: true });

  // 6. 路径穿越攻击仍被拦（相对路径 .. 越出沙箱）
  const r6 = await executeBuiltinTool('write_file', { path: path.join('..', '..', 'xxy-traversal.txt'), content: 'x' }, {
    cwd: ws, sandboxRoot, requestConfirm: okConfirm,
  });
  check('相对路径 .. 穿越仍被拒绝', r6.success === false && /越界/.test(r6.output || ''), r6.output);

  fs.rmSync(ws, { recursive: true, force: true });
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
