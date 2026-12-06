import assert from 'node:assert/strict';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { AnthropicAdapter } from '../src/adapters/anthropic.ts';
import { OpenAICompatAdapter } from '../src/adapters/openai-compat.ts';
import type { UnifiedStreamChunk } from '../src/adapters/types.ts';

/** 模拟一段 SSE 响应，按数组顺序逐块吐给适配器的 readSSEStream */
function sseResponse(lines: string[]): any {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read() {
            if (i < lines.length) {
              return Promise.resolve({ done: false, value: encoder.encode(lines[i++]) });
            }
            return Promise.resolve({ done: true, value: undefined });
          },
          releaseLock() {},
          cancel() { return Promise.resolve(); },
        };
      },
      locked: false,
    },
    text: async () => '',
    json: async () => ({}),
  };
}

let currentLines: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async () => sseResponse(currentLines)) as any;

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function collect(gen: AsyncGenerator<UnifiedStreamChunk>): Promise<UnifiedStreamChunk[]> {
  const out: UnifiedStreamChunk[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
}

function lastDone(chunks: UnifiedStreamChunk[]): UnifiedStreamChunk {
  const done = [...chunks].reverse().find((c) => c.type === 'done');
  assert.ok(done, '应产出 done chunk');
  return done!;
}

const baseConfig = { name: 'Test', apiKey: 'test-key', enabled: true, models: [] } as any;

// 1) Gemini：usage-only 尾包（没有 candidates）也要能取到，且思考 token 计入输出
currentLines = [
  sse({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }] }),
  sse({ usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 40, thoughtsTokenCount: 6 } }),
  sse({ candidates: [{ finishReason: 'STOP' }] }),
];
{
  const chunks = await collect(new GeminiAdapter({ ...baseConfig, id: 'gemini' }).chat({
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.deepEqual(lastDone(chunks).usage, { inputTokens: 15, outputTokens: 46 });
}

// 2) Anthropic：input 来自 message_start，output 来自 message_delta
currentLines = [
  sse({ type: 'message_start', message: { usage: { input_tokens: 25, output_tokens: 1 } } }),
  sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } }),
  sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 88 } }),
];
{
  const chunks = await collect(new AnthropicAdapter({ ...baseConfig, id: 'anthropic' }).chat({
    model: 'claude-haiku-4-5',
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.deepEqual(lastDone(chunks).usage, { inputTokens: 25, outputTokens: 88 });
}

// 3) OpenAI 标准 include_usage：finish_reason 之后还有 choices: [] 的 usage 尾包
currentLines = [
  sse({ choices: [{ delta: { content: 'Hi' }, finish_reason: null }] }),
  sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
  sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } }),
  'data: [DONE]\n\n',
];
{
  const chunks = await collect(new OpenAICompatAdapter({ ...baseConfig, id: 'openai' }, 'https://api.openai.com/v1').chat({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.deepEqual(lastDone(chunks).usage, { inputTokens: 10, outputTokens: 20 });
  assert.equal(chunks.filter((c) => c.type === 'done').length, 1, '只能有一个 done');
}

// 4) DeepSeek/Qwen 风格：usage 附在带 finish_reason 的 chunk 上
currentLines = [
  sse({ choices: [{ delta: { content: 'Hi' }, finish_reason: null }] }),
  sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 13 } }),
  'data: [DONE]\n\n',
];
{
  const chunks = await collect(new OpenAICompatAdapter({ ...baseConfig, id: 'deepseek' }, 'https://api.deepseek.com/v1').chat({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.deepEqual(lastDone(chunks).usage, { inputTokens: 7, outputTokens: 13 });
}

// 5) 工具调用 + usage 尾包：重构后 tool-call 仍要正常输出，且 done 在最后
currentLines = [
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }] }),
  sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
  sse({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 5 } }),
  'data: [DONE]\n\n',
];
{
  const chunks = await collect(new OpenAICompatAdapter({ ...baseConfig, id: 'openai' }, 'https://api.openai.com/v1').chat({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.ok(chunks.some((c) => c.type === 'tool-call' && c.toolCall?.name === 'ls'), '工具调用不能丢');
  assert.deepEqual(lastDone(chunks).usage, { inputTokens: 30, outputTokens: 5 });
  assert.equal(chunks[chunks.length - 1].type, 'done', 'done 必须是最后一个 chunk');
}

globalThis.fetch = originalFetch;
console.log('usage adapters check ok (5 cases)');
