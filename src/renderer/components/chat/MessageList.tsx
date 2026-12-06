import React, { useState } from 'react';
import MessageBubble, { type ChatMessageView } from './MessageBubble';
import { ErrorBoundary } from '../ErrorBoundary';
import type { ChatMessage } from '../../stores/chat-store';

interface MessageListProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  onCopy?: (text: string) => void;
  onRegenerate?: (msg: ChatMessage) => void;
  /** 编辑用户消息并重发（上层负责截断消息与回填输入框） */
  onEditUser?: (msg: ChatMessage, index: number) => void;
  onPermissionRespond?: (id: string, d: 'allow' | 'deny', always?: boolean) => void;
}

/**
 * 一次最多渲染的消息条数。
 * 每条消息都是一块 Markdown + 可能的工具卡片，几千条时 DOM 会把渲染层拖死；
 * 超出的历史仍在数据库里，点「加载更早」按需展开，避免一次性渲染几千条。
 */
const MAX_RENDERED = 300;
const PAGE_SIZE = 300;

export function MessageList({
  messages,
  isStreaming,
  onCopy,
  onRegenerate,
  onEditUser,
  onPermissionRespond,
}: MessageListProps) {
  const [visibleCount, setVisibleCount] = useState(MAX_RENDERED);

  if (messages.length === 0) {
    return null;
  }

  const hidden = Math.max(0, messages.length - visibleCount);
  const visible = hidden > 0 ? messages.slice(hidden) : messages;

  const render = (msg: ChatMessage, index: number, isLast: boolean) => {
    // 系统消息：居中提示条
    if (msg.role === 'system') {
      return (
        <div key={msg.id} className="chat-system">
          {msg.content}
        </div>
      );
    }

    const view: ChatMessageView = {
      id: msg.id,
      role: msg.role,
      content: msg.content,
      thinking: msg.thinking,
      segments: msg.segments,
      toolCalls: msg.toolCalls,
      permission: msg.permission,
      images: msg.images,
      isError: msg.isError,
      errorMessage: msg.errorMessage,
      createdAt: msg.createdAt,
      streaming: (msg.isStreaming ?? false) || (isStreaming && isLast),
    };

    return (
      <ErrorBoundary key={msg.id} variant="inline">
        <MessageBubble
          message={view}
          onCopy={onCopy}
          onRegenerate={isLast ? () => onRegenerate?.(msg) : undefined}
          onEdit={msg.role === 'user' && !isStreaming && onEditUser ? (text) => onEditUser(msg, index) : undefined}
          onPermissionRespond={onPermissionRespond}
        />
      </ErrorBoundary>
    );
  };

  return (
    <div className="chat-list">
      {hidden > 0 && (
        <button
          type="button"
          className="g-chip chat-load-earlier"
          style={{ display: 'block', margin: '8px auto' }}
          onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
        >
          加载更早的 {Math.min(hidden, PAGE_SIZE)} 条消息（共 {hidden} 条未显示）
        </button>
      )}
      {visible.map((msg, i) => render(msg, hidden + i, i === visible.length - 1))}
    </div>
  );
}
