import React, { useState } from 'react';
import { Dropdown, Input, Modal, message } from 'antd';
import {
  FolderOutlined,
  FolderOpenOutlined,
  FileOutlined,
  FileTextOutlined,
  CodeOutlined,
  FileImageOutlined,
  FileMarkdownOutlined,
  VideoCameraOutlined,
  AudioOutlined,
  FilePdfOutlined,
  FileZipOutlined,
  FileAddOutlined,
  FolderAddOutlined,
  EditOutlined,
  DeleteOutlined,
  SendOutlined,
} from '@ant-design/icons';
import { useWorkspaceStore, FileNode, tabId } from '../../stores/workspace-store';

/** 按路径中已有的分隔符风格拼接子路径（Windows 反斜杠 / POSIX 斜杠） */
function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`;
}

/** 取路径的父目录（兼容 \ 与 /） */
function parentOf(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  return idx === -1 ? norm : norm.slice(0, idx);
}

const FileTree: React.FC = () => {
  const { workspace, expandedDirs, toggleDirExpanded, loadDirChildren, addTab, removeTab, updateFileTree } = useWorkspaceStore();
  const [hoveredPath, setHoveredPath] = useState<string | null>(null);
  /** 输入弹窗：新建文件 / 新建文件夹 / 重命名 */
  const [modal, setModal] = useState<{ kind: 'new-file' | 'new-dir' | 'rename'; dirPath: string; targetPath?: string; name: string } | null>(null);

  if (!workspace) {
    return (
      <div style={{ padding: '16px', color: 'var(--text-secondary)', textAlign: 'center', fontSize: 12 }}>
        未打开工作区
      </div>
    );
  }

  /** 操作成功后整树刷新（增量事件由全局 onFileChange 兜底，这里要即时反馈） */
  const refreshTree = async () => {
    try {
      const result = await window.electronAPI.workspace.refresh(workspace.path);
      if (result?.success && result.fileTree) updateFileTree(result.fileTree);
    } catch { /* 刷新失败时全局监听会补一次 */ }
  };

  /** 文件被删除/改名后，关掉引用旧路径的编辑器标签，避免留下打不开的死标签 */
  const closeTabsForPath = (filePath: string) => {
    for (const tab of useWorkspaceStore.getState().tabs) {
      if (tab.type === 'file' && tab.filePath === filePath) removeTab(tab.id);
    }
  };

  const submitModal = async () => {
    if (!modal) return;
    const name = modal.name.trim();
    if (!name) { void message.warning('名称不能为空'); return; }
    if (/\\|\//.test(name)) { void message.error('名称不能包含路径分隔符'); return; }
    const electron = window.electronAPI;
    try {
      if (modal.kind === 'new-file') {
        const result = await electron.file.write(joinPath(modal.dirPath, name), '');
        if (!result.success) { void message.error(result.error || '创建失败'); return; }
        void message.success(`已创建 ${name}`);
      } else if (modal.kind === 'new-dir') {
        const result = await electron.file.mkdir(joinPath(modal.dirPath, name));
        if (!result.success) { void message.error(result.error || '创建失败'); return; }
        void message.success(`已创建文件夹 ${name}`);
      } else if (modal.kind === 'rename' && modal.targetPath) {
        const newPath = joinPath(modal.dirPath, name);
        const result = await electron.file.rename(modal.targetPath, newPath);
        if (!result.success) { void message.error(result.error || '重命名失败'); return; }
        closeTabsForPath(modal.targetPath);
        void message.success(`已重命名为 ${name}`);
      }
      setModal(null);
      await refreshTree();
    } catch (err: any) {
      void message.error(err?.message || '操作失败');
    }
  };

  const deleteNode = (node: FileNode) => {
    Modal.confirm({
      title: node.type === 'directory' ? `删除文件夹「${node.name}」？` : `删除文件「${node.name}」？`,
      content: node.type === 'directory'
        ? '文件夹内的全部内容将被一并删除，此操作不可撤销。'
        : '此操作不可撤销。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          const result = await window.electronAPI.file.delete(node.path);
          if (!result.success) { void message.error(result.error || '删除失败'); return; }
          closeTabsForPath(node.path);
          void message.success('已删除');
          await refreshTree();
        } catch (err: any) {
          void message.error(err?.message || '删除失败');
        }
      },
    });
  };

  /** 目录节点的右键菜单（文件节点没有「新建」组） */
  const contextMenu = (node: FileNode) => ({
    items: [
      ...(node.type === 'directory'
        ? [
          { key: 'new-file', icon: <FileAddOutlined />, label: '新建文件', onClick: () => setModal({ kind: 'new-file' as const, dirPath: node.path, name: '' }) },
          { key: 'new-dir', icon: <FolderAddOutlined />, label: '新建文件夹', onClick: () => setModal({ kind: 'new-dir' as const, dirPath: node.path, name: '' }) },
          { type: 'divider' as const },
        ]
        : []),
      {
        key: 'send-agent',
        icon: <SendOutlined />,
        label: '发送给 Agent',
        title: '把该文件作为 @ 提及加入对话输入框，Agent 会读取它的内容',
        onClick: () => {
          window.dispatchEvent(new CustomEvent('chat:prefill', { detail: { mention: node.path } }));
          window.dispatchEvent(new CustomEvent('wb:focus-chat'));
        },
      },
      { type: 'divider' as const },
      { key: 'rename', icon: <EditOutlined />, label: '重命名', onClick: () => setModal({ kind: 'rename' as const, dirPath: parentOf(node.path), targetPath: node.path, name: node.name }) },
      { key: 'delete', icon: <DeleteOutlined />, danger: true as const, label: '删除', onClick: () => deleteNode(node) },
    ],
  });

  const getFileIcon = (name: string, type: string, nodePath?: string) => {
    if (type === 'directory') {
      return expandedDirs.has(nodePath ?? name) ? <FolderOpenOutlined style={{ color: '#f59e0b' }} /> : <FolderOutlined style={{ color: '#f59e0b' }} />;
    }

    const ext = name.split('.').pop()?.toLowerCase();
    const iconMap: Record<string, React.ReactNode> = {
      'ts': <CodeOutlined style={{ color: '#3178c6' }} />,
      'tsx': <CodeOutlined style={{ color: '#3178c6' }} />,
      'js': <CodeOutlined style={{ color: '#f7df1e' }} />,
      'jsx': <CodeOutlined style={{ color: '#61dafb' }} />,
      'py': <CodeOutlined style={{ color: '#3776ab' }} />,
      'java': <CodeOutlined style={{ color: '#007396' }} />,
      'go': <CodeOutlined style={{ color: '#00add8' }} />,
      'rs': <CodeOutlined style={{ color: '#ce422b' }} />,
      'md': <FileMarkdownOutlined style={{ color: '#755838' }} />,
      'txt': <FileTextOutlined />,
      'json': <FileTextOutlined style={{ color: '#f59e0b' }} />,
      'yaml': <FileTextOutlined style={{ color: '#cb171e' }} />,
      'yml': <FileTextOutlined style={{ color: '#cb171e' }} />,
      'png': <FileImageOutlined style={{ color: '#10b981' }} />,
      'jpg': <FileImageOutlined style={{ color: '#10b981' }} />,
      'jpeg': <FileImageOutlined style={{ color: '#10b981' }} />,
      'gif': <FileImageOutlined style={{ color: '#10b981' }} />,
      'svg': <FileImageOutlined style={{ color: '#10b981' }} />,
      'mp4': <VideoCameraOutlined style={{ color: '#8b5cf6' }} />,
      'mp3': <AudioOutlined style={{ color: '#ec4899' }} />,
      'wav': <AudioOutlined style={{ color: '#ec4899' }} />,
      'pdf': <FilePdfOutlined style={{ color: '#ef4444' }} />,
      'zip': <FileZipOutlined style={{ color: '#f59e0b' }} />,
    };

    return iconMap[ext || ''] || <FileOutlined />;
  };

  const getGitStatusColor = (status?: string | null) => {
    switch (status) {
      case 'modified': return '#f59e0b';
      case 'added': return '#10b981';
      case 'deleted': return '#ef4444';
      case 'untracked': return '#6b7280';
      default: return undefined;
    }
  };

  const handleNodeClick = async (node: FileNode) => {
    if (node.type === 'directory') {
      if (expandedDirs.has(node.path)) {
        // 已展开 → 收起
        toggleDirExpanded(node.path);
      } else if (node.children && node.children.length > 0) {
        // 递归全量扫描已带回子项 → 直接展开
        toggleDirExpanded(node.path);
      } else {
        // 兜底：空目录或旧数据 → 懒加载一次（空目录返回空，之后记住状态）
        await loadDirChildren(node.path);
      }
    } else {
      try {
        const result = await window.electronAPI.file.readText(node.path);
        if (result.success) {
          addTab({
            id: tabId(),
            type: 'file',
            title: node.name,
            filePath: node.path,
            content: result.content,
          });
        } else {
          message.error(result?.error || '打开文件失败');
        }
      } catch (error) {
        console.error('打开文件失败:', error);
      }
    }
  };

  const renderNode = (node: FileNode, level: number = 0): React.ReactNode => {
    const isExpanded = expandedDirs.has(node.path);
    const isHovered = hoveredPath === node.path;
    const gitColor = getGitStatusColor(node.gitStatus);

    return (
      <div key={node.path}>
        <Dropdown menu={contextMenu(node)} trigger={['contextMenu']}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              padding: '3px 8px',
              paddingLeft: `${8 + level * 14}px`,
              cursor: 'pointer',
              backgroundColor: isHovered ? 'var(--g-hover)' : 'transparent',
              color: gitColor || 'var(--text-secondary)',
              transition: 'background-color 0.12s',
            }}
            onMouseEnter={() => setHoveredPath(node.path)}
            onMouseLeave={() => setHoveredPath(null)}
            onClick={() => handleNodeClick(node)}
          >
            <span style={{ marginRight: '8px', fontSize: 13, flexShrink: 0 }}>
              {getFileIcon(node.name, node.type, node.path)}
            </span>
            <span style={{ fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span>
            {node.gitStatus && (
              <span style={{ fontSize: 10, opacity: 0.7, marginLeft: 4 }}>
                {node.gitStatus[0].toUpperCase()}
              </span>
            )}
          </div>
        </Dropdown>
        {node.type === 'directory' && isExpanded && node.children && (
          <div>
            {node.children.map(child => renderNode(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  /** 根目录右键：空白处也能新建 */
  const rootContextMenu = {
    items: [
      { key: 'new-file', icon: <FileAddOutlined />, label: '新建文件', onClick: () => setModal({ kind: 'new-file' as const, dirPath: workspace.path, name: '' }) },
      { key: 'new-dir', icon: <FolderAddOutlined />, label: '新建文件夹', onClick: () => setModal({ kind: 'new-dir' as const, dirPath: workspace.path, name: '' }) },
    ],
  };

  return (
    <div className="g-scroll" style={{
      height: '100%',
      overflow: 'auto',
      background: 'transparent',
      color: 'var(--text-secondary)',
    }}>
      <div style={{
        padding: '10px 14px',
        borderBottom: '1px solid var(--g-stroke)',
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--text-tertiary)',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
      }}>
        {workspace.name}
      </div>
      <Dropdown menu={rootContextMenu} trigger={['contextMenu']}>
        <div style={{ padding: '6px 0' }}>
          {workspace.fileTree.map(node => renderNode(node))}
        </div>
      </Dropdown>

      {/* 新建 / 重命名输入弹窗（Electron 没有 window.prompt，用 Modal 收集输入） */}
      <Modal
        open={!!modal}
        title={modal?.kind === 'new-file' ? '新建文件' : modal?.kind === 'new-dir' ? '新建文件夹' : '重命名'}
        okText={modal?.kind === 'rename' ? '重命名' : '创建'}
        cancelText="取消"
        onOk={() => void submitModal()}
        onCancel={() => setModal(null)}
        destroyOnClose
        width={420}
      >
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginBottom: 8, wordBreak: 'break-all' }}>
          {modal?.dirPath}
        </div>
        <Input
          autoFocus
          value={modal?.name || ''}
          onChange={(e) => setModal((m) => (m ? { ...m, name: e.target.value } : m))}
          onKeyDown={(e) => { if (e.key === 'Enter') void submitModal(); }}
          placeholder="输入名称"
        />
      </Modal>
    </div>
  );
};

export default FileTree;
