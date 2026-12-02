import React, { Suspense, useEffect, useState } from 'react';
import { CloseOutlined, FileOutlined, DiffOutlined } from '@ant-design/icons';
import { useWorkspaceStore, type Tab } from '../stores/workspace-store';
import { disposeModelFor } from '../editor/editor-registry';
import { AgentPill } from './AgentPill';
import { openWorkspaceFolder } from './open-workspace';

const FileEditor = React.lazy(() => import('../components/workspace/FileEditor'));
const FileDiffView = React.lazy(() => import('../components/workspace/FileDiffView'));

function isEditorTab(tab: Tab) {
  return tab.type === 'file' || tab.type === 'diff';
}

/**
 * 编辑器页：VS Code 的 editor part。
 * 只承载文件和 diff。对话固定在旁边的对话页，避免同一个 ChatView 挂两次。
 */
export function EditorPage() {
  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const removeTab = useWorkspaceStore((s) => s.removeTab);
  const workspace = useWorkspaceStore((s) => s.workspace);
  const loading = useWorkspaceStore((s) => s.isLoadingWorkspace);
  const [editorTabId, setEditorTabId] = useState<string | null>(null);

  const fileTabs = tabs.filter(isEditorTab);

  useEffect(() => {
    const active = tabs.find((tab) => tab.id === activeTabId);
    if (active && isEditorTab(active)) setEditorTabId(active.id);
  }, [activeTabId, tabs]);

  const editorTab = fileTabs.find((tab) => tab.id === editorTabId) ?? fileTabs[fileTabs.length - 1] ?? null;

  const closeTab = (tab: Tab) => {
    if (tab.filePath) disposeModelFor(tab.filePath);
    removeTab(tab.id);
  };

  return (
    <section className="wb-page wb-editor g-panel g-sheen" aria-label="编辑器">
      <div className="wb-tabs" role="tablist">
        {fileTabs.map((tab) => {
          const active = editorTab?.id === tab.id;
          return (
            <div
              key={tab.id}
              className={`wb-tab ${active ? 'active' : ''}`}
              role="tab"
              aria-selected={active}
              title={tab.filePath || tab.title}
              onClick={() => setActiveTab(tab.id)}
            >
              <span className="wb-tab-icon">{tab.type === 'diff' ? <DiffOutlined /> : <FileOutlined />}</span>
              <span className="wb-tab-label">{tab.title}</span>
              {tab.unsaved && <i className="wb-tab-dirty" title="未保存" />}
              <button
                type="button"
                className="wb-tab-close"
                title="关闭"
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(tab);
                }}
              >
                <CloseOutlined />
              </button>
            </div>
          );
        })}
        <div className="wb-tabs-spacer" />
        <AgentPill />
      </div>

      <div className="wb-page-body">
        {!editorTab && (
          <div className="wb-welcome">
            <div className="wb-welcome-mark">小小榆</div>
            <p>编辑器</p>
            <p className="wb-welcome-sub">
              {workspace ? '从左侧资源管理器打开文件。右侧对话页的 Agent 会直接操作这个项目。' : '打开一个文件夹，编辑器与 Agent 会一起对着它工作。'}
            </p>
            <button type="button" className="g-chip primary" onClick={openWorkspaceFolder} disabled={loading}>
              {loading ? '正在打开…' : workspace ? '打开另一个文件夹' : '打开文件夹'}
            </button>
          </div>
        )}
        {editorTab?.type === 'file' && editorTab.filePath && (
          <Suspense fallback={<div className="wb-loading">正在加载编辑器…</div>}>
            <FileEditor tabId={editorTab.id} filePath={editorTab.filePath} initialContent={editorTab.content || ''} />
          </Suspense>
        )}
        {editorTab?.type === 'diff' && (
          <Suspense fallback={<div className="wb-loading">正在加载改动…</div>}>
            <FileDiffView
              filePath={editorTab.filePath || ''}
              original={editorTab.originalContent || ''}
              modified={editorTab.content || ''}
              height="100%"
              onAccept={editorTab.onAccept}
              onReject={editorTab.onReject}
            />
          </Suspense>
        )}
      </div>
    </section>
  );
}
