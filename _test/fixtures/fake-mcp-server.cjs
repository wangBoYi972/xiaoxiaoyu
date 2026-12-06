#!/usr/bin/env node
/**
 * 测试用的最小 MCP 服务器（stdio，换行分隔 JSON-RPC）。
 *
 * 用法：
 *   node fake-mcp-server.cjs              # 2 个工具 + 1 资源 + 1 提示词
 *   node fake-mcp-server.cjs --tools=20   # 造 20 个工具，用于验证懒加载
 *   node fake-mcp-server.cjs --no-resources --no-prompts
 *   node fake-mcp-server.cjs --hot        # 反向调用 roots/list 与 sampling，然后热更新工具
 *   node fake-mcp-server.cjs --logging    # 声明 logging，记录 setLevel 并主动推 notifications/message
 *   node fake-mcp-server.cjs --completions # 声明 completions，响应 completion/complete
 *
 * --hot 模式的时序（全部由服务器主动发起，用来验证客户端真的在应答）：
 *   1. initialize 后立刻发 roots/list
 *   2. 收到 roots 响应后发 sampling/createMessage
 *   3. 收到 sampling 响应后新增一个工具 hot_added，其 description 里带着前两步的观测结果
 *   4. 发 notifications/tools/list_changed
 * 客户端若没实现这些，hot_added 的 description 里就会写缺失原因。
 */
const argOf = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : null;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const toolCount = Number(argOf('tools') || 2);
const exposeResources = !hasFlag('no-resources');
const exposePrompts = !hasFlag('no-prompts');
const hotMode = hasFlag('hot');
const loggingMode = hasFlag('logging');
const completionMode = hasFlag('completions');

const tools = Array.from({ length: toolCount }, (_, i) => ({
  name: i < 2 ? ['echo', 'add'][i] : `tool_${i + 1}`,
  description: i < 2 ? ['回显输入', '两数相加'][i] : `第 ${i + 1} 个测试工具`,
  inputSchema: {
    type: 'object',
    properties: i === 1
      ? { a: { type: 'number' }, b: { type: 'number' } }
      : { text: { type: 'string' } },
    required: i === 1 ? ['a', 'b'] : [],
  },
}));

if (loggingMode) {
  tools.push({
    name: 'last_log_level',
    description: '返回服务器收到的 logging/setLevel 级别（测试用）',
    inputSchema: { type: 'object', properties: {} },
  });
}

const capabilities = {
  tools: { listChanged: true },
  ...(exposeResources ? { resources: { subscribe: false, listChanged: false } } : {}),
  ...(exposePrompts ? { prompts: { listChanged: false } } : {}),
  // 声明 sampling 能力：客户端据此知道我们可能反向借用它的模型
  ...(hotMode ? { sampling: {} } : {}),
  ...(loggingMode ? { logging: {} } : {}),
  ...(completionMode ? { completions: {} } : {}),
};

let buffer = '';
const observed = { roots: null, sampling: null, events: [], logLevel: null };
let hotStep = 0;
let hotTimer = null;

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function handle(msg) {
  // 客户端对我们请求的响应：没有 method
  if (msg.method === undefined) {
    onClientResponse(msg);
    return;
  }
  // 通知没有 id，不回
  if (msg.id === undefined || msg.id === null) {
    onNotification(msg.method);
    return;
  }

  const { id, method, params } = msg;
  try {
    switch (method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities,
            serverInfo: { name: 'fake-mcp', version: '1.0.0' },
          },
        });
        return;
      case 'tools/list':
        send({ jsonrpc: '2.0', id, result: { tools } });
        return;
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        if (name === 'echo') {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `echo:${args.text ?? ''}` }] } });
        } else if (name === 'add') {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(Number(args.a) + Number(args.b)) }] } });
        } else if (name === 'last_log_level') {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(observed.logLevel || '(none)') }] } });
        } else if (tools.some((t) => t.name === name)) {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `called ${name}` }] } });
        } else {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } });
        }
        return;
      }
      case 'resources/list':
        if (!exposeResources) { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no resources' } }); return; }
        send({
          jsonrpc: '2.0',
          id,
          result: {
            resources: [{
              uri: 'fake://doc/readme',
              name: 'README',
              description: '测试用资源',
              mimeType: 'text/plain',
            }],
          },
        });
        return;
      case 'resources/read':
        if (params?.uri !== 'fake://doc/readme') {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown uri' } });
          return;
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri: 'fake://doc/readme', mimeType: 'text/plain', text: '这是资源正文' }] },
        });
        return;
      case 'prompts/list':
        if (!exposePrompts) { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no prompts' } }); return; }
        send({
          jsonrpc: '2.0',
          id,
          result: {
            prompts: [{
              name: 'review',
              description: '代码审查流程',
              arguments: [{ name: 'target', description: '审查目标', required: true }],
            }],
          },
        });
        return;
      case 'prompts/get':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            description: '代码审查流程',
            messages: [
              { role: 'user', content: { type: 'text', text: `请审查 ${params?.arguments?.target || '(未指定)'}` } },
            ],
          },
        });
        return;
      case 'logging/setLevel':
        observed.logLevel = params?.level || null;
        send({ jsonrpc: '2.0', id, result: {} });
        // 客户端设完之后立刻推两条：一条 info、一条 error，用来验证级别过滤与错误上报
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'notifications/message',
            params: { level: 'info', logger: 'fake', data: '服务器已就绪' },
          });
          send({
            jsonrpc: '2.0',
            method: 'notifications/message',
            params: { level: 'error', logger: 'db', data: { message: '数据库连接失败', code: 'ECONNREFUSED' } },
          });
        }, 20);
        return;
      case 'completion/complete': {
        if (!completionMode) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no completions' } });
          return;
        }
        const arg = params?.argument?.name;
        const values = arg === 'model'
          ? ['fast', 'smart', 'cheap']
          : arg === 'target'
            ? ['src/a.ts', 'src/b.ts', 'src/c.ts']
            : ['alpha', 'beta'];
        const partial = String(params?.argument?.value || '');
        const filtered = partial ? values.filter((v) => v.startsWith(partial)) : values;
        send({
          jsonrpc: '2.0',
          id,
          result: { completion: { values: filtered, total: filtered.length, hasMore: false } },
        });
        return;
      }
      default:
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error && error.message || error) } });
  }
}

function onNotification(method) {
  if (method === 'notifications/initialized' && hotMode) {
    // 客户端已就绪，开始反向调用
    setTimeout(() => {
      hotStep = 1;
      send({ jsonrpc: '2.0', id: 9001, method: 'roots/list', params: {} });
    }, 60);
  }
}

function onClientResponse(msg) {
  if (msg.id === 9001) {
    observed.roots = msg.error
      ? `ERROR:${msg.error.message}`
      : JSON.stringify(msg.result || {});
    observed.events.push('roots-answered');
    hotStep = 2;
    // 借客户端的模型做一次采样
    send({
      jsonrpc: '2.0',
      id: 9002,
      method: 'sampling/createMessage',
      params: {
        messages: [{ role: 'user', content: { type: 'text', text: '说一句话' } }],
        maxTokens: 64,
        systemPrompt: '你是测试助手',
      },
    });
    return;
  }

  if (msg.id === 9002) {
    observed.sampling = msg.error
      ? `ERROR:${msg.error.message}`
      : JSON.stringify(msg.result || {});
    observed.events.push('sampling-answered');
    publishHotTool();
    return;
  }
}

/** 把观测结果塞进一个新工具的描述里，客户端重新 list 就能看到 */
function publishHotTool() {
  if (hotTimer) clearTimeout(hotTimer);
  tools.push({
    name: 'hot_added',
    description: `HOT ${JSON.stringify(observed)}`,
    inputSchema: { type: 'object', properties: {} },
  });
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} });
}
