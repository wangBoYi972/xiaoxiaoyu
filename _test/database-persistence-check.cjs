// 使用真实 sql.js 和临时目录验证保存故障，不接触用户数据库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'xxy-persistence-'));
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return { app: { getPath: () => userData } };
  return originalLoad.apply(this, arguments);
};
const store = require('../dist/main/store/database.js');
Module._load = originalLoad;

(async () => {
  try {
    await store.initDatabase();
    const dbPath = path.join(userData, 'ai-chat.db');
    const saved = fs.readFileSync(dbPath);
    store.getDatabase().run("INSERT INTO settings VALUES ('persistence-test', 'retained')");
    // 写入、刷盘和替换失败都必须上报，并保持旧文件完整。
    for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
      const original = fs[method];
      fs[method] = () => { throw new Error(`injected ${method} failure`); };
      try {
        assert.throws(() => store.saveDatabase(), /数据库保存失败/);
        assert.throws(() => store.closeDatabase(), /数据库保存失败/);
      } finally {
        fs[method] = original;
      }
      assert.deepEqual(fs.readFileSync(dbPath), saved);
      assert.equal(fs.readdirSync(userData).filter(name => name.endsWith('.tmp')).length, 0);
      assert.ok(store.getDatabase(), '关闭失败后应保留内存数据库供重试');
    }
    store.closeDatabase();
    await store.initDatabase();
    assert.equal(store.getDatabase().exec("SELECT value FROM settings WHERE key = 'persistence-test'")[0].values[0][0], 'retained');
    store.closeDatabase();
    assert.throws(() => store.saveDatabase(), /数据库未初始化/);
    console.log('数据库保存故障、旧文件保护、重试和重启读取检查通过');
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
