/**
 * MCP 工具的注册策略。
 *
 * 两个问题：
 * 1. 每接一个 MCP，工具 schema 就整体进上下文。接 10 个服务器、80 个工具时，
 *    光 schema 就 10k+ tokens，模型还没开始干活预算就没了。
 *    → 超过阈值改为「懒加载」：只注册 mcp_list_tools / mcp_call_tool 两个入口。
 * 2. MCP 不只有 tools。resources（只读数据）和 prompts（预置工作流）同样是能力，
 *    之前完全没接，等于把服务器的一半功能丢掉了。
 */
import type { MCPTool, MCPResource, MCPPrompt } from '../mcp/mcp-client';
import type { SkillGrant } from './skill-loader';
import { checkSkillScope } from './permissions';
/** 超过这个数量就走懒加载。可用环境变量调整。 */
export const MCP_LAZY_THRESHOLD = Number(process.env.XXY_MCP_LAZY_THRESHOLD || 12);

export function shouldLazyLoadMcpTools(toolCount: number): boolean {
  return toolCount > MCP_LAZY_THRESHOLD;
}

export interface McpRegistryLike {
  getAllTools(): MCPTool[];
  getAllResources(): MCPResource[];
  getAllPrompts(): MCPPrompt[];
  hasResourceSupport(): boolean;
  hasPromptSupport(): boolean;
  callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<unknown>;
  readResource(serverId: string, uri: string): Promise<unknown>;
  getPrompt(serverId: string, name: string, args?: Record<string, string>): Promise<unknown>;
  findServerByToolName(name: string): MCPTool | null;
  findServerByResourceUri(uri: string): MCPResource | null;
  findServerByPromptName(name: string): MCPPrompt | null;
  /** 可选：参数补全（服务器声明 completions 时才有） */
  hasCompletionSupport?(): boolean;
  completeArgument?(params: {
    ref: Record<string, unknown>;
    argument: { name: string; value?: string };
    context?: Record<string, unknown>;
    serverId?: string;
  }): Promise<{ values: string[]; total?: number; hasMore?: boolean; reason?: string; serverId?: string }>;
  /** 可选：服务器上报的日志 */
  hasLoggingSupport?(): boolean;
  getLogs?(opts: { level?: string; limit?: number; serverId?: string }): Array<{
    serverId: string; serverName: string; level: string; source?: string; message: string; at: number;
  }>;
}

type ToolResult = { success: boolean; output: string };

interface RegisterLike {
  registerTool(tool: {
    id: string;
    source: string;
    modelDescription: string;
    inputSchema: Record<string, unknown>;
    invoke: (params: Record<string, any>) => Promise<ToolResult>;
  }): void;
}

/** MCP 的返回值统一转成文本：字符串直接用，对象格式化成 JSON，带 isError 的标记失败 */
function mcpResultToText(result: unknown): ToolResult {
  const failed = !!result && typeof result === 'object'
    && ((result as any).isError === true || !!(result as any).error);
  let text: string;
  if (typeof result === 'string') text = result;
  else {
    try { text = JSON.stringify(result, null, 2); } catch { text = String(result); }
  }
  return { success: !failed, output: text };
}

/** resources/read 的结果是 { contents: [{ uri, mimeType, text|blob }] } */
export function formatResourceContent(result: any): string {
  const contents = Array.isArray(result?.contents) ? result.contents : null;
  if (!contents) return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  const blocks = contents.map((c: any, i: number) => {
    const head = `── [${i + 1}] ${c?.uri || ''}${c?.mimeType ? ` (${c.mimeType})` : ''}`;
    if (typeof c?.text === 'string') return `${head}\n${c.text}`;
    if (typeof c?.blob === 'string') return `${head}\n(二进制内容，base64，${c.blob.length} 字符，未展开)`;
    return `${head}\n${JSON.stringify(c)}`;
  });
  return blocks.join('\n\n');
}

/** prompts/get 的结果是 { description, messages: [{ role, content }] } */
export function formatPromptContent(result: any): string {
  if (typeof result === 'string') return result;
  const messages = Array.isArray(result?.messages) ? result.messages : null;
  if (!messages) return JSON.stringify(result, null, 2);
  const body = messages.map((m: any) => {
    const content = m?.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content.map((part: any) => (part?.type === 'text' ? part.text : `[${part?.type || 'unknown'}]`)).join('\n');
    } else if (content && typeof content.text === 'string') text = content.text;
    else text = JSON.stringify(content);
    return `【${m?.role || 'user'}】\n${text}`;
  }).join('\n\n');
  return result?.description ? `${result.description}\n\n${body}` : body;
}

function describeArgs(schema: Record<string, unknown> | undefined): string {
  const props = (schema as any)?.properties;
  if (!props || typeof props !== 'object') return '';
  const required: string[] = Array.isArray((schema as any)?.required) ? (schema as any).required : [];
  const names = Object.keys(props);
  if (names.length === 0) return '';
  return `（参数：${names.map((n) => (required.includes(n) ? `${n}*` : n)).join(', ')}）`;
}

export interface McpRegistrationSummary {
  lazy: boolean;
  toolCount: number;
  resourceCount: number;
  promptCount: number;
  /** 注册了 mcp_complete（服务器支持 completions） */
  completionCount: number;
  /** 注册了 mcp_server_logs（服务器支持 logging） */
  loggingEnabled: boolean;
}

/**
 * 把 MCP 能力注册进工具服务。
 * - 工具数 ≤ 阈值：逐个直接注册（模型一眼能看到全部）
 * - 工具数 > 阈值：只注册 mcp_list_tools / mcp_call_tool
 * - 服务器声明了 resources / prompts：额外注册对应的读取入口
 */
export function registerMcpTools(
  service: RegisterLike,
  registry: McpRegistryLike,
  opts: {
    requestConfirm?: (title: string, detail: string) => Promise<boolean>;
    /** 当前生效的技能授权：严格模式下未声明的 MCP 工具应被拒绝 */
    getActiveSkill?: () => SkillGrant | null;
    /** 计划模式闸门：返回 false 时拒绝所有 MCP 工具（批准 plan 后解锁） */
    planGate?: () => boolean;
  } = {},
): McpRegistrationSummary {
  const tools = registry.getAllTools();
  const resources = registry.getAllResources();
  const prompts = registry.getAllPrompts();
  const lazy = shouldLazyLoadMcpTools(tools.length);

  const confirmThenCall = async (title: string, detail: string): Promise<boolean> => {
    if (!opts.requestConfirm) return true;
    return opts.requestConfirm(title, detail);
  };

  const invokeTool = async (serverId: string, toolName: string, args: Record<string, unknown>): Promise<ToolResult> => {
    // 技能范围闸门：MCP 工具也能改外部系统，不能绕过技能声明的白名单。
    // 传 serverName 是为了让 mcp:<server>:* 这种写法能生效（实时查，不吃注册时的快照）。
    const liveServerName = registry.getAllTools().find((t) => t.serverId === serverId)?.serverName;
    const scope = checkSkillScope(
      opts.getActiveSkill?.() || null,
      toolName,
      undefined,
      liveServerName ? { serverName: liveServerName } : undefined,
    );
    if (!scope.allowed) return { success: false, output: scope.reason || '当前技能授权范围不允许该操作' };

    if (opts.planGate && !opts.planGate()) {
      return { success: false, output: '计划模式：MCP 工具暂不可用。先完成只读调研并调用 plan 提交计划，用户批准后再执行。' };
    }

    const allowed = await confirmThenCall(
      `调用 MCP 工具 ${toolName}`,
      `${JSON.stringify(args, null, 2)}\n\n注意：外部 MCP 工具的改动不在本轮撤销检查点范围内。`,
    );
    if (!allowed) return { success: false, output: '用户拒绝了该 MCP 工具调用' };
    try {
      return mcpResultToText(await registry.callTool(serverId, toolName, args));
    } catch (error: any) {
      return { success: false, output: `MCP 工具调用失败：${error?.message || String(error)}` };
    }
  };

  if (lazy) {
    service.registerTool({
      id: 'mcp_list_tools',
      source: 'mcp',
      modelDescription: `列出已连接的 MCP 工具（共 ${tools.length} 个，数量较多故未直接注入）。不传参数返回清单；传 tool 返回该工具的完整参数 schema。`,
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: '只看某个服务器的工具，可选' },
          tool: { type: 'string', description: '要查看完整 schema 的工具名，可选' },
        },
      },
      invoke: async (params) => {
        const wanted = String(params.tool || '').trim();
        if (wanted) {
          const hit = tools.find((t) => t.name === wanted);
          if (!hit) return { success: false, output: `找不到 MCP 工具 "${wanted}"，先调用 mcp_list_tools 查看清单。` };
          return {
            success: true,
            output: `# ${hit.name}  [${hit.serverName}]\n${hit.description}\n\n参数 schema：\n${JSON.stringify(hit.inputSchema, null, 2)}`,
          };
        }
        const server = String(params.server || '').trim();
        const filtered = server ? tools.filter((t) => t.serverName === server || t.serverId === server) : tools;
        if (filtered.length === 0) return { success: true, output: '(没有匹配的 MCP 工具)' };
        const lines = filtered.map((t) => `- ${t.name} [${t.serverName}]${describeArgs(t.inputSchema)}: ${t.description.slice(0, 120)}`);
        return {
          success: true,
          output: `${lines.join('\n')}\n\n调用方式：mcp_call_tool { tool: "<名字>", arguments: { ... } }。需要完整参数说明时先 mcp_list_tools { tool: "<名字>" }。`,
        };
      },
    });

    service.registerTool({
      id: 'mcp_call_tool',
      source: 'mcp',
      modelDescription: '调用任意已连接的 MCP 工具。tool 传工具名（先用 mcp_list_tools 查），arguments 传参数对象。',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'MCP 工具名' },
          arguments: { type: 'object', description: '工具参数对象' },
        },
        required: ['tool'],
      },
      invoke: async (params) => {
        const name = String(params.tool || '').trim();
        const hit = registry.findServerByToolName(name);
        if (!hit) return { success: false, output: `找不到 MCP 工具 "${name}"，先调用 mcp_list_tools 查看清单。` };
        const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
        return invokeTool(hit.serverId, hit.name, args as Record<string, unknown>);
      },
    });
  } else {
    for (const tool of tools) {
      service.registerTool({
        id: tool.name,
        source: 'mcp',
        modelDescription: `[MCP:${tool.serverName}] ${tool.description}`,
        inputSchema: tool.inputSchema,
        invoke: (params) => invokeTool(tool.serverId, tool.name, params),
      });
    }
  }

  // ---- resources ----
  if (registry.hasResourceSupport()) {
    service.registerTool({
      id: 'mcp_list_resources',
      source: 'mcp',
      modelDescription: '列出 MCP 服务器提供的资源（只读数据：文件、记录、schema 等）。需要外部系统的真实数据时先看这里。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: '只看某个服务器，可选' },
        },
      },
      invoke: async (params) => {
        const all = registry.getAllResources();
        const server = String(params.server || '').trim();
        const list = server ? all.filter((r) => r.serverName === server || r.serverId === server) : all;
        if (list.length === 0) return { success: true, output: '(没有可用资源)' };
        const lines = list.map((r) =>
          `- ${r.uri} [${r.serverName}]${r.mimeType ? ` (${r.mimeType})` : ''}: ${r.description || r.name}`,
        );
        return { success: true, output: `${lines.join('\n')}\n\n读取内容：mcp_read_resource { uri: "<uri>" }` };
      },
    });

    service.registerTool({
      id: 'mcp_read_resource',
      source: 'mcp',
      modelDescription: '读取一个 MCP 资源的内容（文本直接返回，二进制只给摘要）。',
      inputSchema: {
        type: 'object',
        properties: {
          uri: { type: 'string', description: '资源 uri，来自 mcp_list_resources' },
        },
        required: ['uri'],
      },
      invoke: async (params) => {
        const uri = String(params.uri || '').trim();
        if (!uri) return { success: false, output: '缺少 uri' };
        const hit = registry.findServerByResourceUri(uri);
        let serverId = hit?.serverId;
        if (!serverId) {
          // uri 直接猜不出来时，逐个服务器试；只试声明了 resources 的
          return { success: false, output: `找不到资源 "${uri}"，先调用 mcp_list_resources 查看可用 uri。` };
        }
        try {
          const result = await registry.readResource(serverId, uri);
          return { success: true, output: formatResourceContent(result) };
        } catch (error: any) {
          return { success: false, output: `读取资源失败：${error?.message || String(error)}` };
        }
      },
    });
  }

  // ---- prompts ----
  if (registry.hasPromptSupport()) {
    service.registerTool({
      id: 'mcp_list_prompts',
      source: 'mcp',
      modelDescription: '列出 MCP 服务器预置的提示词模板（通常是针对某个系统的最佳实践工作流）。',
      inputSchema: { type: 'object', properties: {} },
      invoke: async () => {
        const list = registry.getAllPrompts();
        if (list.length === 0) return { success: true, output: '(没有提示词模板)' };
        const lines = list.map((p) => {
          const args = p.arguments.length > 0
            ? `（参数：${p.arguments.map((a) => (a.required ? `${a.name}*` : a.name)).join(', ')}）`
            : '';
          return `- ${p.name} [${p.serverName}]${args}: ${p.description || ''}`;
        });
        return { success: true, output: `${lines.join('\n')}\n\n使用：mcp_get_prompt { name: "<名字>", arguments: { ... } }` };
      },
    });

    service.registerTool({
      id: 'mcp_get_prompt',
      source: 'mcp',
      modelDescription: '取回并渲染一个 MCP 提示词模板，按其内容执行。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '提示词名，来自 mcp_list_prompts' },
          arguments: { type: 'object', description: '模板参数对象' },
        },
        required: ['name'],
      },
      invoke: async (params) => {
        const name = String(params.name || '').trim();
        const hit = registry.findServerByPromptName(name);
        if (!hit) return { success: false, output: `找不到提示词 "${name}"，先调用 mcp_list_prompts 查看。` };
        const rawArgs = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
        const args: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawArgs)) args[k] = String(v);
        try {
          const result = await registry.getPrompt(hit.serverId, hit.name, args);
          return { success: true, output: formatPromptContent(result) };
        } catch (error: any) {
          return { success: false, output: `获取提示词失败：${error?.message || String(error)}` };
        }
      },
    });
  }

  // ---- completions（参数补全）----
  // 用途不是「好看」，是「别猜」：枚举值、模型名、资源 uri 这些服务器知道、模型不知道，
  // 猜错一次就是一轮无效的工具调用。
  let completionCount = 0;
  if (registry.hasCompletionSupport?.() && registry.completeArgument) {
    completionCount = 1;
    service.registerTool({
      id: 'mcp_complete',
      source: 'mcp',
      modelDescription: '向 MCP 服务器查询某个参数的合法候选值（参数补全）。调用 MCP 工具前如果不确定某个参数该填什么，先用它查，不要猜。',
      inputSchema: {
        type: 'object',
        properties: {
          ref_type: {
            type: 'string',
            enum: ['prompt', 'resource'],
            description: '补全对象类型：prompt（提示词参数）或 resource（资源模板参数），默认 prompt',
          },
          name: { type: 'string', description: 'ref_type=prompt 时的提示词名' },
          uri: { type: 'string', description: 'ref_type=resource 时的资源 uri 模板' },
          argument: { type: 'string', description: '要补全的参数名' },
          value: { type: 'string', description: '用户已输入的部分值，用于前缀过滤，可选' },
          server: { type: 'string', description: '指定服务器 id，可选；默认取第一个支持补全的' },
        },
        required: ['argument'],
      },
      invoke: async (params) => {
        const argument = String(params.argument || '').trim();
        if (!argument) return { success: false, output: '缺少 argument' };
        const type = params.ref_type === 'resource' ? 'resource' : 'prompt';
        const ref = type === 'resource'
          ? { type: 'ref/resource', uri: String(params.uri || '') }
          : { type: 'ref/prompt', name: String(params.name || '') };
        if (type === 'resource' && !ref.uri) return { success: false, output: 'ref_type=resource 时必须给 uri' };
        if (type === 'prompt' && !ref.name) return { success: false, output: 'ref_type=prompt 时必须给 name' };

        try {
          const result = await registry.completeArgument!({
            ref,
            argument: { name: argument, value: params.value ? String(params.value) : undefined },
            serverId: params.server ? String(params.server) : undefined,
          });
          if (result.values.length === 0) {
            return {
              success: true,
              output: result.reason
                ? `没有候选值：${result.reason}`
                : `参数 "${argument}" 没有候选值（服务器返回空列表）。`,
            };
          }
          const more = result.hasMore ? `\n（还有更多，共 ${result.total ?? '未知'} 个）` : '';
          return {
            success: true,
            output: `参数 "${argument}" 的候选值（${result.values.length} 个）：\n`
              + result.values.map((v) => `- ${v}`).join('\n') + more,
          };
        } catch (error: any) {
          return { success: false, output: `参数补全失败：${error?.message || String(error)}` };
        }
      },
    });
  }

  // ---- 服务器日志 ----
  // notifications/message 以前只打一句「日志通知」，服务器报的错全丢了。
  let loggingEnabled = false;
  if (registry.hasLoggingSupport?.() && registry.getLogs) {
    loggingEnabled = true;
    service.registerTool({
      id: 'mcp_server_logs',
      source: 'mcp',
      modelDescription: '查看 MCP 服务器上报的运行日志（服务器内部错误、连接失败等常在这里）。工具调用异常但看不出原因时先查它。',
      inputSchema: {
        type: 'object',
        properties: {
          level: {
            type: 'string',
            enum: ['debug', 'info', 'notice', 'warning', 'error', 'critical'],
            description: '只看该级别以上，默认 warning',
          },
          limit: { type: 'number', description: '返回条数，默认 20，上限 100' },
          server: { type: 'string', description: '只看某个服务器，可选' },
        },
      },
      invoke: async (params) => {
        const level = String(params.level || 'warning');
        const limit = Math.max(1, Math.min(100, Number(params.limit) || 20));
        const logs = registry.getLogs!({
          level,
          limit,
          serverId: params.server ? String(params.server) : undefined,
        });
        if (logs.length === 0) return { success: true, output: `(没有 ${level} 及以上的服务器日志)` };
        const lines = logs.map((e) => {
          const time = new Date(e.at).toISOString().slice(11, 19);
          return `${time} [${e.level}] ${e.serverName}${e.source ? `/${e.source}` : ''}: ${e.message}`;
        });
        return { success: true, output: lines.join('\n') };
      },
    });
  }

  return {
    lazy,
    toolCount: tools.length,
    resourceCount: resources.length,
    promptCount: prompts.length,
    completionCount,
    loggingEnabled,
  };
}

/** 系统提示词里的 MCP 摘要：让模型知道有哪些外部能力、该怎么用 */
export function buildMcpHint(summary: McpRegistrationSummary): string {
  if (summary.toolCount === 0 && summary.resourceCount === 0 && summary.promptCount === 0
    && summary.completionCount === 0 && !summary.loggingEnabled) return '';
  const lines = ['# MCP 外部能力'];
  lines.push(`- 工具 ${summary.toolCount} 个${summary.lazy ? '（数量较多，未直接列出：用 mcp_list_tools 查，mcp_call_tool 调）' : '（已直接注册为普通工具）'}`);
  if (summary.resourceCount > 0) {
    lines.push(`- 资源 ${summary.resourceCount} 个（只读数据，用 mcp_list_resources / mcp_read_resource）`);
  }
  if (summary.promptCount > 0) {
    lines.push(`- 提示词模板 ${summary.promptCount} 个（服务器预置的工作流，用 mcp_list_prompts / mcp_get_prompt）`);
  }
  if (summary.completionCount > 0) {
    lines.push('- 参数补全可用（mcp_complete）：不确定某个参数填什么时先查候选值，不要猜');
  }
  if (summary.loggingEnabled) {
    lines.push('- 服务器日志可用（mcp_server_logs）：工具报错但看不出原因时先查服务器日志');
  }
  lines.push('需要外部系统的真实数据时优先用它们，不要凭空猜测。');
  return lines.join('\n');
}
