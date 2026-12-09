import { ipcMain, BrowserWindow, app, Notification } from 'electron';
import * as path from 'path';
import { exec } from 'child_process';
import { getDatabase, saveDatabase } from '../store/database';
import { decryptApiKey } from '../store/crypto';
import { logger } from '../utils/logger';
import { randomUUID as uuidv4 } from 'crypto';
import { ModelRouter } from '../../adapters/index';
import type { ToolDefinition } from '../../adapters/types';
import { mcpManager } from './mcp.ipc';
import { AgentRunner } from '../agent/agent-runner';
import { beginCheckpoint } from '../agent/checkpoints';
import { emptyUsage, addUsage } from '../agent/usage';
import { recordTokenUsage, summarizeTokenUsage } from '../store/usage-log';
import { getAgentState, setActiveConversation, clearAgentState, approvePlan } from '../agent/agent-state';
import { compactForModel } from '../agent/compact';
import type { PermissionGrant, PermissionRequestPayload, RiskLevel } from '../../shared/agent-types';
import { isWorkspaceApproved, approveWorkspace } from './file.ipc';
import {
  requireString, optionalString, requireArray, requireEnum,
  optionalNumber, optionalBoolean, ValidationError, isValidationError,
} from '../../shared/validate';

const modelRouter = new ModelRouter();
const agentRunner = new AgentRunner(modelRouter);
const activeRequests = new Map<string, AbortController>();

// Agent 命令执行确认：主进程发起 → 渲染进程弹窗 → 回传结果
const pendingConfirmations = new Map<string, { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();
/** 每个待确认请求对应的工具上下文，供"始终允许"授权使用 */
const pendingGrantContext = new Map<string, { tool?: string; risk?: RiskLevel }>();
// Plan 批准：Agent 提交计划 → 用户点「执行/修改」→ 继续或重新规划
let pendingPlanApproval: { resolve: (ok: boolean) => void; timer: NodeJS.Timeout } | null = null;

function resolvePlanApproval(approved: boolean): void {
  if (!pendingPlanApproval) return;
  clearTimeout(pendingPlanApproval.timer);
  pendingPlanApproval.resolve(approved);
  pendingPlanApproval = null;
}

export function requestPlanApproval(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    resolvePlanApproval(false); // 上一个未处理的请求视为拒绝
    const timer = setTimeout(() => resolvePlanApproval(false), 180_000);
    pendingPlanApproval = { resolve, timer };
  });
}

/** "始终允许"授权表：存 settings，key = agent:grants */
function loadGrants(): PermissionGrant[] {
  try {
    const db = getDatabase();
    const stmt = db.prepare("SELECT value FROM settings WHERE key = 'agent:grants'");
    if (stmt.step()) {
      const raw = String((stmt.getAsObject() as any).value || '[]');
      stmt.free();
      return JSON.parse(raw);
    }
    stmt.free();
  } catch {}
  return [];
}

function saveGrants(grants: PermissionGrant[]): void {
  execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ['agent:grants', JSON.stringify(grants)]);
}

/** 是否已有持久授权：按工具名 + 可选路径前缀 */
function hasGrant(tool: string, detail: string): boolean {
  return loadGrants().some((g) => {
    if (g.tool !== tool) return false;
    if (!g.pathPrefix) return true;
    // detail 常为 diff 预览或命令；简单包含判断即可覆盖路径前缀场景
    return detail.includes(g.pathPrefix);
  });
}

function makeConfirmer(sender: Electron.WebContents): (title: string, detail: string, tool?: string) => Promise<boolean> {
  return (title: string, detail: string, tool?: string) => new Promise<boolean>((resolve) => {
    // 低风险只读工具不弹窗；已授权的写操作直接放行
    const risk: RiskLevel = tool
      ? (['run_command'].includes(tool) ? 'high' : ['write_file', 'edit_file'].includes(tool) ? 'medium' : 'low')
      : 'high';
    if (risk === 'low' || (tool && hasGrant(tool, detail))) {
      resolve(true);
      return;
    }
    const id = uuidv4();
    const timer = setTimeout(() => {
      pendingConfirmations.delete(id);
      pendingGrantContext.delete(id);
      resolve(false); // 超时视为拒绝
    }, 180_000);
    pendingConfirmations.set(id, { resolve, timer });
    pendingGrantContext.set(id, { tool, risk });
    if (sender.isDestroyed()) {
      clearTimeout(timer);
      pendingConfirmations.delete(id);
      pendingGrantContext.delete(id);
      resolve(false);
      return;
    }
    sender.send('agent:confirm-request', { id, title, detail, tool, risk } as PermissionRequestPayload);
    notifyIfUnfocused(BrowserWindow.fromWebContents(sender), '小小榆 · 等待你的确认', detail || title);
  });
}

/** 窗口未聚焦时弹系统通知（长任务完成 / 等待确认），避免用户盯着屏幕干等 */
function notifyIfUnfocused(win: BrowserWindow | null, title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    if (win && !win.isDestroyed() && win.isFocused()) return;
    const text = String(body || '').replace(/\s+/g, ' ').slice(0, 160);
    new Notification({ title, body: text, silent: false }).show();
  } catch { /* 通知失败不影响主流程 */ }
}

/**
 * 上下文压缩：超出预算时把较早的对话压成一条结构化摘要，
 * 而不是直接丢弃（旧行为会让模型忘记已确认的决定，反复返工）。
 */
function prepareMessages(messages: any[], maxTokens: number = 80_000): { messages: any[]; digest: string } {
  // compactForModel 会把摘要抠出来、并修掉被压断的 tool 配对；
  // 摘要在调用方并入 systemPrompt，而不是往消息数组里塞一条中途 system（部分适配器不允许）
  const result = compactForModel(messages, maxTokens);
  if (result.compacted) {
    logger.info(
      `上下文压缩: ${messages.length} 条 → ${result.messages.length} 条` +
        `（压缩掉 ${result.droppedCount} 条）`,
    );
  }
  return { messages: result.messages, digest: result.digest };
}

function execute(sql: string, params: any[] = [], skipSave = false): void {
  const db = getDatabase();
  db.run(sql, params);
  if (!skipSave) {
    saveDatabase();
  }
}

/** 批量执行 SQL，只在最后保存一次 */
function executeBatch(statements: Array<{ sql: string; params: any[] }>): void {
  const db = getDatabase();
  for (const stmt of statements) {
    db.run(stmt.sql, stmt.params);
  }
  saveDatabase();
}

/**
 * Git 自动提交（Aider/Cline 风格）：设置 agent:auto_commit = 'true' 且本轮
 * Agent 实际写入了文件时，自动 add + commit。任何失败都只记日志，不影响主流程。
 */
function runGit(args: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    exec(`git ${args}`, { cwd, timeout: 30_000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: ((stdout || '') + (stderr || '')).trim() });
    });
  });
}

async function autoCommitIfEnabled(
  workspacePath: string,
  checkpointId: string | undefined,
  userRequest: string,
): Promise<void> {
  try {
    if (!checkpointId) return;
    const db = getDatabase();
    const stmt = db.prepare("SELECT value FROM settings WHERE key = 'agent:auto_commit'");
    let enabled = false;
    if (stmt.step()) enabled = String((stmt.getAsObject() as any).value) === 'true';
    stmt.free();
    if (!enabled) return;

    const { listCheckpointFiles } = await import('../agent/checkpoints');
    const files = listCheckpointFiles(checkpointId);
    if (files.length === 0) return;

    const repo = await runGit('rev-parse --is-inside-work-tree', workspacePath);
    if (!repo.ok || repo.output !== 'true') return;

    const add = await runGit('add -A', workspacePath);
    if (!add.ok) throw new Error(`git add 失败: ${add.output}`);
    const staged = await runGit('diff --cached --name-only', workspacePath);
    if (!staged.output.trim()) return; // 没有可提交内容（改动可能被拒绝/回滚）

    const safeRequest = userRequest.replace(/[\r\n"]+/g, ' ').trim().slice(0, 80) || '自动提交';
    const msg = `agent: ${safeRequest}`;
    const commit = await runGit(`commit -m "${msg}"`, workspacePath);
    if (!commit.ok) throw new Error(`git commit 失败: ${commit.output}`);
    const hash = (await runGit('rev-parse --short HEAD', workspacePath)).output;
    logger.info(`Git 自动提交: ${hash} ${msg}`);

    const payload = { hash, message: msg, files: staged.output.split('\n').length };
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('agent:auto-commit', payload);
    }
  } catch (e: any) {
    logger.warn(`Git 自动提交失败（忽略）: ${e?.message}`);
  }
}

function loadProviderConfig(providerId: string): { apiKey: string; baseUrl: string; extraHeaders?: Record<string, string> } | null {
  const db = getDatabase();
  const stmt = db.prepare(
    'SELECT api_key_enc, base_url, extra_headers_json FROM provider_configs WHERE id = ? AND enabled = 1'
  );
  stmt.bind([providerId]);
  let result: { apiKey: string; baseUrl: string; extraHeaders?: Record<string, string> } | null = null;
  if (stmt.step()) {
    const row = stmt.getAsObject();
    const apiKeyEnc = row.api_key_enc as string | null;
    const apiKey = apiKeyEnc ? decryptApiKey(apiKeyEnc) : '';
    const baseUrl = (row.base_url as string) || '';
    let extraHeaders: Record<string, string> | undefined;
    if (row.extra_headers_json) {
      try { extraHeaders = JSON.parse(row.extra_headers_json as string); } catch {}
    }
    result = { apiKey, baseUrl, extraHeaders };
  }
  stmt.free();

  if (providerId === 'ollama' && !result) {
    return { apiKey: '', baseUrl: 'http://127.0.0.1:11434' };
  }

  return result;
}

export function registerChatHandlers(): void {
  ipcMain.handle('chat:send', async (event, data) => {
    // 入参校验：不信任 renderer 输入（保持下方业务代码使用同名变量，改动最小）
    let providerId: string;
    let modelId: string;
    let messages: Array<{ role: string; content: any }>;
    let systemPrompt: string | undefined;
    let temperature: number | undefined;
    let maxTokens: number | undefined;
    let conversationId: string | undefined;
    let skipUserPersist = false;
    let agentMode: boolean | undefined;
    let workspacePath: string | undefined;
    let sandboxRoot: string | undefined;
    let planMode: boolean | undefined;

    try {
      const raw = (data || {}) as Record<string, any>;
      providerId = requireString(raw.providerId, 'providerId', { max: 64 });
      modelId = requireString(raw.modelId, 'modelId', { max: 128 });
      messages = requireArray(raw.messages, 'messages', { min: 1, max: 500 }).map((m: any, i: number) => {
        const role = requireEnum(m?.role, `messages[${i}].role`, ['system', 'user', 'assistant', 'tool'] as const);
        const content = m?.content;
        if (typeof content !== 'string' && !Array.isArray(content)) {
          throw new ValidationError(`messages[${i}].content`, '消息内容必须是字符串或数组');
        }
        return { role, content };
      });
      systemPrompt = optionalString(raw.systemPrompt, 'systemPrompt', { max: 200_000 });
      temperature = optionalNumber(raw.temperature, 'temperature', { min: 0, max: 2 });
      maxTokens = optionalNumber(raw.maxTokens, 'maxTokens', { min: 1, max: 200_000, integer: true });
      conversationId = optionalString(raw.conversationId, 'conversationId', { max: 64 });
      skipUserPersist = raw.skipUserPersist === true;
      agentMode = optionalBoolean(raw.agentMode, 'agentMode');
      workspacePath = optionalString(raw.workspacePath, 'workspacePath', { max: 4096 });
      planMode = optionalBoolean(raw.planMode, 'planMode');
    } catch (e) {
      const msg = isValidationError(e) ? e.message : '请求参数不合法';
      logger.warn(`chat:send 入参校验失败: ${msg}`);
      BrowserWindow.fromWebContents(event.sender)?.webContents.send('chat:stream-chunk', {
        type: 'error',
        error: { message: msg, code: 'INVALID_INPUT' },
      });
      return;
    }

    const abortController = new AbortController();
    const requestId = uuidv4();
    activeRequests.set(requestId, abortController);

    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return;

      // 🔑 从数据库加载真实的 API Key
      const providerConfig = loadProviderConfig(providerId);

      if (!providerConfig) {
        win.webContents.send('chat:stream-chunk', {
          type: 'error',
          error: {
            message: `提供商 "${providerId}" 未配置或未启用。请在设置中配置 API Key。`,
            code: 'NO_API_KEY',
          },
        });
        return;
      }

      if (!providerConfig.apiKey && providerId !== 'ollama') {
        win.webContents.send('chat:stream-chunk', {
          type: 'error',
          error: {
            message: `提供商 "${providerId}" 的 API Key 未配置。请在设置中填入 API Key。`,
            code: 'NO_API_KEY',
          },
        });
        return;
      }

      // 上下文压缩（摘要并入 systemPrompt，保持 tool 配对完整）
      const prepared = prepareMessages(messages);
      const trimmedMessages = prepared.messages;
      if (prepared.digest) {
        systemPrompt = [systemPrompt, prepared.digest].filter(Boolean).join('\n\n');
      }
      // 用户请求预览：流结束后弹系统通知用（done chunk 里不能引用后面才声明的 lastUserText）
      const userRequestPreview = (() => {
        for (let i = trimmedMessages.length - 1; i >= 0; i--) {
          const m = trimmedMessages[i];
          if (m?.role !== 'user') continue;
          const c = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.find((p: any) => p?.type === 'text')?.text || '' : '';
          return String(c).replace(/\s+/g, ' ').trim();
        }
        return '';
      })();
      logger.info(`发送聊天: provider=${providerId}, model=${modelId}, msgs=${trimmedMessages.length}, hasKey=${!!providerConfig.apiKey}`);

      // 获取 MCP 工具列表
      const mcpTools = mcpManager.getAllTools();
      const tools: ToolDefinition[] = mcpTools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      }));
      logger.info(`可用工具: ${tools.length} 个, agentMode=${!!agentMode}`);

      // 代码协作不再按模型白名单拦截；工具能否执行取决于适配器是否把 tools 发给接口。
      const useAgent = !!agentMode;
      if (useAgent) {
        if (!workspacePath) {
          // 未打开项目：回退到用户主目录作为沙箱根（桌面/下载/文档都在其下，Agent 仍可干活）。
          // 写文件、跑命令依旧受权限模式约束（workspace-write 档会逐次弹确认）。
          workspacePath = app.getPath('home');
          if (!isWorkspaceApproved(workspacePath)) approveWorkspace(workspacePath);
          logger.info(`Agent 未指定工作区，回退到用户主目录: ${workspacePath}`);
        }
        if (!isWorkspaceApproved(workspacePath)) {
          win.webContents.send('chat:stream-chunk', {
            type: 'error',
            error: { message: '该目录未授权为工作区，请通过「选择目录」重新打开', code: 'NO_WORKSPACE' },
          });
          return;
        }
        // 工作区在用户主目录下时，沙箱边界放宽为主目录：
        // 模型可用绝对路径写桌面、下载等工作区外文件（写入仍逐次弹确认），
        // 避免「打开 Desktop 子项目后让它在桌面建文件」被路径越界拦死。
        const homeRoot = path.resolve(app.getPath('home'));
        const norm = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x);
        const nWs = norm(path.resolve(workspacePath));
        const nHome = norm(homeRoot);
        if (nWs !== nHome && nWs.startsWith(nHome + path.sep)) {
          sandboxRoot = homeRoot;
          logger.info(`工作区位于用户主目录下，沙箱边界放宽为: ${homeRoot}`);
        }
      }

      // 使用 AgentRunner 替代直接调用 modelRouter
      const checkpointId = useAgent && workspacePath ? beginCheckpoint(workspacePath) : undefined;
      if (checkpointId) {
        win.webContents.send('agent:checkpoint', { id: checkpointId, files: [] as string[] });
      }

      const stream = agentRunner.run({
        providerId,
        modelId,
        apiKey: providerConfig.apiKey,
        baseUrl: providerConfig.baseUrl,
        extraHeaders: providerConfig.extraHeaders,
        messages: trimmedMessages,
        systemPrompt,
        temperature,
        maxTokens,
        signal: abortController.signal,
        agentMode: useAgent,
        cwd: workspacePath,
        requestConfirm: useAgent ? makeConfirmer(win.webContents) : undefined,
        requestPlanApproval: useAgent ? requestPlanApproval : undefined,
        sandboxRoot: useAgent ? sandboxRoot : undefined,
        planMode: useAgent && planMode,
        checkpointId,
        onChunk: () => {}, // 暂不需要
        onContextUsage: useAgent ? (usage) => {
          // 带上 conversationId：渲染层按会话隔离用量，切到别的会话不会显示上一个会话的数字
          if (!win.isDestroyed()) win.webContents.send('agent:context-usage', { ...usage, conversationId });
        } : undefined,
      });
      if (useAgent) setActiveConversation(conversationId);

      let fullContent = '';
      let thinkingContent = '';
      let toolTrace = '';
      let usage = emptyUsage();
      let interrupted = false;

      // 结构化 Agent 轨迹：与渲染层 agent-bridge 的片段顺序保持一致，
      // 存库后切换会话/重启仍能还原「思考→文本→工具卡片」交错视图。
      const segments: Array<{ kind: 'text' | 'thinking' | 'tool'; text?: string; toolCallId?: string }> = [];
      const toolCalls: Record<string, {
        id: string; name: string; args: string; status: string;
        output?: string; durationMs?: number;
      }> = {};
      const toolStarts = new Map<string, number>();
      const appendSegment = (kind: 'text' | 'thinking', text: string) => {
        if (!text) return;
        const last = segments[segments.length - 1];
        if (last && last.kind === kind) last.text = (last.text || '') + text;
        else segments.push({ kind, text });
      };

      for await (const chunk of stream) {
        if (abortController.signal.aborted) {
          interrupted = true;
          break;
        }
        if (chunk.usage) usage = addUsage(emptyUsage(), chunk.usage);
        if (chunk.type === 'done' && chunk.doneReason === 'error') interrupted = true;

        if (chunk.textDelta) {
          fullContent += chunk.textDelta;
          appendSegment('text', chunk.textDelta);
        }
        if (chunk.thinkingDelta) {
          thinkingContent += chunk.thinkingDelta;
          appendSegment('thinking', chunk.thinkingDelta);
        }

        // 工具轨迹：结构化字段 + 纯文本兜底（旧消息仍按文本回放）
        if (chunk.type === 'tool-call' && chunk.toolCall) {
          const tcId = chunk.toolCall.id;
          toolStarts.set(tcId, Date.now());
          toolCalls[tcId] = {
            id: tcId,
            name: chunk.toolCall.name,
            args: chunk.toolCall.arguments || '',
            status: 'running',
          };
          segments.push({ kind: 'tool', toolCallId: tcId });

          let argSummary = '';
          try {
            const args = JSON.parse(chunk.toolCall.arguments || '{}');
            argSummary = args.command || args.path || chunk.toolCall.arguments.slice(0, 80);
          } catch { argSummary = chunk.toolCall.arguments.slice(0, 80); }
          toolTrace += `\n\n🔧 **${chunk.toolCall.name}** \`${argSummary}\``;
        } else if (chunk.type === 'tool-result' && chunk.toolResult) {
          const tc = toolCalls[chunk.toolResult.id];
          const started = toolStarts.get(chunk.toolResult.id);
          if (started) toolStarts.delete(chunk.toolResult.id);
          if (tc) {
            tc.status = chunk.toolResult.success ? 'success' : 'error';
            tc.output = chunk.toolResult.output || '';
            if (started) tc.durationMs = Date.now() - started;
          }
          toolTrace += chunk.toolResult.success ? ' ✅' : ` ❌ ${chunk.toolResult.output.slice(0, 200)}`;
        }

        win.webContents.send('chat:stream-chunk', chunk);
        // 长任务系统通知：窗口不在前台时，完成/出错/被停都提醒一声
        if (chunk.type === 'done') {
          notifyIfUnfocused(win, '小小榆 · 任务完成', `${(userRequestPreview || '').slice(0, 60)}${chunk.doneReason === 'error' ? '（中途出错，可点继续）' : ' ✓'}`);
        } else if (chunk.type === 'error') {
          notifyIfUnfocused(win, '小小榆 · 任务出错', String(chunk.error?.message || '').slice(0, 120));
        }
        if (checkpointId && chunk.type === 'tool-result' && chunk.toolResult?.success && (chunk.toolResult.name === 'write_file' || chunk.toolResult.name === 'edit_file')) {
          const { listCheckpointFiles } = await import('../agent/checkpoints');
          win.webContents.send('agent:checkpoint', { id: checkpointId, files: listCheckpointFiles(checkpointId) });
        }

        if (chunk.type === 'done' || chunk.type === 'error') break;
      }

      // 流结束后保存消息（使用批量写入，避免多次 saveDatabase）
      let savedConversationId = conversationId;
      if (fullContent || thinkingContent || toolTrace) {
        let convId = conversationId;
        const now = Math.floor(Date.now() / 1000);
        const batch: Array<{ sql: string; params: any[] }> = [];

        if (!convId) {
          // 新对话：创建对话 + 保存所有消息
          const lastContent = trimmedMessages[trimmedMessages.length - 1]?.content;
          const title = (typeof lastContent === 'string' && lastContent.trim())
            ? lastContent.slice(0, 50)
            : '新对话';
          convId = uuidv4();
          batch.push({
            sql: 'INSERT INTO conversations (id, title, model_id, provider_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            params: [convId, title, modelId, providerId, now, now],
          });

          for (const msg of messages) {
            const msgId = uuidv4();
            batch.push({
              sql: 'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
              params: [msgId, convId, msg.role, typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content), now],
            });
          }
        } else {
          // 已有对话：只保存本次新增的用户消息（messages 的最后一条用户消息）
          const lastUserMsg = skipUserPersist ? null : [...messages].reverse().find((m: any) => m.role === 'user');
          if (lastUserMsg) {
            const msgId = uuidv4();
            batch.push({
              sql: 'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
              params: [msgId, convId, 'user', typeof lastUserMsg.content === 'string' ? lastUserMsg.content : JSON.stringify(lastUserMsg.content), now],
            });
          }
        }

        // 保存助手回复
        const assistantId = uuidv4();
        const baseContent = thinkingContent
          ? `[思考过程]\n${thinkingContent}\n\n${fullContent}`
          : fullContent;
        const contentBody = toolTrace
          ? `${baseContent}\n\n---\n**Agent 执行记录**${toolTrace}`
          : baseContent;
        const content = interrupted ? `[生成已中断，可在输入区继续]\n${contentBody}` : contentBody;
        const tokenCount = usage.inputTokens + usage.outputTokens;
        batch.push({
          sql: 'INSERT INTO messages (id, conversation_id, role, content, token_count, segments_json, tool_calls_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          params: [
            assistantId,
            convId!,
            'assistant',
            content,
            tokenCount || null,
            segments.length ? JSON.stringify(segments) : null,
            Object.keys(toolCalls).length ? JSON.stringify(toolCalls) : null,
            now,
          ],
        });

        // 更新对话元信息
        const addedCount = batch.filter((s) => s.sql.includes('INSERT INTO messages')).length;
        batch.push({
          sql: 'UPDATE conversations SET updated_at = ?, message_count = message_count + ? WHERE id = ?',
          params: [now, addedCount, convId!],
        });

        // 一次性批量执行 + 单次保存
        executeBatch(batch);
        savedConversationId = convId;
      }
      if (usage.inputTokens || usage.outputTokens) {
        recordTokenUsage({
          conversationId: savedConversationId,
          providerId,
          modelId,
          usage,
          interrupted,
        });
      }

      // Git 自动提交：本轮真实写入过文件才触发
      if (useAgent && !interrupted) {
        const lastUser = [...messages].reverse().find((m: any) => m.role === 'user');
        const lastUserText = typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? (lastUser.content as any[]).map((p: any) => p?.text || '').join(' ')
            : '';
        await autoCommitIfEnabled(workspacePath!, checkpointId, lastUserText);
      }
    } catch (error) {
      logger.error('聊天请求失败', error as Error);
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) {
        win.webContents.send('chat:stream-chunk', {
          type: 'error',
          error: { message: (error as Error).message || '请求失败', code: 'CHAT_ERROR' },
        });
      }
    } finally {
      activeRequests.delete(requestId);
    }
  });

  ipcMain.handle('usage:summary', () => summarizeTokenUsage());

  ipcMain.on('agent:plan-response', (_event, payload: { approved?: boolean }) => {
    resolvePlanApproval(payload?.approved === true);
  });

  ipcMain.handle('agent:state-get', () => getAgentState());
  ipcMain.handle('agent:hooks-list', () => require('../agent/hooks').loadHooks());
  ipcMain.handle('agent:hooks-save', (_event, hooks: any[]) => {
    require('../agent/hooks').saveHooks(hooks);
    saveDatabase();
    return true;
  });

  ipcMain.handle('agent:latest-checkpoint', async (_event, cwd: string) => {
    const { latestCheckpoint } = await import('../agent/checkpoints');
    if (!cwd) return null;
    return latestCheckpoint(cwd);
  });

  ipcMain.handle('agent:undo-checkpoint', async (_event, id: string) => {
    const { restoreCheckpoint, listCheckpointFiles } = await import('../agent/checkpoints');
    const files = listCheckpointFiles(id);
    if (files.length === 0) return { success: false, error: '这一轮没有已写入的文件' };
    const result = await restoreCheckpoint(id);
    return { success: true, restored: result.restored };
  });

  // 「查看 Diff」：取某文件在检查点前后的内容（before = 本轮写入前，after = 当前磁盘内容）
  ipcMain.handle('agent:checkpoint-diff', async (_event, id: string, filePath: string) => {
    const { getCheckpointDiff } = await import('../agent/checkpoints');
    return getCheckpointDiff(String(id || ''), String(filePath || ''));
  });

  ipcMain.on('chat:stop', () => {
    for (const [, controller] of activeRequests) {
      controller.abort();
    }
    activeRequests.clear();
    // 中断所有待确认的命令
    for (const [, pending] of pendingConfirmations) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    pendingConfirmations.clear();
  });

  // 渲染进程的命令确认结果
  ipcMain.on('agent:confirm-response', (_event, payload: { id: string; allowed: boolean; always?: boolean }) => {
    const pending = pendingConfirmations.get(payload?.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingConfirmations.delete(payload.id);
      if (payload.allowed && payload.always) {
        // 记录"始终允许"：从最近的确认请求里取工具名（存于 id 映射）
        const ctx = pendingGrantContext.get(payload.id);
        if (ctx?.tool) {
          const grants = loadGrants();
          if (!grants.some((g) => g.tool === ctx.tool && !g.pathPrefix)) {
            grants.push({ key: uuidv4(), tool: ctx.tool, createdAt: Math.floor(Date.now() / 1000) });
            saveGrants(grants);
          }
        }
        pendingGrantContext.delete(payload.id);
      }
      pending.resolve(!!payload.allowed);
    }
  });

  /**
   * 手动压缩（/compact 命令）：对会话消息跑一次 compactForModel。
   * 返回摘要 + 保留的最近消息，由渲染层重写会话（删旧落新）。
   * 摘要以 user 角色落库 —— 中途 system 消息部分适配器会拒绝。
   */
  ipcMain.handle('chat:compact', (_event, raw: { messages?: unknown; budget?: unknown }) => {
    try {
      const list = requireArray(raw?.messages, 'messages', { max: 4000 });
      const messages = list.map((m: any, i: number) => {
        const role = requireEnum(m?.role, `messages[${i}].role`, ['system', 'user', 'assistant', 'tool'] as const);
        const content = m?.content;
        if (typeof content !== 'string' && !Array.isArray(content)) {
          throw new ValidationError(`messages[${i}].content`, '消息内容必须是字符串或数组');
        }
        return { role, content };
      });
      const budgetRaw = optionalNumber(raw?.budget, 'budget', { min: 4_000, max: 200_000, integer: true });
      const budget = budgetRaw ?? 24_000;

      const { estimateTokens } = require('../agent/compact') as typeof import('../agent/compact');
      const beforeTokens = messages.reduce((s, m) => s + estimateTokens(m.content), 0);
      const result = compactForModel(messages, budget);
      const keptTokens = result.compacted
        ? result.messages.reduce((s, m) => s + estimateTokens(m.content), 0) + estimateTokens(result.digest)
        : beforeTokens;
      logger.info(
        `/compact: ${messages.length} 条 → ${result.messages.length} 条` +
          (result.compacted ? `（压缩 ${result.droppedCount} 条，${beforeTokens} → 约 ${keptTokens} tokens）` : '（未超预算，无需压缩）'),
      );
      return {
        compacted: result.compacted,
        digest: result.digest,
        kept: result.messages,
        droppedCount: result.droppedCount,
        beforeTokens,
        savedTokens: result.compacted ? Math.max(0, beforeTokens - keptTokens) : 0,
      };
    } catch (e) {
      const msg = isValidationError(e) ? e.message : '压缩请求参数不合法';
      logger.warn(`chat:compact 失败: ${msg}`);
      return { compacted: false, digest: '', kept: [], droppedCount: 0, error: msg };
    }
  });

  ipcMain.handle('agent:grants-list', () => loadGrants());
  ipcMain.handle('agent:grants-revoke', (_event, key: string) => {
    saveGrants(loadGrants().filter((g) => g.key !== key));
    return true;
  });
}
