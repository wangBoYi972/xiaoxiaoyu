import React, { useEffect, useState } from 'react';
import { useWorkspaceStore } from '../stores/workspace-store';
import { useChatStore } from '../stores/chat-store';
import ChatView from '../components/chat/ChatView';
import { AgentPill } from './AgentPill';

/**
 * 对话页：VS Code 辅助栏里的 Chat，在这里占一整页。
 * 和编辑器页共用同一个 Agent 会话（chat store + AgentRunner）。
 * 切到文件标签时，这里仍停在上一次打开的对话，不会被编辑器抢走焦点。
 */
export function ChatPage() {
  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const updateTab = useWorkspaceStore((s) => s.updateTab);
  const storeConversationId = useChatStore((s) => s.conversationId);
  const [chatTabId, setChatTabId] = useState<string | null>(null);

  useEffect(() => {
    const current = tabs.find((tab) => tab.id === activeTabId);
    if (current?.type === 'chat') setChatTabId(current.id);
  }, [activeTabId, tabs]);

  const chatTab = tabs.find((tab) => tab.id === chatTabId && tab.type === 'chat')
    ?? tabs.find((tab) => tab.type === 'chat' && tab.pinned)
    ?? [...tabs].reverse().find((tab) => tab.type === 'chat');

  useEffect(() => {
    if (chatTab && !chatTab.conversationId && storeConversationId) {
      updateTab(chatTab.id, { conversationId: storeConversationId });
    }
  }, [chatTab, storeConversationId, updateTab]);

  const conversationId = chatTab
    ? (chatTab.conversationId ?? storeConversationId ?? undefined)
    : (storeConversationId ?? undefined);

  return (
    <section className="wb-page wb-chat g-panel g-sheen" aria-label="对话">
      <div className="wb-page-head">
        <span className="wb-page-title">对话</span>
        <span className="wb-page-hint">与编辑器共用 Agent</span>
        <AgentPill />
      </div>
      <div className="wb-page-body">
        <ChatView conversationId={conversationId || undefined} />
      </div>
    </section>
  );
}
