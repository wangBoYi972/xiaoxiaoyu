import React, { Suspense, useEffect, useRef, useState } from 'react';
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
  SettingOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useWorkspaceStore } from '../stores/workspace-store';
import { useSettingsStore } from '../stores/settings-store';
import { useAuthStore } from '../stores/auth-store';
import { useModelStore } from '../stores/model-store';
import FileTree from '../components/workspace/FileTree';
import ConversationList from '../components/workspace/ConversationList';
import { SettingsDrawer } from '../components/settings/SettingsDrawer';
import { EditorPage } from './EditorPage';
import { closeWorkspaceFolder, openWorkspaceFolder } from './open-workspace';
import './workbench.css';

const TerminalView = React.lazy(() => import('../components/workspace/TerminalView'));
const BrowserView = React.lazy(() => import('../components/workspace/BrowserView'));
const GitPanel = React.lazy(() => import('../components/workspace/GitPanel'));

type SideView = 'explorer' | 'chat';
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
    return () => mq.removeEventListener('change', onChange);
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
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      setDragOver(false);
      const folder = Array.from(event.dataTransfer?.items || []).find((item) => item.kind === 'file') as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null };
      const entry = folder?.webkitGetAsEntry?.();
      if (entry?.isDirectory) openWorkspaceFolder();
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
        <nav className="wb-activity g-panel g-sheen" aria-label="活动栏">
          <button
            type="button"
            className={`g-icon-btn ${sideOpen && sideView === 'explorer' ? 'on' : ''}`}
            title="资源管理器"
            onClick={() => selectSide('explorer')}
          >
            <FolderOutlined />
          </button>
          <button
            type="button"
            className={`g-icon-btn ${sideOpen && sideView === 'chat' ? 'on' : ''}`}
            title="对话列表（IDE 内对话，点会话会在编辑器区开标签）"
            onClick={() => selectSide('chat')}
          >
            <MessageOutlined />
          </button>
          <div className="wb-activity-spacer" />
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
        </nav>

        {sideOpen && (
          <aside className="wb-side g-panel g-sheen" style={{ width: sideWidth }}>
            <div className="wb-side-title">
              <span>{sideView === 'explorer' ? '资源管理器' : '对话'}</span>
              {sideView === 'explorer' && (
                <button type="button" className="g-icon-btn" title="打开文件夹" onClick={openWorkspaceFolder}><FolderOpenOutlined /></button>
              )}
            </div>
            <div className="wb-side-body">
              {sideView === 'explorer' ? <FileTree /> : <ConversationList />}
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

      {dragOver && <div className="wb-drop">拖放文件夹到此处打开</div>}
      <SettingsDrawer open={settingsOpen} onClose={toggleSettings} />
    </div>
  );
}

export default Workbench;
