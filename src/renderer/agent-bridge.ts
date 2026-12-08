// Agent 模式的渲染层桥接
// 两个方向：
//   主进程 → 渲染层：tool-call / tool-result 流式 chunk、agent:confirm-request 副作用操作确认
//   渲染层 → 主进程：respondAgentConfirm 回传用户决定
// 工具轨迹与权限请求统一挂在「当前正在流式输出的助手消息」上（见 chat-store 的 Agent 字段）。
import api from '../api';
import { useChatStore } from './stores/chat-store';
import { useWorkspaceStore, tabId } from './stores/workspace-store';
import type { ToolCallInfo, DiffLine } from './components/chat/ToolCallBlock';
import { buildDiff } from './components/chat/ToolCallBlock';
import type { PermissionRequest } from './components/chat/PermissionCard';

/** 当前助手消息 id（工具轨迹都挂它上面）；找不到返回 null */
export function currentAssistantId(): string | null {
  const msgs = useChatStore.getState().messages;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'assistant') return msgs[i].id;
  }
  return null;
}

/** 读一条消息上已有的工具调用（合并结果时需要保留 args） */
function getToolCall(messageId: string, callId: string): ToolCallInfo | undefined {
  const msg = useChatStore.getState().messages.find(m => m.id === messageId);
  return msg?.toolCalls?.[callId];
}

/** 追加/延续一个文本或思考片段，让 MessageBubble 能按「思考→文本→工具」交错渲染 */
function appendStreamSegment(messageId: string, kind: 'text' | 'thinking', text: string): void {
  if (!text) return;
  const store = useChatStore.getState();
  const msg = store.messages.find(m => m.id === messageId);
  const segs = msg?.segments || [];
  const last = segs[segs.length - 1];

  if (last && last.kind === kind) {
    // 延续最后一个同类片段，避免每帧产生一堆碎片
    const merged = { ...last, text: (last.text || '') + text };
    useChatStore.setState({
      messages: store.messages.map(m =>
        m.id === messageId ? { ...m, segments: [...segs.slice(0, -1), merged] } : m
      ),
    });
    return;
  }
  store.appendSegment(messageId, { kind, text });
}

/** text-delta / thinking-delta → 写入有序片段（与 content 字段并行维护） */
export function appendTextDelta(messageId: string | null, text: string): void {
  if (messageId) appendStreamSegment(messageId, 'text', text);
}

export function appendThinkingDelta(messageId: string | null, text: string): void {
  if (messageId) appendStreamSegment(messageId, 'thinking', text);
}

/** 工具调用开始时间（算耗时用） */
const toolCallStarts = new Map<string, number>();
/** 最近一次文件类工具的参数：确认请求到来时据此生成可审查的 diff 标签 */
const fileEditArgs = new Map<string, { name: string; args: any }>();
/** 已回传过的权限 id，避免权限卡片与 diff 标签里的按钮重复回传 */
const respondedPermissions = new Set<string>();

/** tool-call chunk → 新增一张工具卡片（running 态）并插入片段序列 */
export function handleToolCall(
  messageId: string | null,
  call: { id: string; name: string; arguments: string }
): void {
  if (!messageId || !call?.id) return;
  toolCallStarts.set(call.id, Date.now());
  if (call.name === 'write_file' || call.name === 'edit_file') {
    try { fileEditArgs.set(call.id, { name: call.name, args: JSON.parse(call.arguments || '{}') }); } catch { /* 参数不是合法 JSON */ }
  }
  useChatStore.getState().upsertToolCall(messageId, {
    id: call.id,
    name: call.name,
    args: call.arguments || '',
    status: 'running',
  });
  useChatStore.getState().appendSegment(messageId, { kind: 'tool', toolCallId: call.id });
}

/**
 * edit_file 结果 → 用调用参数里的 old/new 现算行级 diff，
 * 卡片展开直接看改了什么（此前 diff 字段一直没人填，形同虚设）
 */
function diffForToolResult(name: string, argsRaw: string): DiffLine[] | undefined {
  if (name !== 'edit_file' || !argsRaw) return undefined;
  try {
    const a = JSON.parse(argsRaw);
    const oldStr = a?.old_string ?? a?.oldStr ?? a?.old ?? '';
    const newStr = a?.new_string ?? a?.newStr ?? a?.new ?? '';
    if (typeof oldStr !== 'string' || typeof newStr !== 'string') return undefined;
    if (!oldStr && !newStr) return undefined;
    return buildDiff(oldStr, newStr);
  } catch {
    return undefined;
  }
}

/** tool-result chunk → 把对应卡片改成成功/失败并写入输出 */
export function handleToolResult(
  messageId: string | null,
  result: { id: string; name: string; success: boolean; output: string }
): void {
  if (!messageId || !result?.id) return;
  const prev = getToolCall(messageId, result.id);
  const name = result.name || prev?.name || '';
  const startedAt = toolCallStarts.get(result.id);
  if (startedAt) toolCallStarts.delete(result.id);
  useChatStore.getState().upsertToolCall(messageId, {
    id: result.id,
    name,
    args: prev?.args || '',
    status: result.success ? 'success' : 'error',
    output: result.output || '',
    durationMs: startedAt ? Date.now() - startedAt : prev?.durationMs,
    diff: prev?.diff ?? diffForToolResult(name, prev?.args || ''),
  });

}

/**
 * 文件改动确认 → 额外开一个独立 diff 标签，让用户在并排视图里审查后再决定。
 * onAccept/onReject 直接回传同一个权限 id，和消息里的 PermissionCard 等价。
 */
async function openDiffTabForPermission(permissionId: string, name: string, args: any): Promise<void> {
  const filePath = args?.path || args?.file_path;
  const fileApi = window.electronAPI?.file;
  if (!filePath || !fileApi?.readText) return;
  try {
    const res = await fileApi.readText(filePath);
    if (!res.success || typeof res.content !== 'string') return;
    const original = res.content;
    let modified = original;
    if (name === 'write_file' && typeof args.content === 'string') {
      modified = args.content;
    } else {
      const oldStr = args.old_string || args.oldStr || '';
      const newStr = args.new_string || args.newStr || '';
      if (oldStr) {
        modified = args.replace_all ? original.split(oldStr).join(newStr) : original.replace(oldStr, newStr);
      }
    }
    if (original === modified) return;

    const id = tabId();
    const close = () => useWorkspaceStore.getState().removeTab(id);
    useWorkspaceStore.getState().addTab({
      id,
      type: 'diff',
      title: `改动 · ${String(filePath).split(/[\\/]/).pop() || filePath}`,
      filePath,
      originalContent: original,
      content: modified,
      onAccept: () => { respondPermission(permissionId, 'allow'); close(); },
      onReject: () => { respondPermission(permissionId, 'deny'); close(); },
    });
  } catch {
    // 读文件失败不影响 PermissionCard 的正常确认流程
  }
}

/** 主进程发来的副作用操作确认 → 挂到当前助手消息，MessageBubble 会渲染 PermissionCard */
export function attachPermission(req: { id: string; title: string; detail: string; tool?: string; risk?: 'low' | 'medium' | 'high' }): void {
  if (!req?.id) return;
  // 没有正在流式的助手消息（比如上一轮已结束、或刚切了会话）也要让确认卡片
  // 弹在聊天框里——建一条占位消息承载它，处理后由 respondPermission 清掉。
  let messageId = currentAssistantId();
  if (!messageId) {
    messageId = `perm-${req.id}`;
    useChatStore.getState().addMessage({
      id: messageId,
      role: 'assistant',
      content: '',
      createdAt: Math.floor(Date.now() / 1000),
    });
  }

  if (req.title === '应用文件改动') {
    const entries = [...fileEditArgs.entries()];
    const latest = entries[entries.length - 1];
    if (latest) void openDiffTabForPermission(req.id, latest[1].name, latest[1].args);
  }

  const request: PermissionRequest = {
    id: req.id,
    tool: req.tool || (req.title === '应用文件改动' ? 'edit_file' : 'run_command'),
    description: req.title || '执行终端命令',
    detail: req.detail || '',
    // 主进程现在会带真实风险等级，后端未提供时按 medium 兜底（比一刀切 high 合理）
    risk: req.risk || 'medium',
    // 主进程侧 180s 超时视为拒绝，这里同步展示倒计时
    expiresAt: Date.now() + 180_000,
  };
  useChatStore.getState().setPermission(messageId, request);
}

/** 用户点了允许/拒绝 → 回传主进程并清掉卡片 */
export function respondPermission(id: string, decision: 'allow' | 'deny', always = false): void {
  if (respondedPermissions.has(id)) return;
  respondedPermissions.add(id);
  window.electronAPI?.respondAgentConfirm?.(id, decision !== 'deny', always);
  const msgs = useChatStore.getState().messages;
  const owner = msgs.find(m => m.permission?.id === id);
  if (owner) {
    useChatStore.getState().setPermission(owner.id, null);
    // 占位消息（只为承载确认卡片而建）处理完就移除，不留空气泡
    const isEmptyPlaceholder = owner.id.startsWith('perm-')
      && !owner.content?.trim()
      && !owner.thinking?.trim()
      && (!owner.segments || owner.segments.length === 0)
      && (!owner.toolCalls || Object.keys(owner.toolCalls).length === 0);
    if (isEmptyPlaceholder) useChatStore.getState().removeMessage(owner.id);
  }
}

/** 订阅副作用操作确认请求，返回取消订阅函数（在流式发送期间挂载即可） */
export function subscribeAgentConfirm(): () => void {
  return api.onAgentConfirmRequest(attachPermission);
}

/** 订阅 Git 自动提交结果，App 挂载时挂一次，commit 成功后弹轻提示 */
export function subscribeAgentAutoCommit(): () => void {
  return api.onAgentAutoCommit?.((payload) => {
    import('antd').then(({ message }) => {
      message.success(`Git 自动提交 ${payload.hash}：${payload.message}（${payload.files} 个文件）`, 4);
    });
  }) ?? (() => {});
}
