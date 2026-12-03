// Agent 执行循环 — 类 Claude Code 的工具调用循环
// 使用标准 tool 协议（assistant.toolCalls + role:'tool' 结果），
// OpenAI 兼容系适配器（openai/deepseek/qwen/glm/moonshot 及自定义 baseUrl）完整支持；
// 其余适配器不支持工具时自然退化为纯对话。
import { ModelRouter } from '../../adapters/index';
import { mcpManager } from '../ipc/mcp.ipc';
import type { UnifiedMessage, UnifiedStreamChunk } from '../../adapters/types';
import { logger } from '../utils/logger';
import { executeBuiltinTool, getBuiltinToolDefinitions } from './builtin-tools';
import { addUsage, emptyUsage } from './usage';
import { LanguageModelToolsService } from './language-model-tools';
import {
  createPlan, updatePlanStep, setTodos, addSubAgent, finishSubAgent, approvePlan, getAgentState,
} from './agent-state';
import { runPreHooks, runPostHooks } from './hooks';

interface AgentRunOptions {
  providerId: string;
  modelId: string;
  apiKey: string;
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
  messages: UnifiedMessage[];
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Agent 模式：注入内置工具与系统提示词 */
  agentMode?: boolean;
  /** Agent 工作区根目录（沙箱） */
  cwd?: string;
  /** 命令执行确认（转发到渲染进程弹窗） */
  requestConfirm?: (title: string, detail: string) => Promise<boolean>;
  /** 本轮文件改动检查点 */
  checkpointId?: string;
  /** 计划提交后的批准等待（Plan 模式） */
  requestPlanApproval?: () => Promise<boolean>;
  /** 子代理递归深度：>0 时不再注册 task 工具，避免无限派生 */
  depth?: number;
  onChunk: (chunk: UnifiedStreamChunk) => void;
}

const MAX_ITERATIONS = 20;
const MAX_TOOL_OUTPUT = 16 * 1024;

function buildAgentSystemPrompt(cwd: string): string {
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  return [
    '你是小小榆 Agent，一个运行在用户桌面上的编程智能体。你可以操作用户打开的项目目录来完成任务。',
    '',
    `# 环境`,
    `- 操作系统: ${platform}`,
    `- 当前工作区: ${cwd}（你的所有文件操作和命令都以它为根目录）`,
    `- 当前时间: ${new Date().toLocaleString('zh-CN')}`,
    '',
    '# 可用工具',
    '- list_dir: 浏览目录结构',
    '- read_file: 读文件（带行号，可分段）',
    '- edit_file: 精确字符串替换修改文件（优先使用，不要整文件重写）',
    '- write_file: 新建文件或整体重写',
    '- search_files: 按文件名或内容搜索',
    '- search_codebase: 语义/向量检索代码库（不知道代码在哪时优先用它）',
    '- build_codebase_index: 建立或更新语义索引（search_codebase 为空时先跑它）',
    '- edit_file / write_file: 提出文件改动后，先向用户展示逐文件 diff；只有用户批准后才会原子写入。',
    '- run_command: 在工作区执行 shell 命令（构建/测试/git 等，执行前用户会收到确认）',
    '',
    '# 工作准则',
    '1. 先观察再动手：修改前先 read_file / search_files 了解现状，不要凭空猜测文件内容。',
    '2. 改代码优先用 edit_file 做最小修改；edit_file 的 old_string 必须与文件内容逐字符一致（含缩进）。文件改动会逐项等待用户批准，不要把批准视为自动获得。',
    '3. run_command 用非交互命令；Windows 环境注意路径用反斜杠或引号包裹。',
    '4. 完成任务后给出简洁的中文总结：做了什么、改了哪些文件、如何验证。',
    '5. 遵循项目已有代码风格；不擅自删除无关内容；不做超出用户请求范围的改动。',
    '6. 一次回复中可以调用多个相互独立的工具；有依赖关系的工具请分步调用。',
    '7. 复杂任务（3 步以上或有写操作）必须先调用 plan 提交计划，等待用户批准后再动手；执行中用 todo_write 更新进度。',
    '8. 需要并行调研多个方向时，用 task 派生只读子代理；子代理不能写文件。',
  ].join('\n');
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md'];

/** 读取项目级指令文件（Cursor / Claude Code 约定），注入系统提示词 */
async function withProjectInstructions(systemPrompt: string | undefined, cwd: string): Promise<string | undefined> {
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    const blocks: string[] = [];
    for (const rel of INSTRUCTION_FILES) {
      const file = path.join(cwd, rel);
      try {
        const content = (await fs.readFile(file, 'utf8')).trim();
        if (content) blocks.push(`# 项目指令（来自 ${rel}）\n${content.slice(0, 12000)}`);
      } catch { /* 文件不存在，跳过 */ }
    }
    if (blocks.length === 0) return systemPrompt;
    return [systemPrompt, ...blocks].filter(Boolean).join('\n\n');
  } catch {
    return systemPrompt;
  }
}

/**
 * RAG 注入：用最后一条用户消息做语义检索，把命中的代码片段拼到系统提示词尾部。
 * 任何异常都吞掉——检索是增强项，绝不能因为它失败而阻断对话。
 */
async function withRagContext(systemPrompt: string | undefined, cwd: string, messages: UnifiedMessage[]): Promise<string | undefined> {
  try {
    const { getConfig, search, stats } = await import('../rag/rag-store');
    const cfg = getConfig();
    if (!cfg.autoInject) return systemPrompt;

    const s = stats(cwd);
    if (s.chunks === 0) return systemPrompt;

    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    const text = typeof lastUser?.content === 'string'
      ? lastUser.content
      : Array.isArray((lastUser as any)?.content)
        ? ((lastUser as any).content as any[]).map((p: any) => p?.text || '').join(' ')
        : '';
    const query = text.trim();
    if (query.length < 4) return systemPrompt;

    const { embed } = await import('../rag/embedder');
    const hits = await search(cwd, query, Math.max(1, cfg.topK || 6), async (texts) => {
      try {
        const r = await embed(texts, cfg);
        return r.vectors;
      } catch {
        return [];
      }
    });
    if (hits.length === 0) return systemPrompt;

    const blocks = hits.map(h => {
      const body = h.content.length > 1600 ? h.content.slice(0, 1600) + '\n…(截断)' : h.content;
      return `── ${h.path}:${h.startLine}-${h.endLine}（相关度 ${h.score.toFixed(2)}）\n${body}`;
    });
    const ragBlock = [
      '',
      '# 检索到的相关代码（来自工作区语义索引，仅供参考，修改前仍需 read_file 确认原文）',
      blocks.join('\n\n'),
    ].join('\n');
    logger.info(`RAG 注入 ${hits.length} 个片段`);
    return [systemPrompt, ragBlock].filter(Boolean).join('\n');
  } catch (e: any) {
    logger.warn(`RAG 注入失败（忽略）: ${e?.message}`);
    return systemPrompt;
  }
}

export class AgentRunner {
  private modelRouter: ModelRouter;

  constructor(modelRouter: ModelRouter) {
    this.modelRouter = modelRouter;
  }

  async *run(options: AgentRunOptions): AsyncGenerator<UnifiedStreamChunk> {
    const agentMode = !!options.agentMode && !!options.cwd;
    let messages = [...options.messages];
    let iteration = 0;

    // 工具先注册，再按当前模型过滤。未声明 models 的工具对所有模型可见。
    const toolService = new LanguageModelToolsService();
    const modelInfo = { id: options.modelId, vendor: options.providerId };
    if (agentMode) {
      for (const def of getBuiltinToolDefinitions()) {
        toolService.registerTool({
          id: def.name,
          source: 'internal',
          modelDescription: def.description,
          inputSchema: def.parameters,
          invoke: (parameters) => executeBuiltinTool(def.name, parameters, {
            cwd: options.cwd!,
            requestConfirm: options.requestConfirm,
            checkpointId: options.checkpointId,
          }),
        });
      }
    }
    for (const mcpTool of mcpManager.getAllTools()) {
      toolService.registerTool({
        id: mcpTool.name,
        source: 'mcp',
        modelDescription: `[MCP:${mcpTool.serverName}] ${mcpTool.description}`,
        inputSchema: mcpTool.inputSchema,
        invoke: async (parameters) => {
          // MCP 工具跑在主进程、不受内置工具的 cwd 沙箱约束：
          // 执行前必须和内置写操作一样经过用户确认，否则 Agent 可在无感知下产生副作用。
          if (options.requestConfirm) {
            const detail = typeof parameters === 'object'
              ? JSON.stringify(parameters, null, 2)
              : String(parameters ?? '');
            const allowed = await options.requestConfirm(
              `调用 MCP 工具 [${mcpTool.serverName}] ${mcpTool.name}`,
              `${detail}\n\n注意：外部 MCP 工具的改动不在本轮撤销检查点范围内。`,
            );
            if (!allowed) return { success: false, output: '用户拒绝了该 MCP 工具调用' };
          }
          try {
            const result = await mcpManager.callTool(mcpTool.serverId, mcpTool.name, parameters);
            // MCP 协议用 isError 标记失败；旧版无条件 success:true 会把失败喂给模型继续推理
            const failed = !!result && typeof result === 'object'
              && ((result as any).isError === true || !!(result as any).error);
            return {
              success: !failed,
              output: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            };
          } catch (error: any) {
            return { success: false, output: `MCP 工具调用失败：${error?.message || String(error)}` };
          }
        },
      });
    }
    // Plan 模式：plan 工具提交计划并等待用户批准；批准前拦截所有写操作。
    if (agentMode && (options.depth || 0) === 0) {
      toolService.registerTool({
        id: 'plan',
        source: 'internal',
        modelDescription: '【复杂任务必须先调用】提交分步执行计划并等待用户批准。用户批准后才允许写文件/执行命令。参数 goal 为目标，steps 为步骤数组（每项含 title、可选 detail）。',
        inputSchema: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: '一句话目标' },
            steps: {
              type: 'array',
              description: '执行步骤，3-8 步为宜',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  detail: { type: 'string' },
                },
                required: ['title'],
              },
            },
          },
          required: ['goal', 'steps'],
        },
        invoke: async (parameters) => {
          const goal = String(parameters.goal || '').trim();
          const rawSteps = Array.isArray(parameters.steps) ? parameters.steps : [];
          const steps = rawSteps
            .map((s: any) => ({ title: String(s?.title || '').trim(), detail: s?.detail ? String(s.detail) : undefined }))
            .filter((s: any) => s.title);
          if (!goal || steps.length === 0) return { success: false, output: '计划缺少 goal 或 steps' };
          createPlan(goal, steps);
          const approved = options.requestPlanApproval
            ? await options.requestPlanApproval()
            : true;
          approvePlan(approved);
          return {
            success: approved,
            output: approved
              ? '用户已批准计划。按步骤执行，并在开始/完成每步时调用 todo_write 更新进度。'
              : '用户拒绝了计划。请询问用户希望如何调整，然后重新提交 plan。',
          };
        },
      });

      toolService.registerTool({
        id: 'todo_write',
        source: 'internal',
        modelDescription: '更新任务清单。在开始处理任务、完成一步、发现新任务时调用，让用户实时看到进度。参数 todos 为完整列表（会整体替换）。',
        inputSchema: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: '任务描述' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '状态' },
                },
                required: ['content'],
              },
            },
          },
          required: ['todos'],
        },
        invoke: async (parameters) => {
          const raw = Array.isArray(parameters.todos) ? parameters.todos : [];
          const todos = raw.map((t: any) => ({
            content: String(t?.content || '').trim(),
            status: ['pending', 'in_progress', 'completed'].includes(t?.status) ? t.status : 'pending',
          })).filter((t: any) => t.content);
          setTodos(todos);
          // 同步计划步骤状态：按 todo 顺序对齐 plan.steps
          todos.forEach((t: any, i: number) => {
            if (t.status === 'in_progress') updatePlanStep(i, 'running');
            else if (t.status === 'completed') updatePlanStep(i, 'done');
          });
          return { success: true, output: `已更新 ${todos.length} 项任务` };
        },
      });

      toolService.registerTool({
        id: 'task',
        source: 'internal',
        modelDescription: '派生子代理并行处理一个独立的只读调研任务（例如搜索代码、分析文件）。子代理不能写文件或执行命令，结果会返回给你。适合并行查多个方向。',
        inputSchema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: '交给子代理的任务描述，要具体' },
          },
          required: ['description'],
        },
        invoke: async (parameters) => {
          const description = String(parameters.description || '').trim();
          if (!description) return { success: false, output: '缺少 description' };
          const task = addSubAgent(description);
          try {
            const output = await this.runSubAgent(description, options);
            finishSubAgent(task.id, 'success', output);
            return { success: true, output };
          } catch (error: any) {
            const msg = `子代理失败: ${error?.message || String(error)}`;
            finishSubAgent(task.id, 'error', msg);
            return { success: false, output: msg };
          }
        },
      });
    }

    const tools = toolService.toDefinitions(modelInfo);

    let totalUsage = emptyUsage();

    let systemPrompt = agentMode && options.cwd
      ? [options.systemPrompt, buildAgentSystemPrompt(options.cwd)].filter(Boolean).join('\n\n')
      : options.systemPrompt;

    // 项目指令文件 + RAG 语义检索
    if (agentMode && options.cwd) {
      systemPrompt = await withProjectInstructions(systemPrompt, options.cwd);
      systemPrompt = await withRagContext(systemPrompt, options.cwd, messages);
    }

    while (iteration < MAX_ITERATIONS) {
      iteration++;
      logger.info(`Agent iteration ${iteration}: 发送 ${messages.length} 条消息, ${tools.length} 个工具`);

      const assistantText: string[] = [];
      const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
      let doneChunk: UnifiedStreamChunk | null = null;

      const stream = this.modelRouter.chat({
        providerId: options.providerId,
        modelId: options.modelId,
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
        extraHeaders: options.extraHeaders,
        messages,
        systemPrompt,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        signal: options.signal,
        tools: tools.length > 0 ? tools : undefined,
      });

      for await (const chunk of stream) {
        if (options.signal?.aborted) {
          yield { type: 'done', doneReason: 'error', usage: totalUsage };
          return;
        }

        // ⚠️ 适配器每轮模型回复结束都会发 done。
        //    绝不能把它透传给外层——chat.ipc / 渲染层收到 done 就会收尾，
        //    后面的工具执行与后续迭代全部被截断（2026-09-19 线上踩过）。
        if (chunk.type === 'done') {
          totalUsage = addUsage(totalUsage, chunk.usage);
          doneChunk = { ...chunk, usage: totalUsage };
          break;
        }

        if (chunk.type === 'error') {
          yield chunk;
          return;
        }

        if (chunk.type === 'text-delta' && chunk.textDelta) {
          assistantText.push(chunk.textDelta);
        } else if (chunk.type === 'tool-call' && chunk.toolCall) {
          toolCalls.push(chunk.toolCall);
        }

        // 透传给前端（tool-call 也会流式到达 UI）
        yield chunk;
      }

      // 无工具调用 → Agent 循环结束，此时才把最后一轮的 done 交给外层收尾
      if (toolCalls.length === 0) {
        logger.info(`Agent iteration ${iteration}: 无工具调用，循环结束`);
        if (doneChunk) yield doneChunk;
        return;
      }

      // 追加 assistant 消息（携带工具调用），再逐个执行并追加 tool 结果
      const assistantMsg: UnifiedMessage = {
        role: 'assistant',
        content: assistantText.join(''),
        toolCalls,
      };
      messages = [...messages, assistantMsg];

      for (const tc of toolCalls) {
        if (options.signal?.aborted) {
          yield { type: 'done', doneReason: 'error', usage: totalUsage };
          return;
        }

        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.arguments || '{}'); } catch { /* 参数不合法时保持空对象 */ }
        logger.info(`Agent iteration ${iteration}: 执行工具 ${tc.name}`);
        let success = false;
        let output = '';

        // Plan 模式闸门：计划未获批准时，写操作/命令/子代理一律拦截。
        // plan / todo_write 自身不受限，否则用户永远无法重新提交计划。
        const planGateTools = new Set(['write_file', 'edit_file', 'run_command', 'task']);
        if ((options.depth || 0) === 0 && agentMode && planGateTools.has(tc.name)) {
          const plan = getAgentState().plan;
          if (plan && !plan.approved) {
            output = '计划尚未获得用户批准，写操作已被拦截。请先调用 plan 提交计划并等待用户批准。';
            yield { type: 'tool-result', toolResult: { id: tc.id, name: tc.name, success: false, output } };
            messages = [...messages, { role: 'tool' as const, toolCallId: tc.id, content: `[已拦截] ${output}` }];
            continue;
          }
        }

        try {
          // PreToolUse：钩子非零退出 → 拦截工具
          const pre = await runPreHooks(tc.name, args, options.cwd || '');
          if (pre.blocked) {
            success = false;
            output = pre.reason;
          } else {
            const result = await toolService.invokeTool(tc.name, args, modelInfo);
            success = result.success;
            output = result.output;
            // PostToolUse：失败不影响主流程
            await runPostHooks(tc.name, args, result, options.cwd || '');
          }
        } catch (error) {
          logger.error(`工具执行失败: ${tc.name}`, error as Error);
          output = `工具 "${tc.name}" 执行失败: ${(error as Error).message}`;
        }

        output = output.length > MAX_TOOL_OUTPUT
          ? output.slice(0, MAX_TOOL_OUTPUT) + `\n... (输出已截断，总长 ${output.length} 字符)`
          : output;

        // 结构化结果推给前端渲染工具卡片
        yield { type: 'tool-result', toolResult: { id: tc.id, name: tc.name, success, output } };

        // 标准工具消息回传给模型
        messages = [...messages, {
          role: 'tool' as const,
          toolCallId: tc.id,
          content: success
            ? output
            : `[执行失败] ${output}`,
        }];
      }
    }

    logger.warn(`Agent 达到最大迭代次数 ${MAX_ITERATIONS}，强制终止`);
    yield { type: 'error', error: { message: 'Agent 循环超过最大迭代次数', code: 'MAX_ITERATIONS' } };
  }

  /**
   * 子代理：独立跑一轮只读 Agent，复用同一模型与 provider 配置。
   * 只注册只读工具（list_dir/read_file/search_files/search_codebase），无 MCP、无写操作。
   */
  private async runSubAgent(description: string, parent: AgentRunOptions): Promise<string> {
    const sub = new LanguageModelToolsService();
    for (const def of getBuiltinToolDefinitions()) {
      if (!['list_dir', 'read_file', 'search_files', 'search_codebase'].includes(def.name)) continue;
      sub.registerTool({
        id: def.name,
        source: 'internal',
        modelDescription: def.description,
        inputSchema: def.parameters,
        invoke: (parameters) => executeBuiltinTool(def.name, parameters, {
          cwd: parent.cwd!,
          requestConfirm: undefined,
          checkpointId: undefined,
        }),
      });
    }
    const messages: UnifiedMessage[] = [
      { role: 'user', content: description },
    ];
    const chunks: string[] = [];
    let done = false;
    for (let i = 0; i < 6 && !done; i++) {
      const stream = this.modelRouter.chat({
        providerId: parent.providerId,
        modelId: parent.modelId,
        apiKey: parent.apiKey,
        baseUrl: parent.baseUrl,
        extraHeaders: parent.extraHeaders,
        messages,
        systemPrompt: '你是一个只读的子代理，负责调研任务。只输出调研结论，不要声称已修改任何文件。',
        temperature: parent.temperature,
        maxTokens: parent.maxTokens,
        signal: parent.signal,
        tools: sub.toDefinitions({ id: parent.modelId, vendor: parent.providerId }),
      });
      const calls: Array<{ id: string; name: string; arguments: string }> = [];
      for await (const chunk of stream) {
        if (parent.signal?.aborted) throw new Error('用户中断了子代理');
        if (chunk.type === 'done') { done = true; break; }
        if (chunk.type === 'error') throw new Error(chunk.error?.message || '子代理模型错误');
        if (chunk.textDelta) chunks.push(chunk.textDelta);
        if (chunk.type === 'tool-call' && chunk.toolCall) calls.push(chunk.toolCall);
      }
      if (calls.length === 0) break;
      messages.push({ role: 'assistant', content: chunks.join(''), toolCalls: calls });
      for (const tc of calls) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.arguments || '{}'); } catch {}
        const result = await sub.invokeTool(tc.name, args, { id: parent.modelId, vendor: parent.providerId });
        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          content: result.success ? result.output.slice(0, MAX_TOOL_OUTPUT) : `[失败] ${result.output}`,
        });
      }
      done = false; // 继续下一轮让模型总结
    }
    return chunks.join('').slice(0, MAX_TOOL_OUTPUT) || '（子代理未返回内容）';
  }
}
