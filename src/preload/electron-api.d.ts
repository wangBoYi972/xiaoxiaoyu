// preload 暴露的 window.electronAPI 类型契约
// 与 src/preload/index.ts 实现、src/api/transport.ts 的 ApiTransport 保持同步。

/** 文件树节点（与 renderer/stores/workspace-store 的 FileNode 结构一致） */
export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
  gitStatus?: 'modified' | 'added' | 'deleted' | 'untracked' | null;
}

/** 主进程统一返回信封 */
export interface IpcResult<T = unknown> {
  success: boolean;
  error?: string;
}

/** 定时任务 */
export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  scheduleType: 'daily' | 'interval';
  time: string;
  intervalMinutes: number;
  providerId: string;
  modelId: string;
  lastRunAt: number;
  createdAt: number;
}

export interface ElectronAPI {
  /** 拖拽文件取绝对路径（Electron ≥32 移除了 File.path，必须走 webUtils） */
  filePathForFile: (file: File) => string;

  sendChatMessage: (data: {
    providerId: string;
    modelId: string;
    messages: Array<{ role: string; content: string | any[] }>;
    systemPrompt?: string;
    temperature?: number;
    maxTokens?: number;
    conversationId?: string;
    skipUserPersist?: boolean;
    /** Agent 模式：注入内置工具（读写文件 / 执行命令 / 搜索） */
    agentMode?: boolean;
    /** 计划模式：先只读调研并提交 plan，用户批准后才解锁写操作 */
    planMode?: boolean;
    /** Agent 工作区根目录（沙箱边界） */
    workspacePath?: string;
  }) => Promise<void>;

  stopGeneration: () => void;

  onStreamChunk: (callback: (chunk: StreamChunk) => void) => () => void;

  // ========== RAG（语义检索 / 向量索引）==========
  rag: {
    getConfig: () => Promise<RagConfig>;
    setConfig: (patch: Partial<RagConfig>) => Promise<RagConfig>;
    probe: () => Promise<{ ok?: boolean; backend?: string; label?: string; dim?: number; error?: string }>;
    status: (workspace: string) => Promise<{ chunks: number; files: number; model: string; error?: string }>;
    index: (workspace: string) => Promise<{ ok: boolean; files?: number; chunks?: number; backend?: string; message?: string }>;
    cancel: () => Promise<boolean>;
    clear: (workspace: string) => Promise<boolean>;
    search: (data: { workspace: string; query: string; topK?: number }) => Promise<RagHit[]>;
    ollamaModels: (url?: string) => Promise<{ ok: boolean; models: string[]; error?: string }>;
    pullModel: (model?: string) => Promise<{ ok: boolean; model?: string; message?: string }>;
    onProgress: (callback: (p: {
      phase: 'scan' | 'embed' | 'pull' | 'done' | 'error' | 'cancelled';
      done: number; total: number; current?: string; message?: string;
    }) => void) => () => void;
  };

  // ========== Agent ==========
  onAgentConfirmRequest: (callback: (req: { id: string; title: string; detail: string }) => void) => () => void;
  respondAgentConfirm: (id: string, allowed: boolean, always?: boolean) => void;
  listPermissionGrants: () => Promise<import('../../shared/agent-types').PermissionGrant[]>;
  revokePermissionGrant: (key: string) => Promise<boolean>;
  listAgentHooks: () => Promise<import('../../shared/agent-types').HookConfig[]>;
  saveAgentHooks: (hooks: import('../../shared/agent-types').HookConfig[]) => Promise<boolean>;

  /** 监听 Plan / Todo / 子代理状态广播 */
  onAgentState: (callback: (state: import('../../shared/agent-types').AgentPlan | any) => void) => () => void;
  getAgentState: () => Promise<import('../main/agent/agent-state').AgentStateSnapshot>;
  /** 批准或拒绝当前计划 */
  respondAgentPlan: (approved: boolean) => void;

  // ========== MCP 服务器 ==========
  mcp: {
    listServers: () => Promise<MCPServerInfo[]>;
    addServer: (server: { name: string; command: string; args?: string[]; env?: Record<string, string> }) =>
      Promise<{ ok: boolean; error?: string; toolCount?: number }>;
    removeServer: (id: string) => Promise<{ ok: boolean; error?: string }>;
    toggleServer: (id: string, enabled: boolean) => Promise<{ ok: boolean; error?: string; toolCount?: number }>;
    listTools: () => Promise<MCPToolInfo[]>;
    callTool: (serverId: string, toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  };

  // ========== Workspace ==========
  workspace: {
    open: () => Promise<IpcResult & { workspace?: { path: string; name: string; fileTree: FileNode[] } }>;
    close: (workspacePath?: string) => Promise<IpcResult>;
    getFileTree: (workspacePath: string) => Promise<IpcResult & { fileTree?: FileNode[] }>;
    refresh: (workspacePath: string) => Promise<IpcResult & { fileTree?: FileNode[] }>;
    expandDir: (dirPath: string) => Promise<IpcResult & { children?: FileNode[] }>;
    onFileChange: (callback: (event: { type: string; path: string }) => void) => () => void;
  };

  // ========== 真实交互终端 ==========
  terminal: {
    create: (data: { cwd: string; cols?: number; rows?: number }) => Promise<IpcResult & { id?: string; shell?: string }>;
    write: (id: string, data: string) => void;
    resize: (id: string, cols: number, rows: number) => void;
    close: (id: string) => void;
    onData: (callback: (payload: { id: string; data: string }) => void) => () => void;
    onExit: (callback: (payload: { id: string; exitCode: number }) => void) => () => void;
  };

  // ========== File ==========
  file: {
    read: (filePath: string) => Promise<IpcResult & { data?: string; mimeType?: string; name?: string }>;
    readText: (filePath: string) => Promise<IpcResult & { content?: string; path?: string }>;
    write: (filePath: string, content: string) => Promise<IpcResult & { path?: string }>;
    listDir: (dirPath: string) => Promise<IpcResult & { files?: Array<{ name: string; path: string; type: string; isDirectory: boolean; isFile: boolean }> }>;
    search: (workspacePath: string, query: string, filePattern?: string) => Promise<IpcResult & { results?: Array<{ path: string; name: string; line?: number; content?: string }> }>;
    getGitStatus: (filePath: string) => Promise<IpcResult & { status?: string | null }>;
    getDiff: (filePath: string) => Promise<IpcResult & { diff?: string }>;
    delete: (filePath: string) => Promise<IpcResult>;
    rename: (oldPath: string, newPath: string) => Promise<IpcResult>;
    mkdir: (dirPath: string) => Promise<IpcResult & { path?: string }>;
  };

  listConversations: (userId?: number | string) => Promise<Conversation[]>;
  getConversation: (id: string, userId?: number | string) => Promise<Conversation | null>;
  createConversation: (data: { title?: string; modelId: string; providerId: string; userId?: number | string }) => Promise<Conversation>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  pinConversation: (id: string, pinned: boolean) => Promise<void>;
  autoConversationTitle: (data: { conversationId: string; providerId: string; modelId: string; userText: string; assistantText?: string }) =>
    Promise<string | null>;

  listMessages: (conversationId: string) => Promise<Message[]>;
  deleteMessage: (id: string) => Promise<{ success: boolean }>;

  createMessage: (data: { id?: string; conversationId?: string; role?: string; content?: string; createdAt?: number }) =>
    Promise<{ success: boolean; id?: string }>;

  compactHistory: (messages: Array<{ role: string; content: string | any[] }>, budget?: number) => Promise<{
    compacted: boolean;
    digest?: string;
    kept?: Array<{ role: string; content: string | any[] }>;
    droppedCount?: number;
    beforeTokens?: number;
    savedTokens?: number;
    error?: string;
  }>;
  searchMessages: (query: string, userId?: number | string, limit?: number) => Promise<Array<{
    id: string; conversationId: string; conversationTitle: string; role: string; snippet: string; createdAt: number;
  }>>;

  getSetting: (key: string) => Promise<string | null>;
  setSetting: (key: string, value: string) => Promise<void>;
  getAllSettings: () => Promise<Record<string, string>>;

  listProviders: () => Promise<ProviderConfig[]>;
  saveProvider: (config: ProviderConfig) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  testProvider: (id: string) => Promise<boolean>;
  listProviderModels: (draft: { id: string; name?: string; apiKey?: string; baseUrl?: string; extraHeaders?: Record<string, string> }) => Promise<{
    success: boolean;
    error?: string;
    models?: Array<{ id: string; displayName: string; provider: string; maxTokens: number; supportsVision: boolean; supportsThinking: boolean }>;
  }>;

  openFileDialog: (options?: { filters?: Array<{ name: string; extensions: string[] }> }) => Promise<string[]>;
  readFile: (filePath: string) => Promise<{ data: string; mimeType: string; name: string }>;

  minimizeWindow: () => void;
  maximizeWindow: () => void;
  closeWindow: () => void;
  isMaximized: () => Promise<boolean>;
  /** 选区截图覆盖窗专用：回传框选矩形（DIP）或取消 */
  screenshotSelectRect: (rect: { x: number; y: number; width: number; height: number }) => void;
  screenshotCancel: () => void;
  /** 截屏提问：抓主显示器画面，返回 JPEG base64（失败时 success=false + error） */
  captureScreen: () => Promise<{ success: boolean; data?: string; mimeType?: string; name?: string; error?: string; canceled?: boolean }>;
  openAgentWindow: (workspacePath?: string) => Promise<boolean>;
  openIdeWindow: (workspacePath?: string) => Promise<boolean>;
  onIdeWorkspace: (callback: (workspacePath: string) => void) => () => void;
  onAgentWorkspace: (callback: (workspacePath: string) => void) => () => void;

  onNewChat: (callback: () => void) => () => void;
  onOpenSettings: (callback: () => void) => () => void;

  onUpdateAvailable: (callback: (info: { version: string; currentVersion: string; releaseNotes: string; downloadUrl: string }) => void) => () => void;
  onUpdateProgress: (callback: (progress: { stage: string; percent: number }) => void) => () => void;
  onUpdateError: (callback: (error: { message: string }) => void) => () => void;
  checkUpdate: () => Promise<void>;
  installUpdate: (downloadUrl: string) => Promise<void>;
  getUpdateUrl: () => Promise<string>;
  setUpdateUrl: (url: string) => Promise<void>;

  onAnnouncement: (callback: (ann: unknown) => void) => () => void;
  markAnnouncementRead: (id: string) => Promise<void>;
  showAnnouncements: () => Promise<void>;

  listSkills: () => Promise<unknown[]>;
  remoteSkillCatalog: () => Promise<unknown>;
  installSkill: (data: unknown) => Promise<{ success: boolean; error?: string }>;
  deleteSkill: (id: string) => Promise<{ success: boolean; error?: string }>;
  exportSkill: (id: string) => Promise<string | null>;
  importSkill: (jsonStr: string) => Promise<{ success: boolean; error?: string }>;

  getAppVersion: () => Promise<string>;

  // ========== Auth（桌面本地账户：QQ 邮箱 + 邮箱验证码） ==========
  authLogin: (data: { username: string; password: string }) => Promise<AuthResult>;
  authRegister: (data: { username: string; password: string; code?: string }) => Promise<AuthResult>;
  authMe: (userId: number) => Promise<AuthUser | null>;
  sendVerificationCode: (email: string, purpose?: 'register' | 'reset') => Promise<AuthResult>;
  resetPassword: (data: { email: string; code: string; newPassword: string }) => Promise<AuthResult>;
  getSmtpStatus: (userId?: number | string) => Promise<{ configured: boolean; smtpUser?: string; smtpHost?: string; smtpPort?: number }>;
  getRegistrationMode: () => Promise<{ firstAccount: boolean }>;
  setSmtpConfig: (cfg: { user?: string; pass?: string; host?: string; port?: number }) => Promise<AuthResult & { configured?: boolean }>;

  // ========== Ollama（桌面本地模式） ==========
  checkOllamaStatus: () => Promise<unknown>;
  ollamaSetup: () => Promise<unknown>;
  onOllamaStatus: (cb: (s: unknown) => void) => unknown;
  offOllamaStatus: (handler: unknown) => void;
  onOllamaProgress: (cb: (p: unknown) => void) => unknown;
  offOllamaProgress: (handler: unknown) => void;

  getUsageSummary: () => Promise<{
    today: { inputTokens: number; outputTokens: number };
    week: { inputTokens: number; outputTokens: number };
    all: { inputTokens: number; outputTokens: number };
    byModel: Array<{ providerId: string; modelId: string; calls: number; inputTokens: number; outputTokens: number }>;
    recent: Array<{ providerId: string; modelId: string; inputTokens: number; outputTokens: number; createdAt: number; interrupted: boolean }>;
    byConversation: Array<{ conversationId: string; calls: number; inputTokens: number; outputTokens: number }>;
  }>;
  undoCheckpoint: (id: string) => Promise<{ success: boolean; error?: string; restored?: string[] }>;
  /** 「查看 Diff」：文件在本轮检查点前后的内容（found=false 表示检查点已失效或不包含该文件） */
  checkpointDiff: (id: string, filePath: string) => Promise<{ found: boolean; before: string | null; after: string | null }>;
  latestCheckpoint: (cwd: string) => Promise<{ id: string; files: string[] } | null>;
  onAgentCheckpoint: (callback: (payload: { id: string; files?: string[] }) => void) => () => void;
  /** Agent 每轮迭代回报的上下文用量（token 为粗估） */
  onContextUsage: (callback: (usage: {
    usedTokens: number;
    contextWindow: number;
    breakdown: { system: number; tools: number; mcp: number; skills: number; messages: number };
    compacted: boolean;
    conversationId?: string;
  }) => void) => () => void;
  /** 定时任务（WorkBuddy 式「定时任务」入口） */
  task: {
    list: () => Promise<ScheduledTask[]>;
    save: (task: ScheduledTask) => Promise<ScheduledTask[]>;
    remove: (id: string) => Promise<void>;
    runNow: (id: string) => Promise<{ success: boolean; error?: string; conversationId?: string }>;
    onDone: (callback: (payload: { taskId: string; name: string; success?: boolean; error?: string; conversationId: string; preview: string }) => void) => () => void;
  };
  onAgentAutoCommit: (callback: (payload: { hash: string; message: string; files: number }) => void) => () => void;
  searchMentions: (cwd: string, query: string) => Promise<{ success: boolean; error?: string; hits: Array<{ kind: 'file' | 'symbol'; path: string; line?: number; label: string }> }>;
  git: {
    status: (cwd: string) => Promise<{ success: boolean; error?: string; files: Array<{ path: string; status: string }> }>;
    diff: (cwd: string, filePath?: string) => Promise<{ success: boolean; staged: string; unstaged: string }>;
    stage: (cwd: string, filePath: string) => Promise<{ success: boolean; error?: string }>;
    unstage: (cwd: string, filePath: string) => Promise<{ success: boolean; error?: string }>;
    discard: (cwd: string, filePath: string) => Promise<{ success: boolean; error?: string }>;
    commit: (cwd: string, message: string) => Promise<{ success: boolean; error?: string; output?: string }>;
    branches: (cwd: string) => Promise<{
      success: boolean; error?: string;
      current: string;
      branches: Array<{ name: string; isCurrent: boolean }>;
      ahead: number; behind: number; upstream: string;
    }>;
    checkout: (cwd: string, name: string) => Promise<{ success: boolean; error?: string }>;
  };
}

export interface AuthUser {
  id: number;
  username: string;
  email?: string;
  role: string;
}

export interface AuthResult {
  ok: boolean;
  error?: string;
  code?: string;
  message?: string;
  user?: AuthUser;
  token?: string;
}

export interface StreamChunk {
  type: 'text-delta' | 'thinking-delta' | 'tool-call' | 'tool-result' | 'done' | 'error';
  textDelta?: string;
  thinkingDelta?: string;
  toolCall?: { id: string; name: string; arguments: string };
  /** Agent 工具执行结果（type === 'tool-result'） */
  toolResult?: { id: string; name: string; success: boolean; output: string };
  doneReason?: 'stop' | 'length' | 'error';
  usage?: { inputTokens: number; outputTokens: number };
  error?: { message: string; code?: string };
}

export interface Conversation {
  id: string;
  title: string;
  modelId: string;
  providerId: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  isPinned: boolean;
}

export interface Message {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  tokenCount?: number;
  files?: string;
  /** Agent 结构化轨迹（JSON 字符串），老消息可能为空 */
  segmentsJson?: string;
  toolCallsJson?: string;
  createdAt: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  hasApiKey: boolean;
  baseUrl?: string;
  enabled: boolean;
  models: string[];
}

export interface RagConfig {
  backend: 'auto' | 'ollama' | 'openai' | 'local';
  ollamaUrl?: string;
  ollamaModel?: string;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  dim?: number;
  chunkSize: number;
  chunkOverlap: number;
  maxFileBytes: number;
  maxFiles: number;
  autoInject: boolean;
  topK: number;
}

export interface RagHit {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  provider: string;
  maxTokens: number;
  supportsVision: boolean;
  supportsThinking: boolean;
}

/** mcp-config.json 里的一条服务器配置 + 运行时状态 */
export interface MCPServerInfo {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  disabled: boolean;
  status: 'running' | 'stopped' | 'error';
  /** 该服务器当前暴露的工具数（0 表示没启动或没工具） */
  toolCount: number;
}

export interface MCPToolInfo {
  serverId: string;
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
