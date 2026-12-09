// 输入框底部的 Git 分支选择器（参考 WorkBuddy/ZCode 输入框）
// 展示当前分支、可用分支列表、与远程分支的同步状态（ahead/behind），支持切换分支。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Dropdown, Tooltip, message } from 'antd';
import { BranchesOutlined, CheckOutlined, ReloadOutlined } from '@ant-design/icons';
import { useWorkspaceStore } from '../../stores/workspace-store';

interface BranchInfo {
  name: string;
  isCurrent: boolean;
}

interface BranchState {
  success: boolean;
  error?: string;
  current: string;
  branches: BranchInfo[];
  ahead: number;
  behind: number;
  upstream: string;
}

const EMPTY: BranchState = { success: false, current: '', branches: [], ahead: 0, behind: 0, upstream: '' };

/** 依据工作区变化拉取分支信息；非 Git 仓库时静默降级为不显示 */
export default function GitBranchSelector() {
  const workspacePath = useWorkspaceStore((s) => s.workspace?.path);
  const [info, setInfo] = useState<BranchState>(EMPTY);
  const [visible, setVisible] = useState(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    if (!workspacePath || !window.electronAPI?.git?.branches) {
      setInfo(EMPTY);
      return;
    }
    try {
      const res: BranchState = await window.electronAPI.git.branches(workspacePath);
      if (mountedRef.current) setInfo(res?.success ? res : EMPTY);
    } catch {
      if (mountedRef.current) setInfo(EMPTY);
    }
  }, [workspacePath]);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => { mountedRef.current = false; };
  }, [refresh]);

  // 切分支 / commit 后主动刷新：监听工作区文件变更（GitPanel 提交等也会触发）
  useEffect(() => {
    if (!workspacePath || !window.electronAPI?.workspace?.onFileChange) return;
    let timer: number | undefined;
    const off = window.electronAPI.workspace.onFileChange(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 400);
    });
    return () => { window.clearTimeout(timer); off?.(); };
  }, [workspacePath, refresh]);

  const handleCheckout = async (name: string) => {
    if (!workspacePath || name === info.current) return;
    try {
      const res = await window.electronAPI.git.checkout(workspacePath, name);
      if (res.success) {
        void message.success(`已切换到分支 ${name}`);
        void refresh();
      } else {
        void message.error(res.error || '切换分支失败');
      }
    } catch (e: any) {
      void message.error(e?.message || '切换分支失败');
    }
  };

  // 非 Git 仓库 / 无工作区：不渲染分支信息
  if (!info.current) return null;

  const syncTip = info.upstream
    ? info.ahead === 0 && info.behind === 0
      ? `与 ${info.upstream} 同步`
      : `${info.upstream} · 领先 ${info.ahead} · 落后 ${info.behind}`
    : '尚未关联远程分支';

  const menu = {
    items: [
      {
        key: 'header',
        disabled: true,
        label: (
          <div className="git-branch-header">
            <span>分支</span>
            <Tooltip title="刷新分支状态">
              <span className="git-branch-refresh" onClick={(e) => { e.stopPropagation(); void refresh(); }}>
                <ReloadOutlined />
              </span>
            </Tooltip>
          </div>
        ),
      },
      { type: 'divider' as const },
      ...info.branches.map((b) => ({
        key: b.name,
        label: (
          <span className="git-branch-item">
            <span className="git-branch-item-name">{b.isCurrent && <CheckOutlined />} {b.name}</span>
          </span>
        ),
        onClick: () => void handleCheckout(b.name),
      })),
      { type: 'divider' as const },
      {
        key: 'sync',
        disabled: true,
        label: <span className="git-branch-sync">{syncTip}</span>,
      },
    ],
  };

  return (
    <Dropdown menu={menu} trigger={['click']} open={visible} onOpenChange={setVisible} placement="topLeft">
      <Tooltip title={syncTip}>
        <button type="button" className="composer-branch" onClick={(e) => e.preventDefault()}>
          <BranchesOutlined />
          <span className="composer-branch-name">{info.current}</span>
          {(info.ahead > 0 || info.behind > 0) && (
            <span className="composer-branch-sync-badge">
              {info.ahead > 0 && <span title="领先">↑{info.ahead}</span>}
              {info.behind > 0 && <span title="落后">↓{info.behind}</span>}
            </span>
          )}
        </button>
      </Tooltip>
    </Dropdown>
  );
}
