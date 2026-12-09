import React, { useCallback, useEffect, useState } from 'react';
import { Dropdown } from 'antd';
import { BorderOutlined, CloseOutlined, CodeOutlined, FolderOutlined, LogoutOutlined, MinusOutlined, PlusOutlined, RightOutlined, SettingOutlined, UserOutlined } from '@ant-design/icons';
import ChatView from '../components/chat/ChatView';
import { SettingsDrawer } from '../components/settings/SettingsDrawer';
import { useWorkspaceStore } from '../stores/workspace-store';
import { useConversationStore } from '../stores/conversation-store';
import { useChatStore } from '../stores/chat-store';
import { useSettingsStore } from '../stores/settings-store';
import { useAuthStore } from '../stores/auth-store';
import { openWorkspaceFolder } from './open-workspace';
import SideNav from '../components/workspace/SideNav';
import './agent-window.css';

const WORKSPACES_KEY = 'agent_workspaces';

function readSavedWorkspaces(): Array<{ path: string; name: string }> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(WORKSPACES_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((item) => item?.path) : [];
  } catch {
    return [];
  }
}

function rememberWorkspace(path: string) {
  if (!path) return;
  const name = path.split(/[\\/]/).pop() || path;
  const next = [{ path, name }, ...readSavedWorkspaces().filter((item) => item.path !== path)];
  window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(next));
}

async function loadFolder(folder: string) {
  if (!folder || !window.electronAPI?.workspace?.getFileTree) return;
  const current = useWorkspaceStore.getState().workspace?.path;
  if (current === folder) return;
  const result = await window.electronAPI.workspace.getFileTree(folder);
  if (!result?.success) return;
  useWorkspaceStore.getState().setWorkspace({
    path: folder,
    name: folder.split(/[\\/]/).pop() || folder,
    fileTree: result.fileTree || [],
  });
}

/** 独立 Agent 窗口，布局对齐 VS Code 的 Agents 窗口。 */
export function AgentWindow() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const conversations = useConversationStore((s) => s.conversations);
  const loadConversations = useConversationStore((s) => s.loadConversations);
  const [conversationId, setConversationId] = useState<string | undefined>();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [savedWorkspaces, setSavedWorkspaces] = useState(readSavedWorkspaces);
  const { settingsOpen, toggleSettings } = useSettingsStore();
  const { user, logout, openLogin } = useAuthStore();
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');

  const readPath = useCallback(() => {
    const query = window.location.hash.split('?')[1] || '';
    return new URLSearchParams(query).get('path') || '';
  }, []);

  useEffect(() => {
    const initial = readPath();
    if (initial) {
      rememberWorkspace(initial);
      setSavedWorkspaces(readSavedWorkspaces());
      loadFolder(initial).catch(() => {});
    }
    loadConversations().catch(() => {});
    const off = window.electronAPI?.onAgentWorkspace?.((folder) => {
      if (!folder) return;
      rememberWorkspace(folder);
      setSavedWorkspaces(readSavedWorkspaces());
      loadFolder(folder).catch(() => {});
    });
    return () => off?.();
  }, [readPath, loadConversations]);

  const startSession = () => {
    setConversationId(undefined);
    useChatStore.getState().setConversationId(null);
    useChatStore.getState().clearMessages();
  };

  const openWorkspaceGroup = (folder: string) => {
    startSession();
    if (folder) loadFolder(folder).catch(() => {});
  };

  const createWorkspace = async () => {
    await openWorkspaceFolder();
    const path = useWorkspaceStore.getState().workspace?.path;
    if (!path) return;
    rememberWorkspace(path);
    setSavedWorkspaces(readSavedWorkspaces());
    startSession();
  };

  const groups = new Map<string, typeof conversations>();
  for (const item of conversations) {
    const key = item.workspacePath || '';
    const list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }
  const currentPath = workspace?.path || '';
  const orderedKeys = [
    ...savedWorkspaces.map((item) => item.path),
    ...(currentPath ? [currentPath] : []),
    ...[...groups.keys()].filter((key) => key && key !== currentPath),
    ...(groups.has('') ? [''] : []),
  ].filter((key, index, all) => key !== undefined && all.indexOf(key) === index);

  return (
    <div className={`wb-shell agent-win ${isMac ? 'is-mac' : ''}`}>
      <header className="wb-title g-panel g-sheen">
        <div className="wb-title-brand"><img className="wb-title-logo" src="/logo.png" alt="" />Agent</div>
        <button type="button" className="g-chip" title="回到 IDE" onClick={() => window.electronAPI?.openIdeWindow?.(workspace?.path)}>
          <CodeOutlined />
          <span>IDE</span>
        </button>
        <span className="wb-command">{workspace?.name || '未打开项目'}</span>
        <div className="wb-title-actions">
          {!isMac && (
            <div className="wb-win">
              <button type="button" className="g-icon-btn" title="最小化" onClick={() => window.electronAPI.minimizeWindow()}><MinusOutlined /></button>
              <button type="button" className="g-icon-btn" title="最大化" onClick={() => window.electronAPI.maximizeWindow()}><BorderOutlined /></button>
              <button type="button" className="g-icon-btn wb-win-close" title="关闭" onClick={() => window.electronAPI.closeWindow()}><CloseOutlined /></button>
            </div>
          )}
        </div>
      </header>
      <div className="wb-body">
        <aside className="wb-side g-panel g-sheen agent-side">
          <div className="wb-side-title">
            <span>工作区</span>
            <button type="button" className="g-icon-btn" title="选择文件夹，创建工作区" onClick={createWorkspace}><PlusOutlined /></button>
          </div>
          {/* WorkBuddy 式入口：新建任务 / 定时任务 / 资料库 / 发现（大窗口弹出） */}
          <SideNav
            onNewTask={startSession}
            onConversationsChanged={() => void loadConversations()}
            showAssistant={false}
          />
          <div className="wb-side-body agent-sessions g-scroll">
            {orderedKeys.map((key) => {
              const items = groups.get(key) || [];
              const name = key ? key.split(/[\\/]/).pop() : '未归属工作区';
              return (
                <div key={key || 'none'} className="agent-group">
                  <div className={`agent-group-title ${key === currentPath ? 'on' : ''}`}>
                    <button
                      type="button"
                      className={`agent-caret ${collapsed[key] ? '' : 'open'}`}
                      title={collapsed[key] ? '展开' : '收起'}
                      onClick={() => setCollapsed((state) => ({ ...state, [key]: !state[key] }))}
                    >
                      <RightOutlined />
                    </button>
                    <button type="button" className="agent-group-name" onClick={() => openWorkspaceGroup(key)} title={key || '没有绑定工作区的会话'}>
                      <FolderOutlined />
                      <span>{name}</span>
                    </button>
                  </div>
                  {!collapsed[key] && items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`agent-session ${item.id === conversationId ? 'on' : ''}`}
                      onClick={() => {
                        setConversationId(item.id);
                        if (key) loadFolder(key).catch(() => {});
                      }}
                    >
                      {item.title || '未命名会话'}
                    </button>
                  ))}
                  {!collapsed[key] && !items.length && key === currentPath && <div className="agent-session-empty">这个工作区还没有会话</div>}
                </div>
              );
            })}
          </div>
          <div className="agent-side-foot">
            <button type="button" className="g-icon-btn" title="设置" onClick={toggleSettings}><SettingOutlined /></button>
            <Dropdown
              trigger={['click']}
              placement="topRight"
              menu={{
                items: user
                  ? [{ key: 'logout', icon: <LogoutOutlined />, danger: true, label: '退出登录', onClick: logout }]
                  : [{ key: 'login', icon: <UserOutlined />, label: '登录账户', onClick: openLogin }],
              }}
            >
              <button type="button" className="g-icon-btn" title={user?.username || '账户'}><UserOutlined /></button>
            </Dropdown>
          </div>
        </aside>
        <section className="wb-main">
          <ChatView conversationId={conversationId} layout="agent" />
        </section>
      </div>
      <SettingsDrawer open={settingsOpen} onClose={() => { if (settingsOpen) toggleSettings(); }} />
    </div>
  );
}
