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
import { compactForModel, estimateTokens } from './compact';
import { formatSkillCatalog, type SkillGrant } from './skill-loader';
import { warmUp } from './ts-service';
import { planToolBatches } from './tool-scheduler';
import { registerMcpTools, buildMcpHint } from './mcp-tools';
import { buildMemoryPrompt } from './memory';
import { getPermissionConfig } from './permissions';
import { SamplingBudget, SamplingQuotaExceeded, loadQuotaFromSettings } from './sampling-budget';
import { getDatabase } from '../store/database';
import { pathToFileURL } from 'url';
import path from 'path';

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
  /** 沙箱根目录（默认 = cwd）。工作区位于用户主目录下时放宽为主目录，允许写桌面等外部位置 */
  sandboxRoot?: string;
  /** 计划模式：先只读调研并提交 plan，用户批准后才解锁写操作 */
  planMode?: boolean;
  /** 子代理递归深度：>0 时不再注册 task 工具，避免无限派生 */
  depth?: number;
  /** 每轮迭代前回报上下文用量（渲染层展示 + 阈值自动压缩提示） */
  onContextUsage?: (usage: ContextUsageInfo) => void;
  onChunk: (chunk: UnifiedStreamChunk) => void;
}

/** 上下文用量明细（token 均为粗估：字符数 / 3） */
export interface ContextUsageInfo {
  /** 本轮将要发送的总 token（系统提示词 + 工具定义 + 对话消息） */
  usedTokens: number;
  /** 模型上下文窗口（设置 agent:context_window，默认 128K） */
  contextWindow: number;
  breakdown: {
    /** 系统提示词（不含技能段） */
    system: number;
    /** 内置工具及子智能体定义 */
    tools: number;
    /** 连接器及 MCP 工具定义 */
    mcp: number;
    /** 技能系统提示词 */
    skills: number;
    /** 对话消息 */
    messages: number;
  };
  /** 本轮是否触发了自动压缩 */
  compacted: boolean;
}

const MAX_ITERATIONS = 20;
const MAX_TOOL_OUTPUT = 16 * 1024;
/** 计划模式下允许的只读工具：调研用，不产生任何副作用 */
const PLAN_READ_ONLY_TOOLS = new Set([
  'list_dir', 'read_file', 'search_files', 'search_codebase',
  'web_fetch', 'web_search', 'run_diagnostics',
  'list_skills', 'use_skill', 'memory',
  'git_status', 'git_diff', 'git_log', 'build_codebase_index',
]);
const PLAN_BLOCKED_OUTPUT =
  '计划模式：该工具有副作用，已被禁用。请先用只读工具（read_file / search_files / web_search / git_diff 等）完成调研，' +
  '然后调用 plan 工具提交计划；用户批准后即可解除限制开始执行。';
/** 同一批只读工具的最大并发数（再高收益递减，且会挤占文件句柄） */
const TOOL_CONCURRENCY = Number(process.env.XXY_TOOL_CONCURRENCY || 6);
/** 上下文预算（token）。超预算时把旧消息压成摘要，避免长任务中途爆窗。
 *  默认取模型上下文窗口的 80%（agent:context_window 设置，默认 128K）；env 兜底。 */
function readContextWindow(): number {
  const fromEnv = Number(process.env.XXY_CONTEXT_WINDOW || 0);
  if (fromEnv > 0) return fromEnv;
  try {
    const db = getDatabase();
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    let value: string | null = null;
    stmt.bind(['agent:context_window']);
    if (stmt.step()) value = stmt.getAsObject()?.value ?? null;
    stmt.free();
    const n = Number(value);
    if (Number.isFinite(n) && n >= 8_000) return n;
  } catch { /* 数据库不可用时走默认值 */ }
  return 128_000;
}

/** 历史摘要的硬上限，防止多轮压缩后摘要本身无限膨胀 */
const DIGEST_MAX_CHARS = 4_000;

function buildAgentSystemPrompt(cwd: string, sandboxRoot?: string): string {
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  // 未打开具体项目时，主进程会把工作区回退到用户主目录：桌面、下载、文档都在沙箱内
  const home = path.resolve(process.platform === 'win32'
    ? (process.env.USERPROFILE || process.env.HOME || cwd)
    : (process.env.HOME || cwd));
  const isHome = path.resolve(cwd) === home;
  const root = path.resolve(sandboxRoot || cwd);
  const isRootHome = root === home;
  const workspaceLine = isHome
    ? `- 当前工作区: ${cwd}（用户没有打开具体项目，这是你的默认沙箱 = 用户主目录。桌面在此目录下的 Desktop 子目录，下载在 Downloads 子目录）`
    : isRootHome
      ? `- 当前工作区: ${cwd}（相对路径以它为基准）。你的沙箱边界是用户主目录 ${root}：除了工作区，你也可以用绝对路径读写桌面（${path.join(root, 'Desktop')}）、下载、文档等主目录下的其他位置（写入会请求用户确认）`
      : `- 当前工作区: ${cwd}（你的所有文件操作和命令都以它为根目录）`;
  // 长期记忆注入：全局 + 项目两级 MEMORY.md，Agent 可用 memory 工具增改
  const memorySection = buildMemoryPrompt(cwd);
  return [
    '你是小小榆 Agent，一个运行在用户桌面上的编程智能体。你可以操作用户打开的项目目录来完成任务。',
    '',
    `# 环境`,
    `- 操作系统: ${platform}`,
    workspaceLine,
    `- 当前时间: ${new Date().toLocaleString('zh-CN')}`,
    ...(memorySection ? ['', memorySection] : []),
    '',
    '# 可用工具',
    '- list_dir: 浏览目录结构',
    '- read_file: 读文件（带行号，可分段）',
    '- edit_file: 精确字符串替换修改文件（优先使用，不要整文件重写）',
    '- apply_patch: 一次提交多文件改动，全部成功才落盘（跨文件重构必用）',
    '- write_file: 新建文件或整体重写',
    '- list_skills / use_skill: 查看并加载已注册技能（有匹配技能时先加载再动手）',
    '- install_skill: 从地址安装技能（用户发来 GitHub/Gitee 技能地址时用它下载到技能库）',
    '- search_files: 按文件名 / 内容关键字 / glob 搜索（遵守 .gitignore）',
    '- search_codebase: 语义/向量检索代码库（不知道代码在哪时优先用它）',
    '- build_codebase_index: 建立或更新语义索引（search_codebase 为空时先跑它）',
    '- edit_file / write_file: 提出文件改动后，先向用户展示逐文件 diff；只有用户批准后才会原子写入。',
    '- run_command: 执行一次性命令（构建/测试/git/装依赖），会阻塞到命令结束，执行前用户会确认',
    '- start_process: 启动常驻进程（dev server / watch / 长任务），立即返回进程 id，不阻塞',
    '- read_process_output: 读取后台进程增量日志，可 wait_ms 等待服务就绪或编译完成',
    '- kill_process / list_processes: 终止 / 查看后台进程',
    '- web_search: 联网搜索（找文档、查报错、确认版本行为）',
    '- web_fetch: 抓取网页正文（官方文档、API 说明）',
    '- run_diagnostics: 跑项目自带 typecheck / lint，列出错误',
    '- memory: 读写你的长期记忆（跨会话生效；用户偏好、项目约定、踩坑教训当场记一条）',
    '',
    '# 工作准则',
    '1. 先观察再动手：修改前先 read_file / search_files 了解现状，不要凭空猜测文件内容。',
    '2. 改代码优先用 edit_file 做最小修改；edit_file 的 old_string 必须与文件内容逐字符一致（含缩进）。文件改动会逐项等待用户批准，不要把批准视为自动获得。',
    '3. run_command 用非交互命令；Windows 环境注意路径用反斜杠或引号包裹。',
    '4. 完成任务后给出简洁的中文总结：做了什么、改了哪些文件、如何验证。',
    '5. 遵循项目已有代码风格；不擅自删除无关内容；不做超出用户请求范围的改动。',
    '6. 需要看多个文件/搜多个关键词时，在同一轮里一次性发出全部只读调用（read_file / search_files / web_fetch 会并发执行，比一个个问快得多）；有依赖关系的调用才分步。',
    '7. 复杂任务（3 步以上或有写操作）必须先调用 plan 提交计划，等待用户批准后再动手；执行中用 todo_write 更新进度。',
    '8. 需要并行调研多个方向时，用 task 的 tasks 数组一次派生多个只读子代理；子代理不能写文件。',
    '9. 启动 dev server / watch 一律用 start_process，绝不能用 run_command（会一直阻塞到超时被杀）。启动后必须用 read_process_output 确认端口就绪，任务结束时用 kill_process 清理。',
    '10. 每次 write_file / edit_file / apply_patch 后，工具结果里会附带该文件的类型错误——出现就立刻修，不要继续往下做。收尾前再调一次 run_diagnostics 做项目级确认。',
    '11. 不确定某个 API / 报错 / 版本行为时，用 web_search + web_fetch 查证，不要凭记忆编造。',
    '12. 改动涉及 2 个以上文件（改接口 + 改调用方、重命名、批量重构）一律用 apply_patch 一次提交，不要拆成多次 edit_file——中间态会让项目编译不过。',
    '13. 动手前若有同名/同领域的技能，先 use_skill 取回说明再执行；技能声明了 allowed-tools / allowed-commands 时，范围内的操作不弹窗，范围外的副作用工具会被直接拒绝（严格模式），此时要么换技能，要么请用户放宽。',
    '14. 运行技能脚本时，use_skill 会给出已扫描到的真实脚本路径与可直接执行的命令；照抄即可，并给 run_command 传 cwd（技能目录，相对工作区），不要自己拼绝对路径或猜解释器。',
    '15. 面向用户的回复用自然语言叙述，像资深工程师当面汇报：说清做了什么、为什么这么做、结果如何。不要在正文里堆砌工具名、参数、JSON 或命令行日志（工具调用由界面以卡片展示，正文重复一遍是噪声）。过程性的话（"我现在去读文件"）一句带过即可，把篇幅留给结论和关键信息。',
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

  /**
   * MCP 服务器会在运行中热更新工具（notifications/tools/list_changed）。
   * 订阅是进程级的，上一轮若不取消，监听器会一直堆积。
   */
  private static activeMcpSubscription: (() => void) | null = null;

  async *run(options: AgentRunOptions): AsyncGenerator<UnifiedStreamChunk> {
    const agentMode = !!options.agentMode && !!options.cwd;
    // 计划模式：plan 提交并获用户批准前，只放行只读工具
    const planMode = !!options.planMode && agentMode;
    let planApproved = !planMode;
    let messages = [...options.messages];
    let iteration = 0;
    /** 本轮生效的技能授权（use_skill 设置，只影响本轮） */
    let activeSkillGrant: SkillGrant | null = null;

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
          invoke: (parameters) => {
            if (planMode && !planApproved && !PLAN_READ_ONLY_TOOLS.has(def.name)) {
              logger.info(`计划模式拦截副作用工具: ${def.name}`);
              return Promise.resolve({ success: false, output: PLAN_BLOCKED_OUTPUT });
            }
            return executeBuiltinTool(def.name, parameters, {
              cwd: options.cwd!,
              sandboxRoot: options.sandboxRoot,
              requestConfirm: options.requestConfirm,
              checkpointId: options.checkpointId,
              getActiveSkill: () => activeSkillGrant,
              onSkillActivated: (grant) => { activeSkillGrant = grant; },
            });
          },
        });
      }
    }
    // MCP：工具 + 资源 + 提示词。工具过多时自动降级为「清单 + 调用」两个入口，
    // 否则光 schema 就能吃掉一半上下文预算。
    const mcpOpts = {
      requestConfirm: options.requestConfirm,
      getActiveSkill: () => activeSkillGrant,
      planGate: planMode ? () => planApproved : undefined,
    };
    const mcpSummary = registerMcpTools(toolService, mcpManager, mcpOpts);

    // 把工作区暴露为 MCP 根目录：服务器据此判断「能碰哪些文件」
    if (options.cwd) {
      mcpManager.setRoots([{
        uri: pathToFileURL(path.resolve(options.cwd)).href,
        name: path.basename(path.resolve(options.cwd)) || 'workspace',
      }]);
    }

    // sampling：服务器可以反过来借用当前模型。这会产生实际费用，
    // 因此只在「完全授权」档开放，其余档明确报不支持。
    // 而且必须限量——权限档说的是「可以花」，不是「随便花」。
    // 每次 run() 一个新预算 = 天然的单轮配额；服务器并发轰炸也绕不过（先占后调）。
    const samplingBudget = new SamplingBudget(loadQuotaFromSettings());
    mcpManager.setSamplingHandler(async (params) => {
      if (getPermissionConfig().mode !== 'full') {
        throw new Error('sampling 已禁用：需要用户在设置里切到「完全授权」模式');
      }
      const rawMessages = Array.isArray(params?.messages) ? params.messages : [];
      const samplingMessages: UnifiedMessage[] = rawMessages.map((m: any) => {
        const content = m?.content;
        let text = '';
        if (typeof content === 'string') text = content;
        else if (Array.isArray(content)) {
          text = content.map((p: any) => (p?.type === 'text' ? p.text : `[${p?.type || 'binary'}]`)).join('\n');
        } else if (content?.type === 'text') text = content.text;
        return { role: m?.role === 'assistant' ? 'assistant' : 'user', content: text };
      });
      const maxTokens = Math.min(4_096, Math.max(64, Number(params?.maxTokens) || 512));

      const inputChars = samplingMessages.reduce((n, m) => n + m.content.length, 0)
        + (typeof params?.systemPrompt === 'string' ? params.systemPrompt.length : 0);
      const reservation = samplingBudget.tryReserve(SamplingBudget.estimateCost(inputChars, maxTokens));
      if (!reservation.ok) {
        logger.warn(`[MCP] sampling 被配额拒绝：${reservation.reason}`);
        throw new SamplingQuotaExceeded(reservation.reason || 'sampling 配额已用尽');
      }
      logger.info(
        `[MCP] sampling 放行（第 ${reservation.usedCalls}/${samplingBudget.quota.maxCalls} 次，`
        + `累计约 ${reservation.usedTokens}/${samplingBudget.quota.maxTokens} tokens）`,
      );

      const stream = this.modelRouter.chat({
        providerId: options.providerId,
        modelId: options.modelId,
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
        extraHeaders: options.extraHeaders,
        messages: samplingMessages,
        systemPrompt: typeof params?.systemPrompt === 'string' ? params.systemPrompt : undefined,
        maxTokens,
        signal: options.signal,
      });
      let text = '';
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta' && chunk.textDelta) text += chunk.textDelta;
        if (chunk.type === 'error') throw new Error(chunk.error?.message || 'sampling 调用失败');
        if (chunk.type === 'done') break;
      }
      return {
        role: 'assistant',
        content: { type: 'text', text },
        model: options.modelId,
      };
    });
    if (mcpSummary.toolCount > 0 || mcpSummary.resourceCount > 0) {
      logger.info(
        `MCP: ${mcpSummary.toolCount} 工具 / ${mcpSummary.resourceCount} 资源 / ${mcpSummary.promptCount} 提示词` +
        `${mcpSummary.completionCount ? ' / 支持参数补全' : ''}` +
        `${mcpSummary.loggingEnabled ? ' / 支持服务器日志' : ''}` +
        `${mcpSummary.lazy ? '（懒加载模式）' : ''}`,
      );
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
          // 计划模式下批准即解锁全部工具（拒绝则维持只读，让模型改计划）
          if (approved) planApproved = true;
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
        modelDescription: `派生子代理处理独立的只读调研任务（搜索代码、分析文件、查文档）。子代理不能写文件或执行命令。
支持并行：tasks 传多个任务描述时同时开跑，结果一起返回——比一个个串行问快得多。单任务用 description。`,
        inputSchema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: '单个任务描述' },
            tasks: {
              type: 'array',
              description: '多个独立任务，并行执行（最多 4 个）',
              items: { type: 'string' },
            },
          },
        },
        invoke: async (parameters) => {
          const many = Array.isArray(parameters.tasks)
            ? parameters.tasks.map((t: any) => String(t || '').trim()).filter(Boolean).slice(0, 4)
            : [];
          const single = String(parameters.description || '').trim();
          const descriptions = many.length > 0 ? many : (single ? [single] : []);
          if (descriptions.length === 0) return { success: false, output: '缺少 description 或 tasks' };

          // 并行派生：每个子代理有独立 messages，互不干扰
          const results = await Promise.all(descriptions.map(async (description) => {
            const task = addSubAgent(description);
            try {
              const output = await this.runSubAgent(description, options);
              finishSubAgent(task.id, 'success', output);
              return { description, ok: true, output };
            } catch (error: any) {
              const msg = `子代理失败: ${error?.message || String(error)}`;
              finishSubAgent(task.id, 'error', msg);
              return { description, ok: false, output: msg };
            }
          }));

          if (results.length === 1) {
            return { success: results[0].ok, output: results[0].output };
          }
          const merged = results.map((r, i) =>
            `── 任务 ${i + 1}：${r.description}\n${r.ok ? '' : '[失败] '}${r.output}`,
          ).join('\n\n');
          return { success: results.every((r) => r.ok), output: merged };
        },
      });
    }

    let tools = toolService.toDefinitions(modelInfo);
    let toolsDirty = false;

    // 服务器热更新工具后，下一轮必须用新 schema，否则模型会照着旧清单调用已改名的工具
    AgentRunner.activeMcpSubscription?.();
    AgentRunner.activeMcpSubscription = mcpManager.onChanged((kind) => {
      if (kind !== 'tools') return;
      try {
        toolService.removeToolsBySource('mcp');
        registerMcpTools(toolService, mcpManager, mcpOpts);
        toolsDirty = true;
        logger.info('MCP 工具列表已热更新，下一轮生效');
      } catch (error: any) {
        logger.warn(`MCP 工具热更新失败: ${error?.message}`);
      }
    });

    let totalUsage = emptyUsage();
    /** 累积的历史摘要；每轮压缩后并入 system 提示 */
    let compactDigest = '';

    let systemPrompt = agentMode && options.cwd
      ? [options.systemPrompt, buildAgentSystemPrompt(options.cwd, options.sandboxRoot)].filter(Boolean).join('\n\n')
      : options.systemPrompt;

    // 计划模式：明确告知工具受限与流程要求
    if (planMode) {
      systemPrompt = [
        systemPrompt,
        [
          '# 计划模式（Plan Mode）已开启',
          '- 现在处于调研阶段：只能使用只读工具（read_file / list_dir / search_files / search_codebase / web_search / web_fetch / git_status / git_diff / git_log / run_diagnostics）。',
          '- 写文件、执行命令、apply_patch 等副作用工具已被禁用，调用会被拒绝——不要反复尝试。',
          '- 调研完成后必须调用 plan 工具提交计划（goal + 3-8 步），等待用户批准。',
          '- 用户批准后限制自动解除，你再按计划执行（todo_write 跟踪进度）。',
        ].join('\n'),
      ].filter(Boolean).join('\n\n');
    }

    // 项目指令文件 + RAG 语义检索
    if (agentMode && options.cwd) {
      systemPrompt = await withProjectInstructions(systemPrompt, options.cwd);
      systemPrompt = await withRagContext(systemPrompt, options.cwd, messages);
      // 技能目录只注入 name + description（渐进式披露），正文等模型调 use_skill 再取
      const catalog = formatSkillCatalog(options.cwd);
      if (catalog) systemPrompt = [systemPrompt, catalog].filter(Boolean).join('\n\n');
      // MCP 摘要：懒加载时要让模型知道「有这些东西，得先列清单」
      const mcpHint = buildMcpHint(mcpSummary);
      if (mcpHint) systemPrompt = [systemPrompt, mcpHint].filter(Boolean).join('\n\n');
      // 后台预热 TypeScript 语言服务，等模型第一次改文件时诊断已经就绪
      warmUp(options.cwd);
    }

    while (iteration < MAX_ITERATIONS) {
      iteration++;
      if (toolsDirty) {
        tools = toolService.toDefinitions(modelInfo);
        toolsDirty = false;
      }
      logger.info(`Agent iteration ${iteration}: 发送 ${messages.length} 条消息, ${tools.length} 个工具`);

      // 上下文压缩：超过「上下文窗口 × 80%」就把早期消息压成摘要（自动压缩）。
      // 摘要并入 systemPrompt 而不是插进消息数组 —— 部分适配器不允许中途出现 system 角色。
      const contextWindow = readContextWindow();
      const packed = compactForModel(messages as any, Math.floor(contextWindow * 0.8));
      if (packed.compacted) {
        if (packed.digest) {
          const merged = `${packed.digest}\n\n${compactDigest}`.trim();
          compactDigest = merged.length > DIGEST_MAX_CHARS
            ? `${merged.slice(0, DIGEST_MAX_CHARS)}\n…(更早的摘要已截断)`
            : merged;
        }
        messages = packed.messages as UnifiedMessage[];
        logger.info(`上下文压缩：丢弃 ${packed.droppedCount} 条旧消息，摘要约 ${estimateTokens(compactDigest)} tokens`);
      }
      const effectiveSystem = compactDigest
        ? [systemPrompt, compactDigest].filter(Boolean).join('\n\n')
        : systemPrompt;

      // 上下文用量回报（每轮迭代一次，口径与压缩预算一致：字符数 / 3）
      if (options.onContextUsage) {
        const skillTokens = Math.min(estimateTokens(String(systemPrompt || '')), estimateTokens(String(effectiveSystem || '')));
        const systemTokens = estimateTokens(String(effectiveSystem || '')) - skillTokens;
        const isMcp = (t: any) => String(t?.name || '').startsWith('mcp_');
        const tokensOf = (list: any[]) => Math.ceil(list.reduce((s, t) => s + JSON.stringify(t).length, 0) / 3);
        const breakdown = {
          system: systemTokens,
          tools: tokensOf(tools.filter((t: any) => !isMcp(t))),
          mcp: tokensOf(tools.filter((t: any) => isMcp(t))),
          skills: skillTokens,
          messages: (messages as any[]).reduce((s, m) => s + estimateTokens(String(m.content ?? '')), 0),
        };
        options.onContextUsage({
          usedTokens: breakdown.system + breakdown.tools + breakdown.mcp + breakdown.skills + breakdown.messages,
          contextWindow,
          breakdown,
          compacted: packed.compacted,
        });
      }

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
        systemPrompt: effectiveSystem,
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

      // ---- 工具执行 ----
      // 只读工具（read_file / search_files / web_fetch …）并发跑，写操作串行。
      // 模型一轮发 4 个 read_file 时，耗时从 4×T 降到 ≈T。
      const execTool = async (tc: { id: string; name: string; arguments: string }) => {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.arguments || '{}'); } catch { /* 参数不合法时保持空对象 */ }
        logger.info(`Agent iteration ${iteration}: 执行工具 ${tc.name}`);

        // Plan 模式闸门：计划未获批准时，写操作/命令/子代理一律拦截。
        // plan / todo_write 自身不受限，否则用户永远无法重新提交计划。
        const planGateTools = new Set(['write_file', 'edit_file', 'apply_patch', 'run_command', 'start_process', 'kill_process', 'task']);
        if ((options.depth || 0) === 0 && agentMode && planGateTools.has(tc.name)) {
          const plan = getAgentState().plan;
          if (plan && !plan.approved) {
            return {
              success: false,
              output: '计划尚未获得用户批准，写操作已被拦截。请先调用 plan 提交计划并等待用户批准。',
            };
          }
        }

        try {
          // PreToolUse：钩子非零退出 → 拦截工具
          const pre = await runPreHooks(tc.name, args, options.cwd || '');
          if (pre.blocked) return { success: false, output: pre.reason };
          const result = await toolService.invokeTool(tc.name, args, modelInfo);
          // PostToolUse：失败不影响主流程
          await runPostHooks(tc.name, args, result, options.cwd || '');
          return { success: result.success, output: result.output };
        } catch (error) {
          logger.error(`工具执行失败: ${tc.name}`, error as Error);
          return { success: false, output: `工具 "${tc.name}" 执行失败: ${(error as Error).message}` };
        }
      };

      const batches = planToolBatches(toolCalls, (tc) => tc.name, TOOL_CONCURRENCY);
      for (const batch of batches) {
        if (options.signal?.aborted) {
          yield { type: 'done', doneReason: 'error', usage: totalUsage };
          return;
        }

        // 先把整批都启动，再按原顺序取结果：
        // 既拿到并发收益，又保证 tool 消息与 assistant.toolCalls 的顺序一一对应。
        const pending = batch.items.map((tc) => execTool(tc));
        for (let k = 0; k < batch.items.length; k++) {
          const tc = batch.items[k];
          const outcome = await pending[k];
          const raw = outcome.output || '';
          const output = raw.length > MAX_TOOL_OUTPUT
            ? `${raw.slice(0, MAX_TOOL_OUTPUT)}\n... (输出已截断，总长 ${raw.length} 字符)`
            : raw;

          // 结构化结果推给前端渲染工具卡片
          yield { type: 'tool-result', toolResult: { id: tc.id, name: tc.name, success: outcome.success, output } };

          // 标准工具消息回传给模型
          messages = [...messages, {
            role: 'tool' as const,
            toolCallId: tc.id,
            content: outcome.success ? output : `[执行失败] ${output}`,
          }];
        }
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
      if (!['list_dir', 'read_file', 'search_files', 'search_codebase', 'web_fetch', 'web_search', 'list_skills', 'use_skill'].includes(def.name)) continue;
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
    for (let i = 0; i < 8 && !done; i++) {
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
