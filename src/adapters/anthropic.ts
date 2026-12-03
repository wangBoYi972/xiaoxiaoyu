import { BaseModelAdapter } from './base-adapter';
import type { UnifiedStreamChunk, ChatRequestOptions, ModelInfo, ProviderConfig } from './types';

/**
 * Anthropic Claude 适配器
 * 使用 Anthropic Messages API
 */
export class AnthropicAdapter extends BaseModelAdapter {
  protected buildHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.config.apiKey,
      'anthropic-version': '2023-06-01',
      ...this.config.extraHeaders,
    };
  }

  async validateApiKey(): Promise<boolean> {
    try {
      const response = await this.simpleFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      return response.ok || response.status === 400; // 400 说明 API Key 有效但请求格式不对
    } catch {
      return false;
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const response = await this.simpleFetch('https://api.anthropic.com/v1/models', {
      headers: this.buildHeaders(),
    });
    if (!response.ok) {
      throw new Error(`获取 Claude 模型失败（HTTP ${response.status}），请检查 API Key 和模型列表权限`);
    }
    const data = await response.json() as { data?: Array<{ id?: string; display_name?: string }> };
    const models: Array<{ id: string; displayName?: string }> = [];
    for (const model of data.data || []) {
      const id = model.id?.trim();
      if (id) models.push({ id, displayName: model.display_name?.trim() });
    }
    if (!models.length) throw new Error('Claude 未返回可用模型');
    return models.map((model) => ({
      id: model.id,
      displayName: model.displayName || model.id,
      provider: 'anthropic',
      maxTokens: 200000,
      supportsVision: true,
      supportsThinking: model.id.includes('opus') || model.id.includes('sonnet'),
    }));
  }

  async *chat(options: ChatRequestOptions): AsyncGenerator<UnifiedStreamChunk> {
    const systemPrompt = options.systemPrompt || '';
    const messages = this.buildMessages(options);

    const body: Record<string, unknown> = {
      model: this.mapModelId(options.model),
      max_tokens: options.maxTokens || 4096,
      messages,
      stream: true,
    };

    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    if (options.temperature != null) body.temperature = options.temperature;

    if (systemPrompt) {
      body.system = systemPrompt;
    }

    // 声明在 try 之外，AbortError 分支也能带出已收到的用量
    let inputTokens = 0;
    try {
      const response = await this.fetchStream(
        'https://api.anthropic.com/v1/messages',
        body,
        options.signal
      );

      const toolBlocks = new Map<number, { id: string; name: string; arguments: string }>();
      // 输入 token 只在 message_start 的 message.usage 里给出；
      // message_delta 的 usage 只带 output_tokens，不能从那里取 input。

      for await (const data of this.readSSEStream(response)) {
        if (options.signal?.aborted) break;

        try {
          const parsed = JSON.parse(data);

          if (parsed.type === 'message_start') {
            inputTokens = Number(parsed.message?.usage?.input_tokens) || 0;
            continue;
          }

          if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
            toolBlocks.set(parsed.index ?? toolBlocks.size, {
              id: parsed.content_block.id || '',
              name: parsed.content_block.name || '',
              arguments: '',
            });
          }

          if (parsed.type === 'content_block_delta') {
            const delta = parsed.delta;
            if (delta?.type === 'text_delta') {
              yield { type: 'text-delta', textDelta: delta.text };
            } else if (delta?.type === 'thinking_delta') {
              yield { type: 'thinking-delta', thinkingDelta: delta.thinking };
            } else if (delta?.type === 'input_json_delta') {
              const block = toolBlocks.get(parsed.index ?? 0);
              if (block) block.arguments += delta.partial_json || '';
            }
          }

          if (parsed.type === 'message_delta') {
            for (const tc of toolBlocks.values()) {
              yield { type: 'tool-call', toolCall: tc };
            }
            const stopReason = parsed.delta?.stop_reason;
            yield {
              type: 'done',
              doneReason: stopReason === 'end_turn' ? 'stop' : 'length',
              usage: {
                inputTokens,
                outputTokens: Number(parsed.usage?.output_tokens) || 0,
              },
            };
            return;
          }

          if (parsed.type === 'error') {
            yield {
              type: 'error',
              error: { message: parsed.error?.message || '未知错误', code: 'ANTHROPIC_ERROR' },
            };
            return;
          }
        } catch {
          // 跳过解析失败
        }
      }

      yield { type: 'done', doneReason: 'stop', usage: { inputTokens, outputTokens: 0 } };
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        yield { type: 'done', doneReason: 'stop', usage: { inputTokens, outputTokens: 0 } };
        return;
      }
      yield {
        type: 'error',
        error: { message: (error as Error).message, code: 'API_ERROR' },
      };
    }
  }

  private buildMessages(options: ChatRequestOptions): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];

    for (const msg of options.messages) {
      if (msg.role === 'system') continue;

      if (msg.role === 'tool') {
        const block = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        };
        const last = messages[messages.length - 1];
        if (last?.role === 'user' && Array.isArray(last.content)) {
          (last.content as unknown[]).push(block);
        } else {
          messages.push({ role: 'user', content: [block] });
        }
        continue;
      }

      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const content: Array<Record<string, unknown>> = [];
        const text = typeof msg.content === 'string' ? msg.content : '';
        if (text) content.push({ type: 'text', text });
        for (const tc of msg.toolCalls) {
          let input: Record<string, unknown> = {};
          try { input = JSON.parse(tc.arguments || '{}'); } catch { input = {}; }
          content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
        }
        messages.push({ role: 'assistant', content });
        continue;
      }

      messages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: typeof msg.content === 'string'
          ? msg.content
          : (msg.content as any[]).map((part) => {
              if (part.type === 'image_url' && part.image_url) {
                const imgUrl = part.image_url.url as string;
                if (imgUrl.startsWith('data:')) {
                  const [header, rawData] = imgUrl.split(',');
                  const mimeMatch = header.match(/data:([^;]+)/);
                  const mediaType = mimeMatch ? mimeMatch[1] : 'image/png';
                  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: rawData } };
                }
                return { type: 'image', source: { type: 'url', url: imgUrl } };
              }
              return { type: 'text', text: part.text || '' };
            }),
      });
    }

    return messages;
  }

  /** 映射用户选择的模型 ID 到 Anthropic 实际模型 ID */
  private mapModelId(userModelId: string): string {
    const mapping: Record<string, string> = {
      'claude-opus-4-8': 'claude-opus-4-8',
      'claude-sonnet-5': 'claude-sonnet-5',
      'claude-haiku-4-5': 'claude-haiku-4-5-20251001',
    };
    return mapping[userModelId] || userModelId;
  }
}
