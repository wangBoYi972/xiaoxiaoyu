import React, { useEffect, useRef } from 'react';
import { message } from 'antd';
import api from '../../../api';
import { useChatStore, type ChatMessage } from '../../stores/chat-store';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { respondPermission } from '../../agent-bridge';
import { MessageList } from './MessageList';
import { InputArea } from './InputArea';
import { ComposerHeader } from './ComposerHeader';
import { AgentOrchestrationPanel } from './AgentOrchestrationPanel';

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

export default function ChatView({ conversationId, layout = 'default' }: ChatViewProps) {
  const { messages, isStreaming, setConversationId, clearMessages, loadMessages } = useChatStore();
  const messageListRef = useRef<HTMLDivElement>(null);
  // 项目名的唯一真源是 workspace store（localStorage 只用于启动时恢复上次项目）
  const projectName = useWorkspaceStore(s => s.workspace?.name || '');

  // 会话切换：
  //  · 同一条会话且消息已在内存（从文件标签切回来）→ 不动，避免打断流式/重复加载
  //  · 换了会话 → 从数据库加载该会话的消息（否则切换会话后画面停留在旧内容）
  //  · 没有会话 → 清空
  useEffect(() => {
    const store = useChatStore.getState();
    if (conversationId && store.conversationId === conversationId && store.messages.length > 0) {
      return;
    }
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

  useEffect(() => {
    if (messageListRef.current) {
      requestAnimationFrame(() => {
        if (messageListRef.current) {
          messageListRef.current.scrollTop = messageListRef.current.scrollHeight;
        }
      });
    }
  }, [messages.length, isStreaming ? messages[messages.length - 1]?.content?.length : null]);

  return (
    <div className={`chat-root ${layout === 'agent' && !messages.length ? 'is-agent-empty' : ''}`}>
      <div ref={messageListRef} className="chat-scroll g-scroll">
        <AgentOrchestrationPanel />
        {/* 空会话居中欢迎 */}
        {!messages.length && layout !== 'agent' && (
          <div className="chat-empty">
            <div className="chat-empty-mark">⌘</div>
            <div className="chat-empty-title">
              在{' '}
              <span className="chat-empty-project">{projectName || '当前目录'}</span>{' '}
              里想构建什么？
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
      </div>

      {/* 底部输入区 */}
      <div className="chat-composer-wrap">
        <ComposerHeader />
        <InputArea />
      </div>
    </div>
  );
}
