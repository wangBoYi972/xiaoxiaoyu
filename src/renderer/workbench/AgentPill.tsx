import React from 'react';
import { useChatStore } from '../stores/chat-store';

/**
 * 编辑器页和对话页共用的 Agent 状态。
 * 两边读同一份 chat store，所以工具调用和流式输出会同时反映在两个页面上。
 */
export function AgentPill() {
  const isStreaming = useChatStore((s) => s.isStreaming);
  const liveTool = useChatStore((s) => {
    for (let i = s.messages.length - 1; i >= 0; i -= 1) {
      const calls = Object.values(s.messages[i].toolCalls || {});
      const running = calls.find((call) => call.status === 'running' || call.status === 'pending');
      if (running) return running.name;
    }
    return '';
  });

  const live = isStreaming || !!liveTool;
  const label = liveTool ? `Agent · ${liveTool}` : isStreaming ? 'Agent · 生成中' : 'Agent';

  return (
    <span className={`wb-agent-pill ${live ? 'is-live' : ''}`} title="此页面已接入同一个 Agent">
      <i />
      {label}
    </span>
  );
}
