// 临时验证：builtin git 工具（git_status / git_diff / git_log / git_commit / git_create_branch）
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
const { executeBuiltinTool } = require('../dist/main/agent/builtin-tools');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-git-'));
  const run = (cmd) => execSync(cmd, { cwd: dir, stdio: 'pipe' }).toString();
  run('git init -b main');
  run('git config user.email t@t.com');
  run('git config user.name t');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  run('git add a.txt');
  run('git commit -m init');

  const ctx = { cwd: dir, requestConfirm: undefined };
  const results = {};
  results.status1 = await executeBuiltinTool('git_status', {}, ctx);
  results.branch = await executeBuiltinTool('git_create_branch', { name: 'feature/x' }, ctx);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'new file\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello world\n');
  results.status2 = await executeBuiltinTool('git_status', {}, ctx);
  results.diff = await executeBuiltinTool('git_diff', {}, ctx);
  results.commit = await executeBuiltinTool('git_commit', { message: 'add b.txt' }, ctx);
  results.log = await executeBuiltinTool('git_log', { limit: 3 }, ctx);
  // 沙箱越界检查：非 git 目录
  results.nongit = await executeBuiltinTool('git_status', {}, { cwd: os.tmpdir() });

  let pass = 0, fail = 0;
  const assert = (name, cond) => {
    if (cond) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}`); }
  };

  assert('初始 status 显示干净', /干净/.test(results.status1.output));
  assert('create_branch 成功', results.branch.success);
  assert('status 显示未跟踪与已修改', /b\.txt/.test(results.status2.output) && /a\.txt/.test(results.status2.output));
  assert('diff 含已跟踪文件的改动', /hello world|hello/.test(results.diff.output) && /a\.txt/.test(results.diff.output));
  assert('commit 成功', results.commit.success && /已提交/.test(results.commit.output));
  assert('log 含两条提交', (results.log.output.match(/\w{7,}/g) || []).length >= 2);
  assert('非 git 目录被拦截', !results.nongit.success && /不是 Git 仓库/.test(results.nongit.output));

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
