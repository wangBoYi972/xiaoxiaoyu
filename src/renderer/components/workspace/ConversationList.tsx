import React, { useEffect, useState } from 'react';
import { Button, Input, Dropdown } from 'antd';
import {
  PlusOutlined,
  FolderOpenOutlined,
  DeleteOutlined,
  SearchOutlined,
  MoreOutlined,
  ClockCircleOutlined,
  PushpinOutlined,
  EditOutlined,
  FileSearchOutlined,
  RobotOutlined,
  BookOutlined,
  AppstoreOutlined,
  MessageOutlined,
} from '@ant-design/icons';
import { useConversationStore, Conversation } from '../../stores/conversation-store';
import { useWorkspaceStore, tabId } from '../../stores/workspace-store';
import { useModelStore } from '../../stores/model-store';
import ScheduledTasksPanel from './ScheduledTasksPanel';
import DiscoverPanel from './DiscoverPanel';
import LibraryPanel from './LibraryPanel';

const SHOW_MORE_COUNT = 5;

/** 会话按时间分组（WorkBuddy 式：今天 / 昨天 / 近 7 天 / 近 30 天 / 更早） */
function timeGroupKey(ts: number | undefined): string {
  if (!ts) return '更早';
  const d = new Date(ts * 1000);
  const now = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.floor((startOfDay(now) - startOfDay(d)) / 86400000);
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays <= 7) return '近 7 天';
  if (diffDays <= 30) return '近 30 天';
  return '更早';
}
const GROUP_ORDER = ['今天', '昨天', '近 7 天', '近 30 天', '更早'];

interface MessageHit {
  id: string; conversationId: string; conversationTitle: string; role: string; snippet: string; createdAt: number;
}

const ConversationList: React.FC = () => {
  const { conversations, loadConversations, deleteConversation, renameConversation, togglePin, setActive } = useConversationStore();
  const { activeProviderId, activeModelId } = useModelStore();
  const { addTab, setWorkspace } = useWorkspaceStore();
  // 项目名的唯一真源是 workspace store（与顶部标签 / 输入区 chips 同步）
  const projectName = useWorkspaceStore(s => s.workspace?.name || '');
  const api = (window as any).electronAPI;
  const [searchText, setSearchText] = useState('');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  // 关键词 ≥2 字时搜消息内容（标题过滤走本地，内容搜索走数据库）
  const [messageHits, setMessageHits] = useState<MessageHit[]>([]);
  const [searching, setSearching] = useState(false);
  /** 侧栏视图：会话列表 / 定时任务（WorkBuddy 式入口） */
  const [sideMode, setSideMode] = useState<'chats' | 'tasks' | 'discover' | 'library'>('chats');

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    const q = searchText.trim();
    if (q.length < 2 || !api?.searchMessages) { setMessageHits([]); setSearching(false); return; }
    setSearching(true);
    const timer = window.setTimeout(() => {
      api.searchMessages(q, undefined, 20).then((hits: MessageHit[]) => {
        setMessageHits(Array.isArray(hits) ? hits : []);
        setSearching(false);
      }).catch(() => { setMessageHits([]); setSearching(false); });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const filtered = conversations.filter(conv =>
    conv.title.toLowerCase().includes(searchText.toLowerCase())
  );
  const visible = showAll ? filtered : filtered.slice(0, SHOW_MORE_COUNT);

  // 无搜索时按时间分组展示（置顶组永远在最上面）；搜索时保持平铺便于扫读
  const grouped: Array<{ key: string; items: Conversation[] }> = (() => {
    const pinned = filtered.filter((c) => c.isPinned);
    const rest = filtered.filter((c) => !c.isPinned);
    const map = new Map<string, Conversation[]>();
    for (const conv of rest) {
      const key = timeGroupKey(conv.updatedAt || conv.createdAt);
      const arr = map.get(key) || [];
      arr.push(conv);
      map.set(key, arr);
    }
    const groups: Array<{ key: string; items: Conversation[] }> = [];
    if (pinned.length) groups.push({ key: '置顶', items: pinned });
    for (const key of GROUP_ORDER) {
      const items = map.get(key);
      if (items?.length) groups.push({ key, items });
    }
    return groups;
  })();

  /** 单个会话条目（平铺与分组两种模式共用同一套渲染） */
  const renderConvItem = (conv: Conversation) => (
    <div
      key={conv.id}
      style={{
        padding: '8px 10px',
        borderRadius: 8,
        cursor: 'pointer',
        background: hoveredId === conv.id ? 'var(--g-hover)' : 'transparent',
        transition: 'background 0.12s',
        position: 'relative',
      }}
      onMouseEnter={() => setHoveredId(conv.id)}
      onMouseLeave={() => setHoveredId(null)}
      onClick={() => openChat(conv)}
    >
      {editingId === conv.id ? (
        <Input
          size="small"
          defaultValue={conv.title}
          autoFocus
          style={{ background: 'var(--g-panel-light)', border: '1px solid var(--g-stroke)', color: 'var(--text-primary)', fontSize: 12 }}
          onChange={(e) => setEditingTitle(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleRename(conv.id);
            if (e.key === 'Escape') setEditingId(null);
          }}
        />
      ) : (
        <>
          <div style={{
            fontSize: 13,
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            paddingRight: 36,
          }}>
            {conv.isPinned && <PushpinOutlined style={{ fontSize: 11, color: 'var(--primary, #4f7cff)', marginRight: 4, transform: 'rotate(-45deg)' }} />}
            {conv.title || '未命名'}
          </div>
          <div style={{
            fontSize: 11,
            color: 'var(--text-quaternary)',
            marginTop: 2,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
          }}>
            <ClockCircleOutlined style={{ fontSize: 10 }} />
            {new Date((conv.updatedAt || conv.createdAt) * 1000).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}
            {typeof conv.messageCount === 'number' && conv.messageCount > 0 && ` · ${conv.messageCount} 条`}
          </div>
        </>
      )}

      {hoveredId === conv.id && editingId !== conv.id && (
        <div style={{ position: 'absolute', right: 6, top: 8 }} onClick={(e) => e.stopPropagation()}>
          <Dropdown menu={convMenu(conv)} trigger={['click']} placement="bottomRight">
            <Button
              type="text"
              size="small"
              icon={<MoreOutlined />}
              style={{ color: '#6b7280' }}
            />
          </Dropdown>
        </div>
      )}
    </div>
  );

  /** 会话上下文跟随（WorkBuddy 式）：恢复该会话绑定的项目目录 */
  const restoreWorkspace = async (conv: Conversation) => {
    const target = conv.workspacePath;
    if (!target) return;
    const ws = useWorkspaceStore.getState();
    if (ws.workspace?.path === target) return;
    try {
      const result = await api.workspace?.getFileTree?.(target);
      if (result?.success && Array.isArray(result.fileTree)) {
        // 走 setWorkspace：文件树 / 常驻对话标签 / 输入区 chips 一起切过去
        useWorkspaceStore.getState().setWorkspace({
          name: target.split(/[\\/]/).filter(Boolean).pop() || target,
          path: target,
          fileTree: result.fileTree,
        });
      }
    } catch { /* 目录已不存在或未授权时静默跳过，不阻断打开会话 */ }
  };

  /** 会话上下文跟随：恢复该会话当时使用的供应商与模型 */
  const restoreModel = (conv: Conversation) => {
    if (!conv.providerId || !conv.modelId) return;
    const ms = useModelStore.getState();
    if (ms.activeProviderId === conv.providerId && ms.activeModelId === conv.modelId) return;
    const provider = ms.providers.find((p) => p.id === conv.providerId);
    if (!provider || (!provider.enabled && provider.id !== 'ollama')) return;
    ms.setActiveProvider(conv.providerId);
    ms.setActiveModel(conv.modelId);
  };

  const openChat = async (conv: Conversation) => {
    // 先切目录（不同项目会重建标签页），再打开该会话的标签，避免标签被清掉
    let switchedProject = false;
    const wsBefore = useWorkspaceStore.getState();
    if (conv.workspacePath && wsBefore.workspace?.path !== conv.workspacePath) {
      await restoreWorkspace(conv);
      switchedProject = useWorkspaceStore.getState().workspace?.path === conv.workspacePath;
    }
    addTab({
      id: tabId(),
      type: 'chat',
      title: conv.title || '对话',
      conversationId: conv.id,
    });
    // 切项目时 setWorkspace 会附赠一个空的常驻「对话」标签：既然用户明确打开了旧会话，把它收掉
    if (switchedProject) {
      const wsNow = useWorkspaceStore.getState();
      const emptyChat = wsNow.tabs.find((t) => t.type === 'chat' && !t.conversationId && t.id !== wsNow.activeTabId);
      if (emptyChat) wsNow.removeTab(emptyChat.id);
    }
    setActive(conv.id);
    restoreModel(conv);
  };

  const handleNewChat = () => {
    // 复用"空会话"策略：直接开一个无 conversationId 的标签页，
    // 首次发送时由 InputArea 自动创建会话
    addTab({
      id: tabId(),
      type: 'chat',
      title: '新会话',
      conversationId: '',
    });
  };

  const handleDelete = async (convId: string) => {
    try {
      await deleteConversation(convId);
      // 该会话若开着标签页，一并关掉，避免留下死会话
      const ws = useWorkspaceStore.getState();
      ws.tabs
        .filter((t) => t.type === 'chat' && t.conversationId === convId)
        .forEach((t) => ws.removeTab(t.id));
      loadConversations();
    } catch {}
  };

  const handleRename = async (convId: string) => {
    if (editingTitle.trim()) {
      try {
        await renameConversation(convId, editingTitle.trim());
        loadConversations();
      } catch {}
    }
    setEditingId(null);
  };

  const handleTogglePin = async (conv: Conversation) => {
    try { await togglePin(conv.id, !conv.isPinned); } catch {}
  };

  /** 会话条目的操作菜单：置顶 / 重命名 / 删除 */
  const convMenu = (conv: Conversation) => ({
    items: [
      { key: 'pin', icon: <PushpinOutlined />, label: conv.isPinned ? '取消置顶' : '置顶' },
      { key: 'rename', icon: <EditOutlined />, label: '重命名' },
      { type: 'divider' as const },
      { key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true },
    ],
    onClick: (info: { key: string; domEvent: { stopPropagation: () => void } }) => {
      info.domEvent.stopPropagation();
      if (info.key === 'pin') void handleTogglePin(conv);
      else if (info.key === 'rename') { setEditingId(conv.id); setEditingTitle(conv.title || ''); }
      else if (info.key === 'delete') void handleDelete(conv.id);
    },
  });

  return (
    <div style={{
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      background: 'transparent',
    }}>
      {/* WorkBuddy 式侧边栏入口：新建任务 / 助理 / 定时任务 / 资料库 / 发现 */}
      <div className="wb-nav-entries">
        <button type="button" className="wb-nav-entry primary" onClick={handleNewChat}>
          <span className="wb-nav-entry-icon"><PlusOutlined /></span>
          <span>新建任务</span>
        </button>
        <button
          type="button"
          className="wb-nav-entry"
          title="在新的独立窗口打开 Agent 助理"
          onClick={() => void window.electronAPI?.openAgentWindow?.(useWorkspaceStore.getState().workspace?.path)}
        >
          <span className="wb-nav-entry-icon"><RobotOutlined /></span>
          <span>助理</span>
          <span className="wb-nav-beta">BETA</span>
        </button>
        <button
          type="button"
          className={`wb-nav-entry ${sideMode === 'tasks' ? 'active' : ''}`}
          onClick={() => setSideMode(sideMode === 'tasks' ? 'chats' : 'tasks')}
        >
          <span className="wb-nav-entry-icon"><ClockCircleOutlined /></span>
          <span>定时任务</span>
        </button>
        <button
          type="button"
          className={`wb-nav-entry ${sideMode === 'library' ? 'active' : ''}`}
          onClick={() => setSideMode(sideMode === 'library' ? 'chats' : 'library')}
        >
          <span className="wb-nav-entry-icon"><BookOutlined /></span>
          <span>资料库</span>
        </button>
        <button
          type="button"
          className={`wb-nav-entry ${sideMode === 'discover' ? 'active' : ''}`}
          onClick={() => setSideMode(sideMode === 'discover' ? 'chats' : 'discover')}
        >
          <span className="wb-nav-entry-icon"><AppstoreOutlined /></span>
          <span>发现</span>
        </button>
      </div>

      {/* 定时任务 / 发现面板：与会话列表互斥显示 */}
      {sideMode === 'tasks' ? (
        <ScheduledTasksPanel onConversationsChanged={loadConversations} />
      ) : sideMode === 'discover' ? (
        <DiscoverPanel />
      ) : sideMode === 'library' ? (
        <LibraryPanel />
      ) : (
        <>
      {/* 顶部：搜索 + 新建 */}
      <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--g-stroke)' }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <Input
            prefix={<SearchOutlined style={{ color: 'var(--text-quaternary)' }} />}
            placeholder="搜索会话"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            size="small"
            style={{
              flex: 1,
              background: 'var(--g-panel-light)',
              border: '1px solid var(--g-stroke)',
              color: 'var(--text-secondary)',
            }}
          />
          <Button
            type="text"
            icon={<PlusOutlined />}
            onClick={handleNewChat}
            style={{ color: 'var(--text-tertiary)' }}
          />
        </div>
      </div>

      {/* 工作区（项目）绑定 */}
      <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--g-stroke)' }}>
        <div style={{ fontSize: 11, color: 'var(--text-quaternary)', marginBottom: 4 }}>项目目录</div>
        <div
          onClick={async () => {
            try {
              const result = await api.workspace.open();
              // IPC 返回 { success, workspace } 包装对象，必须解包 workspace，
              // 否则把包装对象整个塞进 store，fileTree 变 undefined 渲染即崩（t is not iterable）
              if (result?.success && result.workspace) {
                // 走 workspace store：文件树 / 顶部标签 / 输入区 chips 一起更新
                setWorkspace(result.workspace);
                loadConversations();
              }
            } catch {}
          }}
          style={{
            fontSize: 12,
            color: projectName ? 'var(--text-secondary)' : 'var(--text-quaternary)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            cursor: 'pointer',
            padding: '4px 8px',
            borderRadius: 6,
            background: 'var(--g-panel-light)',
            border: '1px solid var(--g-stroke)',
          }}
        >
          <FolderOpenOutlined style={{ fontSize: 12 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {projectName || '选择目录（可选，供 AI 操作代码）'}
          </span>
        </div>
      </div>

      {/* 会话列表 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '8px' }}>
        <div style={{ fontSize: 11, color: 'var(--text-quaternary)', padding: '4px 8px 6px' }}>
          最近会话
        </div>
        {searchText.trim() ? (
          /* 搜索模式：标题匹配平铺 + 消息内容命中 */
          <>
            {visible.length === 0 && (
              <div style={{
                textAlign: 'center',
                padding: '24px 16px',
                color: 'var(--text-quaternary)',
                fontSize: 12,
              }}>
                没有找到匹配的会话
              </div>
            )}
            {visible.map(renderConvItem)}
            {filtered.length > SHOW_MORE_COUNT && !showAll && (
              <Button
                type="link"
                size="small"
                block
                onClick={() => setShowAll(true)}
                style={{ color: '#6b7280', justifyContent: 'center', marginTop: 4 }}
              >
                显示更多
              </Button>
            )}
          </>
        ) : grouped.length === 0 ? (
          <div style={{
            textAlign: 'center',
            padding: '24px 16px',
            color: 'var(--text-quaternary)',
            fontSize: 12,
          }}>
            还没有会话，点击上方 ＋ 开始
          </div>
        ) : (
          /* 时间分组模式：置顶 / 今天 / 昨天 / 近 7 天 / 近 30 天 / 更早 */
          grouped.map((group) => (
            <div key={group.key}>
              <div style={{ fontSize: 11, color: 'var(--text-quaternary)', padding: '6px 8px 4px' }}>
                {group.key}
              </div>
              {group.items.map(renderConvItem)}
            </div>
          ))
        )}

        {/* 消息内容搜索结果（关键词 ≥2 字时出现） */}
        {searchText.trim().length >= 2 && (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 11, color: 'var(--text-quaternary)', padding: '4px 8px 6px' }}>
              消息内容{searching ? ' · 搜索中…' : ` · ${messageHits.length} 条结果`}
            </div>
            {!searching && messageHits.length === 0 && (
              <div style={{ textAlign: 'center', padding: '12px 16px', color: 'var(--text-quaternary)', fontSize: 12 }}>
                没有匹配的消息
              </div>
            )}
            {messageHits.map((hit) => (
              <div
                key={hit.id}
                onClick={() => openChat({ id: hit.conversationId, title: hit.conversationTitle } as Conversation)}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  cursor: 'pointer',
                  background: hoveredId === hit.id ? 'var(--g-hover)' : 'transparent',
                  transition: 'background 0.12s',
                }}
                onMouseEnter={() => setHoveredId(hit.id)}
                onMouseLeave={() => setHoveredId(null)}
              >
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 4, marginBottom: 2, overflow: 'hidden', whiteSpace: 'nowrap' }}>
                  <FileSearchOutlined style={{ fontSize: 10, flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{hit.conversationTitle || '未命名会话'}</span>
                </div>
                <div style={{
                  fontSize: 11,
                  color: 'var(--text-quaternary)',
                  overflow: 'hidden',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  wordBreak: 'break-all',
                }}>
                  {hit.role === 'assistant' ? 'AI：' : ''}{hit.snippet}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
};

export default ConversationList;
