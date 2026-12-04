import { spawn, ChildProcess } from 'child_process';
import { logger } from '../utils/logger';

export interface MCPServerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  disabled?: boolean;
  timeout?: number;
}

export interface MCPTool {
  serverId: string;
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** MCP 资源：服务器通过 resources/list 暴露的只读内容（文件、记录、schema 等） */
export interface MCPResource {
  serverId: string;
  serverName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/** MCP 提示词模板：服务器预置的、可带参数的工作流 */
export interface MCPPrompt {
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
  arguments: Array<{ name: string; description?: string; required?: boolean }>;
}

/** 服务器在 initialize 响应里声明的能力 */
export interface MCPCapabilities {
  tools: boolean;
  resources: boolean;
  prompts: boolean;
  /** 服务器想反过来调用客户端模型（sampling/createMessage） */
  sampling: boolean;
  /** 服务器想查询客户端暴露的根目录（roots/list） */
  roots: boolean;
  /** 服务器支持 logging/setLevel + notifications/message */
  logging: boolean;
  /** 服务器支持 completion/complete（参数补全建议） */
  completions: boolean;
}

/** MCP 日志级别，按 RFC 5424 由低到高 */
export type McpLogLevel =
  | 'debug' | 'info' | 'notice' | 'warning' | 'error' | 'critical' | 'alert' | 'emergency';

export const MCP_LOG_LEVELS: McpLogLevel[] = [
  'debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency',
];

const LOG_LEVEL_WEIGHT: Record<McpLogLevel, number> = {
  debug: 0, info: 1, notice: 2, warning: 3, error: 4, critical: 5, alert: 6, emergency: 7,
};

/** notifications/message 的载荷 */
export interface McpLogEntry {
  serverId: string;
  serverName: string;
  level: McpLogLevel;
  /** 服务器自定义的 logger 名，例如 "fs" / "db" */
  source?: string;
  message: string;
  at: number;
}

/** 客户端暴露给服务器的根目录 */
export interface McpRoot {
  uri: string;
  name?: string;
}

/**
 * 服务器发来的 sampling/createMessage 请求。
 * 参数结构见 MCP 规范：messages / modelPreferences / systemPrompt / maxTokens。
 */
export type SamplingHandler = (params: Record<string, any>) => Promise<unknown>;

export type McpChangeKind = 'tools' | 'resources' | 'prompts';

interface ClientOptions {
  roots?: McpRoot[];
  sampling?: SamplingHandler | null;
  onChanged?: (kind: McpChangeKind, serverId: string) => void;
}

interface JSONRPCRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JSONRPCResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Windows 上以 .cmd/.bat 暴露的包管理 shim，必须经 cmd.exe 调用 */
const WIN_SHIM_COMMANDS = new Set(['npx', 'npm', 'yarn', 'pnpm', 'pnpx', 'corepack', 'bunx']);

/**
 * 解析真正的 spawn 目标。
 *
 * Windows 的 CreateProcess 不解析 .cmd/.bat（npx、npm 都是 shim 脚本），
 * 直接 spawn('npx') 会 ENOENT —— 必须 `cmd.exe /c npx ...`。
 * node / python / uvx / docker 这类真 exe 仍然直连，避免多余的 cmd 层。
 */
function resolveSpawnTarget(command: string, args: string[]): { file: string; args: string[] } {
  if (process.platform !== 'win32') return { file: command, args };

  const base = (command.split(/[/\\]/).pop() || command).toLowerCase();
  const isBatch = /\.(cmd|bat)$/i.test(base);
  const bareName = base.replace(/\.(cmd|bat|exe)$/i, '');

  if (isBatch || WIN_SHIM_COMMANDS.has(bareName)) {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] };
  }
  return { file: command, args };
}

/**
 * MCP 客户端管理器
 * 管理与 MCP 服务器的 stdio 连接
 */
export class MCPClient {
  private config: MCPServerConfig;
  private process: ChildProcess | null = null;
  private requestId = 0;
  private pendingRequests = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private buffer = '';
  private tools: MCPTool[] = [];
  private resources: MCPResource[] = [];
  private prompts: MCPPrompt[] = [];
  private capabilities: MCPCapabilities = {
    tools: false, resources: false, prompts: false, sampling: false, roots: false,
    logging: false, completions: false,
  };
  private initialized = false;
  private roots: McpRoot[] = [];
  private samplingHandler: SamplingHandler | null = null;
  private onChanged: ((kind: McpChangeKind, serverId: string) => void) | null = null;
  /** 服务器推来的日志（环形缓冲，最近 200 条），供工具查询 */
  private logs: McpLogEntry[] = [];
  /** 本地过滤级别：低于它的通知直接丢弃，避免 debug 洪水淹掉主日志 */
  private logLevel: McpLogLevel = 'info';

  constructor(config: MCPServerConfig, opts: ClientOptions = {}) {
    this.config = config;
    this.roots = opts.roots || [];
    this.samplingHandler = opts.sampling || null;
    this.onChanged = opts.onChanged || null;
  }

  setRoots(roots: McpRoot[]): void {
    this.roots = roots || [];
    // 协议支持 roots/list_changed：告诉服务器根目录变了，让它重新拉
    if (this.initialized) this.sendNotification('notifications/roots/list_changed', {});
  }

  setSamplingHandler(handler: SamplingHandler | null): void {
    this.samplingHandler = handler;
  }

  /** 启动 MCP 服务器进程 */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const target = resolveSpawnTarget(this.config.command, this.config.args || []);
        this.process = spawn(target.file, target.args, {
          env: { ...process.env, ...this.config.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          // Windows 下 cmd.exe/npx 等子进程默认会弹控制台窗口，启动 MCP 服务器时必须隐藏
          windowsHide: true,
        });

        this.process.stdout?.on('data', (data: Buffer) => {
          this.handleData(data.toString());
        });

        this.process.stderr?.on('data', (data: Buffer) => {
          logger.warn(`[MCP ${this.config.name}] stderr: ${data.toString()}`);
        });

        this.process.on('error', (err) => {
          logger.error(`[MCP ${this.config.name}] 进程错误`, err);
          reject(err);
        });

        this.process.on('exit', (code) => {
          logger.info(`[MCP ${this.config.name}] 进程退出, code=${code}`);
          this.initialized = false;
        });

        // 发送 initialize 请求
        setTimeout(async () => {
          try {
            await this.initialize();
            this.initialized = true;
            resolve();
          } catch (e) {
            reject(e);
          }
        }, 500);
      } catch (error) {
        reject(error);
      }
    });
  }

  /** 停止 MCP 服务器 */
  async stop(): Promise<void> {
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    this.initialized = false;
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.capabilities = {
      tools: false, resources: false, prompts: false, sampling: false, roots: false,
      logging: false, completions: false,
    };
    this.logs = [];
    this.pendingRequests.clear();
  }

  /** 发送 JSON-RPC 请求 */
  private async sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.process || !this.process.stdin) {
      throw new Error('MCP 服务器未启动');
    }

    const id = ++this.requestId;
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeout = this.config.timeout || 30000;
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, timeout);

      this.pendingRequests.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.process!.stdin!.write(JSON.stringify(request) + '\n');
    });
  }

  /** 发送 JSON-RPC 通知（无 id、无响应） */
  private sendNotification(method: string, params?: Record<string, unknown>): void {
    if (!this.process || !this.process.stdin) return;
    try {
      this.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch (error: any) {
      logger.warn(`[MCP ${this.config.name}] 通知发送失败 ${method}: ${error?.message}`);
    }
  }

  /** 回一条 JSON-RPC 响应（用于服务器发起的请求） */
  private sendResponse(id: number | string, result?: unknown, error?: { code: number; message: string }): void {
    if (!this.process || !this.process.stdin) return;
    const payload: any = { jsonrpc: '2.0', id };
    if (error) payload.error = error;
    else payload.result = result ?? {};
    try {
      this.process.stdin.write(JSON.stringify(payload) + '\n');
    } catch (e: any) {
      logger.warn(`[MCP ${this.config.name}] 响应发送失败: ${e?.message}`);
    }
  }

  /** 服务器发来的请求（有 id 也有 method） */
  private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
    try {
      if (method === 'ping') {
        this.sendResponse(id, {});
        return;
      }

      if (method === 'roots/list') {
        // 服务器要根据根目录决定能访问什么，这里给真实工作区，不要瞎编
        this.sendResponse(id, { roots: this.roots });
        return;
      }

      if (method === 'sampling/createMessage') {
        if (!this.samplingHandler) {
          this.sendResponse(id, undefined, {
            code: -32601,
            message: '客户端未启用 sampling（需要用户在设置里切到「完全授权」，或该模型不支持）',
          });
          return;
        }
        const result = await this.samplingHandler(params || {});
        this.sendResponse(id, result);
        return;
      }

      this.sendResponse(id, undefined, { code: -32601, message: `不支持的方法: ${method}` });
    } catch (error: any) {
      // 带 code 的错误（如 sampling 配额超限 -32000）原样透传，
      // 服务器据此能区分「客户端不支持」和「客户端拒绝了一次」。
      const code = typeof error?.code === 'number' ? error.code : -32603;
      this.sendResponse(id, undefined, { code, message: error?.message || String(error) });
    }
  }

  /** 服务器推送的通知 */
  private handleNotification(method: string, params?: any): void {
    switch (method) {
      case 'notifications/tools/list_changed':
        // 服务端热更新了工具列表：不重新拉，模型就只能用到启动时的旧清单
        void this.listTools()
          .then(() => this.onChanged?.('tools', this.config.id))
          .catch((e) => logger.warn(`[MCP ${this.config.name}] 刷新工具失败: ${e?.message}`));
        break;
      case 'notifications/resources/list_changed':
        void this.listResources()
          .then(() => this.onChanged?.('resources', this.config.id))
          .catch(() => { /* 忽略 */ });
        break;
      case 'notifications/prompts/list_changed':
        void this.listPrompts()
          .then(() => this.onChanged?.('prompts', this.config.id))
          .catch(() => { /* 忽略 */ });
        break;
      case 'notifications/message':
        this.ingestLog(params);
        break;
      default:
        logger.info(`[MCP ${this.config.name}] 通知 ${method}`);
    }
  }

  /**
   * 解析 notifications/message。
   * 之前这里只打了句「日志通知」，等于把服务器上报的错误全丢了——
   * 服务器说「数据库连不上」时，用户和模型都完全看不到。
   */
  private ingestLog(params: any): void {
    const rawLevel = String(params?.level || 'info').toLowerCase();
    const level: McpLogLevel = (MCP_LOG_LEVELS as string[]).includes(rawLevel)
      ? rawLevel as McpLogLevel
      : 'info';

    const raw = params?.data;
    let message: string;
    if (typeof raw === 'string') message = raw;
    else {
      try { message = JSON.stringify(raw); } catch { message = String(raw); }
    }

    const entry: McpLogEntry = {
      serverId: this.config.id,
      serverName: this.config.name,
      level,
      source: typeof params?.logger === 'string' ? params.logger : undefined,
      message: message.slice(0, 2_000),
      at: Date.now(),
    };

    // 环形缓冲：只留最近 200 条，长期运行不会无限增长
    this.logs.push(entry);
    if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200);

    // 本地按同样级别二次过滤；error 以上无论本地级别都放出来
    if (LOG_LEVEL_WEIGHT[level] < LOG_LEVEL_WEIGHT[this.logLevel] && LOG_LEVEL_WEIGHT[level] < 4) return;

    const tag = `[MCP ${this.config.name}]${entry.source ? `[${entry.source}]` : ''} ${message}`;
    if (LOG_LEVEL_WEIGHT[level] >= 5) logger.error(tag);
    else if (LOG_LEVEL_WEIGHT[level] >= 3) logger.warn(tag);
    else logger.info(tag);
  }

  /** 处理 stdout 数据 */
  private handleData(data: string): void {
    this.buffer += data;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);

        // 有 method 的是「服务器 → 客户端」的请求或通知，绝不能当成本地请求的响应
        if (typeof message.method === 'string') {
          if (message.id === undefined || message.id === null) {
            this.handleNotification(message.method, message.params);
          } else {
            void this.handleServerRequest(message.id, message.method, message.params);
          }
          continue;
        }

        const pending = this.pendingRequests.get(message.id);
        if (!pending) continue;
        this.pendingRequests.delete(message.id);
        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          pending.resolve(message.result);
        }
      } catch {
        // 跳过非 JSON 输出
      }
    }
  }

  /** 初始化 MCP 连接 */
  private async initialize(): Promise<void> {
    const result = await this.sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      // 声明客户端能力：服务器据此决定是否发 roots/list、sampling/createMessage
      capabilities: {
        roots: { listChanged: true },
        sampling: {},
      },
      clientInfo: {
        name: 'ai-chat-desktop',
        version: '1.0.0',
      },
    }) as { capabilities?: Record<string, unknown> } | undefined;

    const caps = result?.capabilities || {};
    this.capabilities = {
      tools: !!caps.tools,
      resources: !!caps.resources,
      prompts: !!caps.prompts,
      sampling: !!caps.sampling,
      roots: !!caps.roots,
      logging: !!(caps as any).logging,
      completions: !!(caps as any).completions,
    };

    // 协议要求：initialize 之后必须回一条 initialized 通知，否则不少服务器不会响应后续 list 请求
    this.sendNotification('notifications/initialized', {});

    // 声明了 logging 的服务器才会推 notifications/message。
    // 必须先 setLevel：不设的话服务器按自己的默认级别推，可能是 debug 洪水。
    if (this.capabilities.logging) void this.setLogLevel(this.logLevel);

    logger.info(
      `[MCP ${this.config.name}] 初始化成功，能力: ${Object.entries(this.capabilities)
        .filter(([, v]) => v).map(([k]) => k).join(',') || '无'}`,
    );
  }

  /**
   * 设置服务端日志级别。
   * 注意这是「双向」的：服务器按这个级别决定推什么，本地也按同一个级别二次过滤
   * （服务器不一定守规矩，客户端不能无条件信任它的过滤）。
   */
  async setLogLevel(level: McpLogLevel): Promise<{ ok: boolean; reason?: string }> {
    // 注意 debug 的权重是 0，是 falsy，不能用 `if (!weight)` 判断合法性
    if (LOG_LEVEL_WEIGHT[level] === undefined) level = 'info';
    this.logLevel = level;
    if (!this.capabilities.logging) {
      return { ok: false, reason: '服务器未声明 logging 能力' };
    }
    try {
      await this.sendRequest('logging/setLevel', { level });
      return { ok: true };
    } catch (error: any) {
      return { ok: false, reason: error?.message || String(error) };
    }
  }

  getLogLevel(): McpLogLevel {
    return this.logLevel;
  }

  /** 取最近的服务器日志（可只取某个级别以上） */
  getLogs(opts: { level?: McpLogLevel; limit?: number } = {}): McpLogEntry[] {
    const minWeight = LOG_LEVEL_WEIGHT[opts.level || 'debug'] ?? 0;
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    return this.logs
      .filter((entry) => LOG_LEVEL_WEIGHT[entry.level] >= minWeight)
      .slice(-limit);
  }

  /**
   * completion/complete：向服务器要参数的候选值。
   * 用途是「别猜枚举值」——例如 MCP 工具的 model 参数、资源 uri、prompt 参数，
   * 服务器知道合法取值，模型不知道。
   */
  async completeArgument(params: {
    ref: Record<string, unknown>;
    argument: { name: string; value?: string };
    context?: Record<string, unknown>;
  }): Promise<{ values: string[]; total?: number; hasMore?: boolean; reason?: string }> {
    if (!this.capabilities.completions) {
      return { values: [], reason: '服务器未声明 completions 能力' };
    }
    const result = await this.sendRequest('completion/complete', {
      ref: params.ref,
      argument: params.argument,
      ...(params.context ? { context: params.context } : {}),
    }) as any;
    const completion = result?.completion || {};
    const values = Array.isArray(completion.values)
      ? completion.values.map((v: unknown) => String(v)).slice(0, 100)
      : [];
    return {
      values,
      total: typeof completion.total === 'number' ? completion.total : undefined,
      hasMore: !!completion.hasMore,
    };
  }

  /** 获取工具列表 */
  async listTools(): Promise<MCPTool[]> {
    const result = await this.sendRequest('tools/list') as { tools?: Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }> };

    this.tools = (result?.tools || []).map((tool) => ({
      serverId: this.config.id,
      serverName: this.config.name,
      name: tool.name,
      description: tool.description || '',
      inputSchema: tool.inputSchema || { type: 'object', properties: {} },
    }));

    return this.tools;
  }

  /** 获取资源列表（服务器不支持时返回空数组，不抛错） */
  async listResources(): Promise<MCPResource[]> {
    if (!this.capabilities.resources) return [];
    try {
      const result = await this.sendRequest('resources/list') as { resources?: Array<{
        uri: string;
        name?: string;
        description?: string;
        mimeType?: string;
      }> };
      this.resources = (result?.resources || []).map((r) => ({
        serverId: this.config.id,
        serverName: this.config.name,
        uri: r.uri,
        name: r.name || r.uri,
        description: r.description,
        mimeType: r.mimeType,
      }));
    } catch (error: any) {
      logger.warn(`[MCP ${this.config.name}] resources/list 失败: ${error?.message}`);
      this.resources = [];
    }
    return this.resources;
  }

  /** 读取资源内容 */
  async readResource(uri: string): Promise<unknown> {
    return this.sendRequest('resources/read', { uri });
  }

  /** 获取提示词列表 */
  async listPrompts(): Promise<MCPPrompt[]> {
    if (!this.capabilities.prompts) return [];
    try {
      const result = await this.sendRequest('prompts/list') as { prompts?: Array<{
        name: string;
        description?: string;
        arguments?: Array<{ name: string; description?: string; required?: boolean }>;
      }> };
      this.prompts = (result?.prompts || []).map((p) => ({
        serverId: this.config.id,
        serverName: this.config.name,
        name: p.name,
        description: p.description,
        arguments: p.arguments || [],
      }));
    } catch (error: any) {
      logger.warn(`[MCP ${this.config.name}] prompts/list 失败: ${error?.message}`);
      this.prompts = [];
    }
    return this.prompts;
  }

  /** 渲染提示词 */
  async getPrompt(name: string, args?: Record<string, string>): Promise<unknown> {
    return this.sendRequest('prompts/get', { name, arguments: args || {} });
  }

  /** 调用工具 */
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.sendRequest('tools/call', {
      name,
      arguments: args,
    });
    return result;
  }

  /** 获取所有工具 */
  getTools(): MCPTool[] {
    return this.tools;
  }

  getResources(): MCPResource[] {
    return this.resources;
  }

  getPrompts(): MCPPrompt[] {
    return this.prompts;
  }

  getCapabilities(): MCPCapabilities {
    return this.capabilities;
  }

  /** 是否已初始化 */
  isInitialized(): boolean {
    return this.initialized;
  }

  getId(): string {
    return this.config.id;
  }
}

/**
 * MCP 管理器
 * 管理多个 MCP 客户端实例
 */
export class MCPManager {
  private clients: Map<string, MCPClient> = new Map();
  /** 客户端暴露给服务器的根目录（通常是当前工作区） */
  private roots: McpRoot[] = [];
  private samplingHandler: SamplingHandler | null = null;
  private changeListeners = new Set<(kind: McpChangeKind, serverId: string) => void>();

  setRoots(roots: McpRoot[]): void {
    this.roots = roots || [];
    for (const client of this.clients.values()) client.setRoots(this.roots);
  }

  getRoots(): McpRoot[] {
    return this.roots;
  }

  /** 服务器发来 sampling/createMessage 时用哪个模型回答 */
  setSamplingHandler(handler: SamplingHandler | null): void {
    this.samplingHandler = handler;
    for (const client of this.clients.values()) client.setSamplingHandler(handler);
  }

  /** 订阅「服务器热更新了工具/资源/提示词」。返回取消订阅函数。 */
  onChanged(listener: (kind: McpChangeKind, serverId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private emitChanged(kind: McpChangeKind, serverId: string): void {
    for (const listener of this.changeListeners) {
      try { listener(kind, serverId); } catch { /* 单个监听器出错不影响其他 */ }
    }
  }

  /** 添加并启动 MCP 服务器 */
  async addServer(config: MCPServerConfig): Promise<void> {
    if (this.clients.has(config.id)) {
      await this.removeServer(config.id);
    }
    const client = new MCPClient(config, {
      roots: this.roots,
      sampling: this.samplingHandler,
      onChanged: (kind, serverId) => this.emitChanged(kind, serverId),
    });
    this.clients.set(config.id, client);

    if (!config.disabled) {
      await client.start();
      await client.listTools();
      // 资源和提示词只在服务器声明了能力时才拉取，避免对不支持的老服务器打无效请求
      const caps = client.getCapabilities();
      if (caps.resources) await client.listResources();
      if (caps.prompts) await client.listPrompts();
    }
  }

  /** 移除 MCP 服务器 */
  async removeServer(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (client) {
      await client.stop();
      this.clients.delete(id);
    }
  }

  /** 获取所有工具 */
  getAllTools(): MCPTool[] {
    const tools: MCPTool[] = [];
    for (const client of this.clients.values()) {
      tools.push(...client.getTools());
    }
    return tools;
  }

  /** 获取所有资源 */
  getAllResources(): MCPResource[] {
    const out: MCPResource[] = [];
    for (const client of this.clients.values()) {
      out.push(...client.getResources());
    }
    return out;
  }

  /** 获取所有提示词 */
  getAllPrompts(): MCPPrompt[] {
    const out: MCPPrompt[] = [];
    for (const client of this.clients.values()) {
      out.push(...client.getPrompts());
    }
    return out;
  }

  /** 是否有任意服务器提供资源 / 提示词 */
  hasResourceSupport(): boolean {
    return [...this.clients.values()].some((c) => c.getCapabilities().resources);
  }

  hasPromptSupport(): boolean {
    return [...this.clients.values()].some((c) => c.getCapabilities().prompts);
  }

  hasCompletionSupport(): boolean {
    return [...this.clients.values()].some((c) => c.getCapabilities().completions);
  }

  hasLoggingSupport(): boolean {
    return [...this.clients.values()].some((c) => c.getCapabilities().logging);
  }

  /** 统一设置所有服务器的日志级别；返回每个服务器的结果 */
  async setLogLevel(level: McpLogLevel): Promise<Array<{ serverId: string; ok: boolean; reason?: string }>> {
    const out: Array<{ serverId: string; ok: boolean; reason?: string }> = [];
    for (const [id, client] of this.clients) {
      const r = await client.setLogLevel(level);
      out.push({ serverId: id, ...r });
    }
    return out;
  }

  /** 汇总所有服务器的最近日志，按时间排序 */
  getLogs(opts: { level?: string; limit?: number; serverId?: string } = {}): McpLogEntry[] {
    const all: McpLogEntry[] = [];
    for (const [id, client] of this.clients) {
      if (opts.serverId && id !== opts.serverId) continue;
      all.push(...client.getLogs({ level: opts.level as McpLogLevel | undefined, limit: 200 }));
    }
    all.sort((a, b) => a.at - b.at);
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    return all.slice(-limit);
  }

  /**
   * 参数补全。ref 可以是：
   *   { type: 'ref/prompt', name }                      提示词参数
   *   { type: 'ref/resource', uri }                     资源模板参数
   * serverId 省略时取第一个声明了 completions 的服务器。
   */
  async completeArgument(params: {
    ref: Record<string, unknown>;
    argument: { name: string; value?: string };
    context?: Record<string, unknown>;
    serverId?: string;
  }): Promise<{ values: string[]; total?: number; hasMore?: boolean; reason?: string; serverId?: string }> {
    const candidates = params.serverId
      ? [this.clients.get(params.serverId)].filter(Boolean) as MCPClient[]
      : [...this.clients.values()].filter((c) => c.getCapabilities().completions);
    if (candidates.length === 0) {
      return { values: [], reason: '没有声明 completions 能力的 MCP 服务器' };
    }
    const client = candidates[0]!;
    const result = await client.completeArgument({
      ref: params.ref,
      argument: params.argument,
      context: params.context,
    });
    return { ...result, serverId: client.getId() };
  }

  /** 调用指定服务器的工具 */
  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const client = this.clients.get(serverId);
    if (!client) throw new Error(`MCP 服务器 ${serverId} 未找到`);
    return client.callTool(toolName, args);
  }

  /** 按工具名反查服务器（懒加载模式下模型只知道工具名） */
  findServerByToolName(toolName: string): MCPTool | null {
    const name = String(toolName || '').trim();
    if (!name) return null;
    for (const client of this.clients.values()) {
      const hit = client.getTools().find((t) => t.name === name);
      if (hit) return hit;
    }
    return null;
  }

  /** 读取某个服务器的资源 */
  async readResource(serverId: string, uri: string): Promise<unknown> {
    const client = this.clients.get(serverId);
    if (!client) throw new Error(`MCP 服务器 ${serverId} 未找到`);
    return client.readResource(uri);
  }

  /** 渲染某个服务器的提示词 */
  async getPrompt(serverId: string, name: string, args?: Record<string, string>): Promise<unknown> {
    const client = this.clients.get(serverId);
    if (!client) throw new Error(`MCP 服务器 ${serverId} 未找到`);
    return client.getPrompt(name, args);
  }

  /** 按资源 uri 反查服务器 */
  findServerByResourceUri(uri: string): MCPResource | null {
    for (const client of this.clients.values()) {
      const hit = client.getResources().find((r) => r.uri === uri);
      if (hit) return hit;
    }
    return null;
  }

  /** 按提示词名反查服务器 */
  findServerByPromptName(name: string): MCPPrompt | null {
    for (const client of this.clients.values()) {
      const hit = client.getPrompts().find((p) => p.name === name);
      if (hit) return hit;
    }
    return null;
  }

  /** 获取客户端状态 */
  getServerStatus(id: string): 'running' | 'stopped' | 'error' {
    const client = this.clients.get(id);
    if (!client) return 'stopped';
    return client.isInitialized() ? 'running' : 'error';
  }

  /** 关闭所有连接 */
  async shutdownAll(): Promise<void> {
    for (const [id] of this.clients) {
      await this.removeServer(id);
    }
  }
}
