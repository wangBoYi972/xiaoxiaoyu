/**
 * MCP 端到端自检：本地起一个最小 stdio MCP server，
 * 走 MCPManager.addServer → 状态 → listTools → callTool → removeServer。
 * 不依赖网络，不使用 electron。
 *
 * 运行：node _test/mcp-e2e-check.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MCPManager } = require(path.join(__dirname, '../dist/main/mcp/mcp-client.js'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-e2e-'));
const serverScript = path.join(tmpDir, 'fake-mcp-server.cjs');

fs.writeFileSync(serverScript, `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1.0.0' },
      });
    } else if (msg.method === 'tools/list') {
      reply({
        tools: [{
          name: 'echo',
          description: '原样返回输入',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        }],
      });
    } else if (msg.method === 'tools/call') {
      const text = msg.params && msg.params.arguments ? msg.params.arguments.text : '';
      reply({ content: [{ type: 'text', text: 'echo:' + text }] });
    } else if (msg.method && msg.id !== undefined) {
      reply({});
    }
  }
});
`);

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

(async () => {
  const mgr = new MCPManager();
  try {
    await mgr.addServer({
      id: 'fake',
      name: 'fake',
      command: process.execPath,
      args: [serverScript],
    });

    check('addServer 后状态为 running', mgr.getServerStatus('fake') === 'running', mgr.getServerStatus('fake'));
    const tools = mgr.getAllTools();
    check('tools/list 拉到工具', tools.length === 1 && tools[0].name === 'echo', JSON.stringify(tools.map((t) => t.name)));
    check('工具带 serverId', tools[0] && tools[0].serverId === 'fake', tools[0] && tools[0].serverId);

    const called = await mgr.callTool('fake', 'echo', { text: 'hi' });
    check('tools/call 返回正确', JSON.stringify(called).includes('echo:hi'), JSON.stringify(called));

    await mgr.removeServer('fake');
    check('removeServer 后状态为 stopped', mgr.getServerStatus('fake') === 'stopped', mgr.getServerStatus('fake'));
    check('移除后工具清空', mgr.getAllTools().length === 0, String(mgr.getAllTools().length));

    // 命令不存在时必须抛出可读错误（前端靠它提示用户）
    let threw = null;
    try {
      await mgr.addServer({ id: 'bad', name: 'bad', command: 'definitely-not-a-real-cmd-xyz', args: [] });
    } catch (e) {
      threw = e;
    }
    check('错误命令会抛异常', !!threw, threw && threw.message);
    check('失败后状态为 error', mgr.getServerStatus('bad') === 'error', mgr.getServerStatus('bad'));

    // Windows shim 路径：.cmd 包装脚本必须能经 cmd.exe 拉起来（npx 就是这种形态）
    if (process.platform === 'win32') {
      const cmdWrapper = path.join(tmpDir, 'fake-mcp-server.cmd');
      fs.writeFileSync(cmdWrapper, '@echo off\r\nnode "%~dp0fake-mcp-server.cjs" %*\r\n');
      await mgr.addServer({ id: 'shim', name: 'shim', command: cmdWrapper, args: [] });
      check('.cmd 包装脚本可启动（npx 形态）', mgr.getServerStatus('shim') === 'running', mgr.getServerStatus('shim'));
      check('.cmd 脚本也能列工具', mgr.getAllTools().some((t) => t.serverId === 'shim'), String(mgr.getAllTools().length));
      await mgr.removeServer('shim');
    }
  } finally {
    await mgr.shutdownAll();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length === 0 ? 0 : 1);
})().catch((e) => {
  console.error('自检崩溃:', e);
  process.exit(1);
});
