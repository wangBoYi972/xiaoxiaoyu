/**
 * 长期记忆自检：append / read / replace / 上限 / system prompt 注入。
 * 运行：node _test/memory-check.cjs
 */
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-mem-user-'));
const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-mem-ws-'));

// electron 在纯 node 下不可用：mock app.getPath
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return { app: { getPath: (name) => (name === 'home' ? os.homedir() : tmpUserData) } };
  }
  return origLoad.apply(this, arguments);
};

const mem = require(path.join(__dirname, '../dist/main/agent/memory.js'));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

(async () => {
  const wsPath = mem.getWorkspaceMemoryPath(tmpWorkspace);
  const gPath = mem.getGlobalMemoryPath();

  // 1. 初始为空，不注入
  check('初始 buildMemoryPrompt 为空串', mem.buildMemoryPrompt(tmpWorkspace) === '');

  // 2. append 全局 + 项目
  const r1 = mem.appendMemory(gPath, '用户偏好简洁中文回复', '全局记忆');
  check('append 全局成功', r1.ok, r1.output);
  const r2 = mem.appendMemory(wsPath, '项目后端端口 8090', '项目记忆');
  check('append 项目成功', r2.ok, r2.output);
  check('append 空内容被拒', !mem.appendMemory(wsPath, '   ', '项目记忆').ok);
  check('append 超长被拒', !mem.appendMemory(wsPath, 'x'.repeat(5000), '项目记忆').ok);

  // 3. 注入内容
  const prompt = mem.buildMemoryPrompt(tmpWorkspace);
  check('注入包含全局记忆', prompt.includes('用户偏好简洁中文回复'));
  check('注入包含项目记忆', prompt.includes('项目后端端口 8090'));
  check('注入含标题', prompt.includes('长期记忆') && prompt.includes('本项目的约定与事实'));

  // 4. replace：修正唯一匹配
  const r3 = mem.replaceMemory(wsPath, '项目后端端口 8090', '项目后端端口 8090（context-path=/api）');
  check('replace 唯一匹配成功', r3.ok, r3.output);
  check('replace 后内容已更新', mem.readMemoryText(wsPath).includes('context-path=/api'));
  check('replace 不存在的原文被拒', !mem.replaceMemory(wsPath, '不存在的条目', 'x').ok);
  check('replace 多处匹配被拒', (() => {
    mem.appendMemory(gPath, '重复条目 A', '全局记忆');
    mem.appendMemory(gPath, '重复条目 A', '全局记忆');
    return !mem.replaceMemory(gPath, '重复条目 A', 'B').ok;
  })());

  // 5. 上限：反复 append 触发拒绝
  let blocked = false;
  for (let i = 0; i < 40; i++) {
    const r = mem.appendMemory(wsPath, `填充条目 ${i}：${'内容'.repeat(400)}`, '项目记忆');
    if (!r.ok) { blocked = true; break; }
  }
  check('接近上限时拒绝 append 并提示精简', blocked);

  // 6. 未启用 electron mock 泄漏检查：文件确实落盘
  check('记忆文件真实落盘', fs.existsSync(wsPath) && fs.existsSync(gPath));

  // 清理
  Module._load = origLoad;
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpWorkspace, { recursive: true, force: true }); } catch {}

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length === 0 ? 0 : 1);
})().catch((e) => { console.error('自检崩溃:', e); process.exit(1); });
