import React, { useState } from 'react';
import MessageBubble, { type ChatMessageView } from './MessageBubble';
import { ErrorBoundary } from '../ErrorBoundary';
import type { ChatMessage } from '../../stores/chat-store';

interface MessageListProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  /** 会话内搜索当前命中的消息 id（高亮显示） */
  activeMsgId?: string;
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

/** 消息时间戳（秒级，兼容毫秒）转 0 点日期，用于跨天分组 */
const dayKey = (ts: number): string => {
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/** 分隔条文案：今天 / 昨天 / 12月5日（跨年带年份） */
const dayLabel = (ts: number): string => {
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  const now = new Date();
  const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  const yearPart = d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}年` : '';
  return `${yearPart}${d.getMonth() + 1}月${d.getDate()}日`;
};

export function MessageList({
  messages,
  isStreaming,
  activeMsgId,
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
      tokenCount: msg.tokenCount,
      streaming: (msg.isStreaming ?? false) || (isStreaming && isLast),
      isLast,
      isSearchHit: activeMsgId === msg.id,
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
      {visible.map((msg, i) => {
        // 跨天时插入日期分隔条（WorkBuddy 式时间线）
        const prev = i > 0 ? visible[i - 1] : undefined;
        const showDivider = !prev || dayKey(prev.createdAt) !== dayKey(msg.createdAt);
        return (
          <React.Fragment key={msg.id}>
            {showDivider && (
              <div className="chat-day-divider">
                <span>{dayLabel(msg.createdAt)}</span>
              </div>
            )}
            {render(msg, hidden + i, i === visible.length - 1)}
          </React.Fragment>
        );
      })}
    </div>
  );
}
