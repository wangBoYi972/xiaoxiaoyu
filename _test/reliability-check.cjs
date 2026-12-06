// 回归断言工具、SMTP 源码序列化和带引号的命令。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderSmtpPreset } = require('../scripts/generate-smtp-preset.cjs');
const { spawnHidden } = require('../dist/main/utils/win-hide.js');

async function main() {
  // 只加载框架定义，避免启动旧测试套件或污染全局断言。
  const runner = fs.readFileSync(path.join(__dirname, 'test-runner.js'), 'utf8');
  const sandbox = { require, global: {}, console };
  vm.runInNewContext(runner.slice(0, runner.indexOf('// ===== 核心：')), sandbox);
  const { assertThrows } = sandbox.global;
  assert.throws(() => assertThrows(() => {}), /期望抛出异常但没有/);
  assert.throws(() => assertThrows(() => {}, 'custom'), /custom/);
  assert.doesNotThrow(() => assertThrows(() => { throw new Error('custom'); }, 'custom'));
  assert.doesNotThrow(() => assertThrows(() => { throw null; }));
  for (const pass of ['', "quote'\"\\\n$SMTP_PASS`中文", 'secret']) {
    const env = { SMTP_HOST: 'smtp.example.com', SMTP_PORT: '465', SMTP_USER: 'a@example.com', SMTP_PASS: pass };
    const context = {};
    vm.runInNewContext(renderSmtpPreset(env).replace('export const SMTP_PRESET =', 'globalThis.preset ='), context);
    assert.equal(context.preset.pass, pass);
    assert.equal(context.preset.host, env.SMTP_HOST);
  }
  assert.ok(renderSmtpPreset({}).includes('"user": ""'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy command space '));
  try {
    const script = path.join(dir, 'quoted script.cjs');
    fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
    const child = spawnHidden(`"${process.execPath}" "${script}" "hello world" "中文"`, { cwd: dir });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('命令执行超时')); }, 10000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`退出码 ${code}: ${errors}`));
        else resolve();
      });
    });
    assert.deepEqual(JSON.parse(output.trim()), ['hello world', '中文']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('可靠性回归通过：断言、SMTP 序列化、带空格和中文的命令');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
