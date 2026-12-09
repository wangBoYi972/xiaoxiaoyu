import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Dropdown } from 'antd';
import {
  BorderOutlined,
  CloseOutlined,
  CodeOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  GlobalOutlined,
  LayoutOutlined,
  LogoutOutlined,
  MessageOutlined,
  MinusOutlined,
  SearchOutlined,
  SettingOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useWorkspaceStore, tabId } from '../stores/workspace-store';
import { useSettingsStore } from '../stores/settings-store';
import { useAuthStore } from '../stores/auth-store';
import { useModelStore } from '../stores/model-store';
import { useConversationStore } from '../stores/conversation-store';
import api from '../../api';
import FileTree from '../components/workspace/FileTree';
import ConversationList from '../components/workspace/ConversationList';
import { SettingsDrawer } from '../components/settings/SettingsDrawer';
import { EditorPage } from './EditorPage';
import { closeWorkspaceFolder, openWorkspaceFolder } from './open-workspace';
import { QuickOpen, type QuickCommand } from './QuickOpen';
import './workbench.css';
import '../workbench.css';

const TerminalView = React.lazy(() => import('../components/workspace/TerminalView'));
const BrowserView = React.lazy(() => import('../components/workspace/BrowserView'));
const GitPanel = React.lazy(() => import('../components/workspace/GitPanel'));
const SearchPanel = React.lazy(() => import('../components/workspace/SearchPanel'));

type SideView = 'explorer' | 'chat' | 'search';
type PanelTab = 'terminal' | 'browser' | 'git';

/**
 * VS Code workbench 的分区，对应 src/vs/workbench 里的 part：
 *   titlebar / activitybar / sidebar / editor / auxiliary(对话+Agent) / panel / statusbar
 * 编辑器页和对话页同时在场，并共用同一个 Agent。
 */
export function Workbench() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const isLoading = useWorkspaceStore((s) => s.isLoadingWorkspace);
  const setWorkspace = useWorkspaceStore((s) => s.setWorkspace);
  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const { settingsOpen, toggleSettings } = useSettingsStore();
  const themeMode = useSettingsStore((s) => s.theme);
  const { user, logout, openLogin } = useAuthStore();
  const activeModelId = useModelStore((s) => s.activeModelId);
  const availableModels = useModelStore((s) => s.availableModels);

  const [sideView, setSideView] = useState<SideView>('explorer');
  const [sideOpen, setSideOpen] = useState(true);
  const [sideWidth, setSideWidth] = useState(260);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<PanelTab>('terminal');
  const [panelHeight, setPanelHeight] = useState(240);
  const [dragOver, setDragOver] = useState(false);
  /** 快速打开 / 命令面板 */
  const [quickOpen, setQuickOpen] = useState<{ open: boolean; mode: 'files' | 'commands' }>({ open: false, mode: 'files' });
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true,
  );

  const bodyRef = useRef<HTMLDivElement>(null);
  const editorsRef = useRef<HTMLDivElement>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
  const isElectron = !!window.electronAPI;
  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemDark);
  const modelLabel = availableModels.find((model) => model.id === activeModelId)?.displayName || activeModelId || '未选择模型';

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener('change', onChange);
    return () => {
      mq.removeEventListener('change', onChange);
    };
  }, []);

  // 「发送给 Agent」等跨组件联动：切到对话侧栏
  useEffect(() => {
    const onFocusChat = () => selectSide('chat');
    window.addEventListener('wb:focus-chat', onFocusChat);
    return () => window.removeEventListener('wb:focus-chat', onFocusChat);
  }, [sideOpen, sideView]);

  // 定时任务完成通知被点击 → 打开结果会话标签（与侧栏当前视图无关）
  useEffect(() => {
    const onOpenResult = (event: Event) => {
      const convId = (event as CustomEvent<string>).detail;
      if (!convId) return;
      const conv = useConversationStore.getState().conversations.find((c) => c.id === convId);
      const store = useWorkspaceStore.getState();
      store.addTab({ id: tabId(), type: 'chat', title: conv?.title || '定时任务', conversationId: convId });
      useConversationStore.getState().setActive(convId);
      void useConversationStore.getState().loadConversations();
    };
    window.addEventListener('task:open-result', onOpenResult);
    return () => window.removeEventListener('task:open-result', onOpenResult);
  }, []);

  useEffect(() => {
    if (!workspace || !window.electronAPI?.workspace?.onFileChange) return;
    let refreshTimer: number | undefined;
    const unsubscribe = window.electronAPI.workspace.onFileChange(() => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(async () => {
        try {
          const result = await window.electronAPI.workspace.refresh(workspace.path);
          if (result?.success && result.fileTree) useWorkspaceStore.getState().updateFileTree(result.fileTree);
        } catch { /* 监听只做增强 */ }
      }, 220);
    });
    return () => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      unsubscribe?.();
    };
  }, [workspace?.path]);

  useEffect(() => {
    const saved = localStorage.getItem('codex_active_project');
    if (!saved || workspace) return;
    if (!/^([A-Za-z]:|\\|\/)/.test(saved)) return;
    window.electronAPI?.workspace?.getFileTree?.(saved).then((res) => {
      if (res?.success) {
        setWorkspace({
          path: saved,
          name: saved.split(/[\\/]/).pop() || saved,
          fileTree: res.fileTree || [],
        });
        // WorkBuddy 式「继续上次对话」：启动后恢复该项目最近打开的会话标签
        try {
          const last = JSON.parse(localStorage.getItem('codex_last_conversation') || 'null') as
            { path?: string; convId?: string } | null;
          if (last?.path === saved && last?.convId) {
            void (async () => {
              const convId = last.convId;
              if (!convId) return;
              const convs = await api.listConversations();
              if (!convs.some((c) => c.id === convId)) return;
              const w = useWorkspaceStore.getState();
              w.addTab({ id: tabId(), type: 'chat', title: '对话', conversationId: convId });
              useConversationStore.getState().setActive(convId);
              // 收掉 setWorkspace 附赠的空「对话」标签
              const empty2 = useWorkspaceStore.getState().tabs.find(
                (t) => t.type === 'chat' && !t.conversationId
              );
              if (empty2) useWorkspaceStore.getState().removeTab(empty2.id);
            })().catch(() => {});
          }
        } catch { /* 恢复失败不阻断启动 */ }
      }
    }).catch(() => {});
  }, [setWorkspace, workspace]);

  useEffect(() => {
    return window.electronAPI?.onIdeWorkspace?.((folder) => {
      if (!folder || useWorkspaceStore.getState().workspace?.path === folder) return;
      window.electronAPI.workspace.getFileTree(folder).then((res) => {
        if (!res?.success) return;
        useWorkspaceStore.getState().setWorkspace({
          path: folder,
          name: folder.split(/[\\/]/).pop() || folder,
          fileTree: res.fileTree || [],
        });
      }).catch(() => {});
    });
  }, []);

  useEffect(() => {
    const active = tabs.find((tab) => tab.id === activeTabId);
    if (active?.type === 'terminal') {
      setPanelOpen(true);
      setPanelTab('terminal');
    }
  }, [activeTabId, tabs]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const meta = event.ctrlKey || event.metaKey;
      if (meta && event.key.toLowerCase() === 'b' && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setSideOpen((open) => !open);
      } else if (meta && event.key === '`' ) {
        event.preventDefault();
        setPanelTab('terminal');
        setPanelOpen((open) => !open);
      } else if (meta && event.key.toLowerCase() === 'j' && !event.shiftKey) {
        event.preventDefault();
        setPanelOpen((open) => !open);
      } else if (meta && event.key.toLowerCase() === 'p' && !event.shiftKey) {
        // Ctrl+P 快速打开文件（浏览器打印冲突已在 Electron 内不存在）
        event.preventDefault();
        setQuickOpen({ open: true, mode: 'files' });
      } else if (meta && event.shiftKey && event.key.toLowerCase() === 'p') {
        // Ctrl+Shift+P 命令面板
        event.preventDefault();
        setQuickOpen({ open: true, mode: 'commands' });
      } else if (meta && event.shiftKey && event.key.toLowerCase() === 'f') {
        // Ctrl+Shift+F 全局搜索侧栏
        event.preventDefault();
        setSideView('search');
        setSideOpen(true);
      } else if (meta && event.shiftKey && event.key.toLowerCase() === 't') {
        // Ctrl+Shift+T 重新打开最近关闭的文件标签
        event.preventDefault();
        void useWorkspaceStore.getState().reopenClosedTab();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---------- 拖放：文件夹 → 打开工作区；文件 → 编辑器打开 ---------- */
  const openDroppedFile = async (fullPath: string) => {
    const ws = useWorkspaceStore.getState().workspace;
    if (!ws) return;
    // webkitGetAsEntry 的 fullPath 以 / 开头（相对根），拼接工作区路径
    // Windows 混合分隔符 Electron/Node 均可解析
    const abs = `${ws.path.replace(/[\\/]+$/, '')}${fullPath}`;
    try {
      const result = await window.electronAPI.file.readText(abs);
      if (!result.success) return;
      const name = abs.split(/[\\/]/).pop() || abs;
      const store = useWorkspaceStore.getState();
      const existing = store.tabs.find((t) => t.type === 'file' && t.filePath === abs);
      if (existing) {
        store.setActiveTab(existing.id);
      } else {
        store.addTab({ id: tabId(), type: 'file', title: name, filePath: abs, content: result.content || '' });
      }
    } catch { /* 非文本文件或读取失败静默 */ }
  };

  useEffect(() => {
    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      setDragOver(false);
      const entries: Array<FileSystemEntry | null> = [];
      for (const item of Array.from(event.dataTransfer?.items || [])) {
        if (item.kind === 'file') entries.push(item.webkitGetAsEntry?.() ?? null);
      }
      const files = entries.filter((e): e is FileSystemEntry => !!e && e.isFile);
      const hasDir = entries.some((e) => e?.isDirectory);
      if (hasDir) {
        // 只要混有文件夹就维持旧行为：打开工作区
        openWorkspaceFolder();
      } else {
        for (const file of files) void openDroppedFile(file.fullPath);
      }
    };
    const onOver = (event: DragEvent) => {
      event.preventDefault();
      setDragOver(true);
    };
    const onLeave = () => setDragOver(false);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    return () => {
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
    };
  }, []);

  const startSideResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const start = sideWidth;
    const onMove = (move: PointerEvent) => {
      setSideWidth(Math.max(180, Math.min(480, start + move.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const start = panelHeight;
    const onMove = (move: PointerEvent) => {
      setPanelHeight(Math.max(140, Math.min(520, start + startY - move.clientY)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const selectSide = (view: SideView) => {
    if (sideOpen && sideView === view) {
      setSideOpen(false);
      return;
    }
    setSideView(view);
    setSideOpen(true);
  };

  /* ---------- 命令面板的命令集（Ctrl+Shift+P） ---------- */
  const commands = useMemo<QuickCommand[]>(() => [
    { id: 'workbench.openFolder', title: '打开文件夹', hint: 'Ctrl+P 后输入文件名可快速跳转', run: () => void openWorkspaceFolder() },
    { id: 'workbench.quickOpen', title: '快速打开文件', hint: 'Ctrl+P', run: () => setQuickOpen({ open: true, mode: 'files' }) },
    { id: 'workbench.reopenClosedTab', title: '重新打开关闭的标签', hint: 'Ctrl+Shift+T', run: () => void useWorkspaceStore.getState().reopenClosedTab() },
    { id: 'workbench.toggleSidebar', title: '切换侧边栏', hint: 'Ctrl+B', run: () => setSideOpen((o) => !o) },
    { id: 'workbench.showExplorer', title: '显示资源管理器', run: () => selectSide('explorer') },
    { id: 'workbench.showSearch', title: '显示全局搜索', hint: 'Ctrl+Shift+F', run: () => selectSide('search') },
    { id: 'workbench.showChat', title: '显示对话列表', run: () => selectSide('chat') },
    { id: 'workbench.togglePanel', title: '切换底部面板', hint: 'Ctrl+J', run: () => setPanelOpen((o) => !o) },
    { id: 'workbench.showTerminal', title: '打开终端', hint: 'Ctrl+`', run: () => { setPanelTab('terminal'); setPanelOpen(true); } },
    { id: 'workbench.showBrowser', title: '打开内置浏览器', run: () => { setPanelTab('browser'); setPanelOpen(true); } },
    { id: 'workbench.showGit', title: '打开 Git 面板', run: () => { setPanelTab('git'); setPanelOpen(true); } },
    { id: 'workbench.openAgentWindow', title: '在新窗口打开 Agent', run: () => void window.electronAPI?.openAgentWindow?.(useWorkspaceStore.getState().workspace?.path) },
    { id: 'workbench.settings', title: '打开设置', run: () => toggleSettings() },
    ...(useWorkspaceStore.getState().workspace
      ? [{ id: 'workbench.closeWorkspace', title: '关闭当前工作区', run: () => void closeWorkspaceFolder() }]
      : []),
    // selectSide/toggleSettings 是稳定行为，panel/side 状态读取发生在 run 执行时
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [toggleSettings]);

  return (
    <div className={`wb-shell ${isDark ? 'theme-dark' : 'theme-light'} ${isMac ? 'is-mac' : ''}`}>
      <header className="wb-title g-panel g-sheen">
        <div className="wb-title-brand"><img className="wb-title-logo" src="/logo.png" alt="" />小小榆</div>
        <button
          type="button"
          className="g-chip wb-command"
          onClick={openWorkspaceFolder}
          title={workspace ? workspace.path : '打开文件夹'}
          disabled={isLoading}
        >
          <FolderOutlined />
          <span>{isLoading ? '正在打开…' : workspace?.name || '打开文件夹'}</span>
        </button>
        <div className="wb-title-actions">
          <button
            type="button"
            className="g-chip wb-command wb-quick-open-trigger"
            title="快速打开文件 (Ctrl+P)"
            onClick={() => setQuickOpen({ open: true, mode: 'files' })}
          >
            <SearchOutlined />
            <span>快速打开</span>
          </button>
          <button type="button" className={`g-icon-btn ${sideOpen ? 'on' : ''}`} title="侧边栏 (Ctrl+B)" onClick={() => setSideOpen((open) => !open)}>
            <LayoutOutlined />
          </button>
          <button
            type="button"
            className="g-chip"
            title="在新窗口打开 Agent"
            onClick={() => window.electronAPI?.openAgentWindow?.(workspace?.path)}
          >
            <MessageOutlined />
            <span>Agent</span>
          </button>
          <button type="button" className={`g-icon-btn ${panelOpen ? 'on' : ''}`} title="面板 (Ctrl+J)" onClick={() => setPanelOpen((open) => !open)}>
            <CodeOutlined />
          </button>
          <button type="button" className="g-icon-btn" title="设置" onClick={toggleSettings}>
            <SettingOutlined />
          </button>
          {workspace && (
            <button type="button" className="g-icon-btn" title="关闭工作区" onClick={closeWorkspaceFolder}>
              <CloseOutlined />
            </button>
          )}
          {isElectron && !isMac && (
            <div className="wb-win">
              <button type="button" className="g-icon-btn" title="最小化" onClick={() => window.electronAPI.minimizeWindow()}><MinusOutlined /></button>
              <button type="button" className="g-icon-btn" title="最大化" onClick={() => window.electronAPI.maximizeWindow()}><BorderOutlined /></button>
              <button type="button" className="g-icon-btn wb-win-close" title="关闭" onClick={() => window.electronAPI.closeWindow()}><CloseOutlined /></button>
            </div>
          )}
        </div>
      </header>

      <div className="wb-body" ref={bodyRef}>
        {/* 视图切换已并入侧栏头部：图标栏不再单独占一列 */}
        {sideOpen && (
          <aside className="wb-side g-panel g-sheen" style={{ width: sideWidth }}>
            <div className="wb-side-title">
              <div className="wb-side-tabs">
                <button
                  type="button"
                  className={`g-icon-btn wb-side-tab ${sideView === 'explorer' ? 'on' : ''}`}
                  title="资源管理器"
                  onClick={() => selectSide('explorer')}
                >
                  <FolderOutlined />
                </button>
                <button
                  type="button"
                  className={`g-icon-btn wb-side-tab ${sideView === 'search' ? 'on' : ''}`}
                  title="全局搜索 (Ctrl+Shift+F)"
                  onClick={() => selectSide('search')}
                >
                  <SearchOutlined />
                </button>
                <button
                  type="button"
                  className={`g-icon-btn wb-side-tab ${sideView === 'chat' ? 'on' : ''}`}
                  title="对话列表（IDE 内对话，点会话会在编辑器区开标签）"
                  onClick={() => selectSide('chat')}
                >
                  <MessageOutlined />
                </button>
              </div>
              <span className="wb-side-title-text">
                {sideView === 'explorer' ? '资源管理器' : sideView === 'search' ? '搜索' : '对话'}
              </span>
              {sideView === 'explorer' && (
                <button type="button" className="g-icon-btn" title="打开文件夹" onClick={openWorkspaceFolder}><FolderOpenOutlined /></button>
              )}
            </div>
            <div className="wb-side-body">
              {sideView === 'explorer' ? <FileTree /> : sideView === 'search' ? (
                <Suspense fallback={<div className="wb-loading">正在加载搜索…</div>}>
                  <SearchPanel />
                </Suspense>
              ) : <ConversationList />}
            </div>
            <div className="wb-side-foot">
              <button type="button" className="g-icon-btn" title="设置" onClick={toggleSettings}><SettingOutlined /></button>
              <Dropdown
                trigger={['click']}
                placement="topRight"
                menu={{
                  items: [
                    { key: 'settings', icon: <SettingOutlined />, label: '设置', onClick: toggleSettings },
                    { type: 'divider' },
                    ...(user
                      ? [{ key: 'logout', icon: <LogoutOutlined />, danger: true as const, label: '退出登录', onClick: logout }]
                      : [{ key: 'login', icon: <UserOutlined />, label: '登录账户', onClick: openLogin }]),
                  ],
                }}
              >
                <button type="button" className="g-icon-btn" title={user?.username || '账户'}>
                  <UserOutlined />
                </button>
              </Dropdown>
            </div>
          </aside>
        )}
        {sideOpen && (
          <div className="wb-sash vertical" onPointerDown={startSideResize} role="separator" aria-orientation="vertical" aria-label="调整侧边栏宽度" />
        )}

        <div className="wb-main">
          <div className="wb-editors" ref={editorsRef}>
            <div className="wb-editor-slot" style={{ flex: 1 }}>
              <EditorPage />
            </div>
          </div>

          {panelOpen && (
            <>
              <div className="wb-sash horizontal" onPointerDown={startPanelResize} role="separator" aria-orientation="horizontal" aria-label="调整面板高度" />
              <section className="wb-panel g-panel g-sheen" style={{ height: panelHeight }} aria-label="面板">
                <div className="wb-panel-bar">
                  <button type="button" className={`g-chip ${panelTab === 'terminal' ? 'on' : ''}`} onClick={() => setPanelTab('terminal')}>终端</button>
                  <button type="button" className={`g-chip ${panelTab === 'browser' ? 'on' : ''}`} onClick={() => setPanelTab('browser')}>
                    <GlobalOutlined /> 浏览器
                  </button>
                  <button type="button" className={`g-chip ${panelTab === 'git' ? 'on' : ''}`} onClick={() => setPanelTab('git')}>
                    Git
                  </button>
                  <span className="wb-panel-spacer" />
                  <button type="button" className="g-icon-btn" title="关闭面板" onClick={() => setPanelOpen(false)}><CloseOutlined /></button>
                </div>
                <div className="wb-panel-body">
                  <Suspense fallback={<div className="wb-loading">正在加载面板…</div>}>
                    {panelTab === 'terminal' ? <TerminalView /> : panelTab === 'git' ? <GitPanel /> : <BrowserView />}
                  </Suspense>
                </div>
              </section>
            </>
          )}
        </div>
      </div>

      <footer className="wb-status g-panel g-sheen">
        <button type="button" className="wb-status-item" onClick={() => { setPanelTab('terminal'); setPanelOpen(true); }}>
          <CodeOutlined /> 终端
        </button>
        <span className="wb-status-item" title={workspace?.path}>{workspace?.name || '没有打开的文件夹'}</span>
        <span className="wb-status-spacer" />
        <span className="wb-status-item">编辑器</span>
        <span className="wb-status-item" title="当前模型">{modelLabel}</span>
      </footer>

      {dragOver && <div className="wb-drop">拖放文件夹打开工作区 · 拖放文件在编辑器打开</div>}
      <QuickOpen
        open={quickOpen.open}
        mode={quickOpen.mode}
        commands={commands}
        onClose={() => setQuickOpen((q) => ({ ...q, open: false }))}
      />
      <SettingsDrawer open={settingsOpen} onClose={toggleSettings} />
    </div>
  );
}

export default Workbench;
