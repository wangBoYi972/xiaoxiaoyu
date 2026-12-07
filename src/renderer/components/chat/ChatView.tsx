import React, { useCallback, useEffect, useRef, useState } from 'react';
import { message } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import api from '../../../api';
import { useChatStore, type ChatMessage } from '../../stores/chat-store';
import { useConversationStore } from '../../stores/conversation-store';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { useAgentStateStore } from '../../stores/agent-state-store';
import { respondPermission } from '../../agent-bridge';
import { MessageList } from './MessageList';
import { InputArea } from './InputArea';
import { ComposerHeader } from './ComposerHeader';
import { AgentOrchestrationPanel } from './AgentOrchestrationPanel';
import { buildConversationMarkdown, exportFileName } from './export-conversation';

interface ChatViewProps {
  /** 常驻「对话」标签页在首条消息发出前还没有会话 id，允许为空 */
  conversationId?: string;
  /** agent：独立窗口的空状态，标题居中、输入框跟在标题下面 */
  layout?: 'default' | 'agent';
}

/** 结构化轨迹字段是 JSON 字符串；解析失败时退回纯文本 content，不让整条消息变成空白 */
function parseStored<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/** 空会话时展示的建议提示词，点击回填输入框（不直接发送，给用户修改余地） */
const EMPTY_SUGGESTIONS = [
  '梳理这个项目的整体架构与模块职责',
  '检查代码里有哪些潜在 bug 和安全隐患',
  '给项目加一个实用的新功能',
  '跑一遍测试并修复失败项',
];

export default function ChatView({ conversationId, layout = 'default' }: ChatViewProps) {
  const { messages, isStreaming, setConversationId, clearMessages, loadMessages } = useChatStore();
  const messageListRef = useRef<HTMLDivElement>(null);
  // 项目名的唯一真源是 workspace store（localStorage 只用于启动时恢复上次项目）
  const projectName = useWorkspaceStore(s => s.workspace?.name || '');
  // 编排面板（计划/任务/子代理）挂在消息流末尾：它长高时也要触发跟随滚动
  const orchSize = useAgentStateStore(s => (s.plan ? 1 : 0) + s.todos.length + s.subagents.length);

  // 会话切换：
  //  · 同一条会话且消息已在内存（从文件标签切回来）→ 不动，避免打断流式/重复加载
  //  · 换了会话 → 从数据库加载该会话的消息（否则切换会话后画面停留在旧内容）
  //  · 没有会话 → 清空
  useEffect(() => {
    const store = useChatStore.getState();
    if (conversationId && store.conversationId === conversationId && store.messages.length > 0) {
      return;
    }
    // 编排状态（计划/待办/子代理）跟着会话走：切到另一个会话就清空展示，
    // 避免上一个会话的 plan 漏进新会话（主进程广播到达前先给空态）
    useAgentStateStore.getState().reset();
    setConversationId(conversationId || null);
    if (!conversationId) {
      clearMessages();
      return;
    }
    let cancelled = false;
    api.listMessages(conversationId)
      .then((rows) => {
        if (cancelled) return;
        loadMessages(rows.map(m => ({
          id: m.id,
          role: m.role as ChatMessage['role'],
          content: m.content,
          createdAt: m.createdAt,
          tokenCount: m.tokenCount,
          // 新版消息有结构化轨迹就按卡片还原；老消息字段为空，继续用纯文本 content
          segments: m.segmentsJson ? parseStored<any[]>(m.segmentsJson, []) : undefined,
          toolCalls: m.toolCallsJson ? parseStored<Record<string, any>>(m.toolCallsJson, {}) : undefined,
        })));
      })
      .catch((err) => {
        if (!cancelled) void message.error(`加载历史消息失败：${err?.message || '未知错误'}`);
      });
    return () => { cancelled = true; };
  }, [conversationId, setConversationId, clearMessages, loadMessages]);

  /* ---------- 智能滚动 ----------
     用户在底部附近（<120px）时跟随流式输出自动滚动；
     往上翻阅历史时不打断（旧实现每次内容变化都强拉到底，正在看历史会被拽回来）。
     距底超过阈值时显示「回到底部」浮动按钮。 */
  const atBottomRef = useRef(true);
  const forceScrollRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const handleChatScroll = useCallback(() => {
    const el = messageListRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 120;
    atBottomRef.current = near;
    setShowJump(!near);
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = messageListRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    atBottomRef.current = true;
    setShowJump(false);
  }, []);

  // 切换会话后必须回到最底部（loadMessages 会整体替换消息数组）
  useEffect(() => { forceScrollRef.current = true; }, [conversationId]);

  useEffect(() => {
    const last = messages[messages.length - 1];
    // 新的用户消息出现 → 无条件滚到底（用户主动发言意味着想看最新回复）
    const force = forceScrollRef.current || last?.role === 'user';
    forceScrollRef.current = false;
    if (!atBottomRef.current && !force) return;
    requestAnimationFrame(() => scrollToBottom(false));
  }, [messages.length, orchSize, isStreaming ? messages[messages.length - 1]?.content?.length : null, scrollToBottom]);

  /** 导出当前会话为 Markdown 文件 */
  const handleExport = () => {
    const msgs = useChatStore.getState().messages;
    if (!msgs.length) { void message.info('当前会话还没有内容'); return; }
    const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId);
    const title = conv?.title || '对话';
    const md = buildConversationMarkdown(title, msgs);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportFileName(title);
    a.click();
    URL.revokeObjectURL(url);
    void message.success('已导出 Markdown');
  };

  /** 编辑用户消息并重发：撤回该消息及其后的全部消息（内存 + 数据库），内容回填输入框 */
  const handleEditUser = async (msg: ChatMessage, index: number) => {
    if (isStreaming) return;
    const store = useChatStore.getState();
    if (store.messages[index]?.id !== msg.id) return;
    const removed = store.messages.slice(index);
    useChatStore.setState({ messages: store.messages.slice(0, index) });
    // 数据库逐条删除（失败静默：内存为准，重开该会话可能残留旧消息）
    await Promise.allSettled(removed.map((m) => api.deleteMessage(m.id).catch(() => {})));
    window.dispatchEvent(new CustomEvent('chat:prefill', { detail: msg.content }));
  };

  return (
    <div className={`chat-root ${layout === 'agent' && !messages.length ? 'is-agent-empty' : ''}`}>
      <div ref={messageListRef} className="chat-scroll g-scroll" onScroll={handleChatScroll}>
        {/* 空会话居中欢迎 */}
        {!messages.length && layout !== 'agent' && (
          <div className="chat-empty">
            <div className="chat-empty-mark">⌘</div>
            <div className="chat-empty-title">
              在{' '}
              <span className="chat-empty-project">{projectName || '当前目录'}</span>{' '}
              里想构建什么？
            </div>
            <div className="chat-empty-tips">
              {EMPTY_SUGGESTIONS.map((tip) => (
                <button
                  key={tip}
                  type="button"
                  className="chat-empty-tip"
                  onClick={() => window.dispatchEvent(new CustomEvent('chat:prefill', { detail: tip }))}
                >{tip}</button>
              ))}
            </div>
          </div>
        )}
        {!messages.length && layout === 'agent' && (
          <div className="chat-empty agent-cook">
            <div className="chat-empty-title">Let's cook</div>
          </div>
        )}
        <MessageList
          messages={messages}
          isStreaming={isStreaming}
          onPermissionRespond={respondPermission}
          onEditUser={(msg, index) => void handleEditUser(msg, index)}
          onRegenerate={async () => {
            if (isStreaming) return;
            const current = useChatStore.getState().messages;
            let end = current.length;
            while (end > 0 && current[end - 1].role === 'assistant') end -= 1;
            if (end === 0 || current[end - 1].role !== 'user') return;
            const dropped = current.slice(end);
            useChatStore.getState().stashRegenerate(dropped);
            useChatStore.setState({ messages: current.slice(0, end) });
            useChatStore.getState().requestRegenerate();
          }}
        />
        {/* 编排面板放在消息流末尾：跟着聊天滚动，而不是钉在顶部 */}
        <AgentOrchestrationPanel />
      </div>

      {/* 底部输入区 */}
      <div className="chat-composer-wrap">
        {/* 距底较远时浮出：绝对定位在输入区上沿右侧，不占布局空间 */}
        {showJump && (
          <button
            type="button"
            className="chat-jump-btn"
            onClick={() => scrollToBottom()}
            title="回到底部"
          >
            <ArrowDownOutlined />
            {isStreaming && <span className="chat-jump-dot" />}
          </button>
        )}
        <ComposerHeader onExport={handleExport} />
        <InputArea />
      </div>
    </div>
  );
}
