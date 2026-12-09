import React, { useEffect } from 'react';
import {
  FolderOpenOutlined,
  LaptopOutlined,
  DatabaseOutlined,
  ExportOutlined,
} from '@ant-design/icons';
import { message, Tooltip } from 'antd';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { useModelStore } from '../../stores/model-store';
import { useRagStore } from '../../stores/rag-store';
import { useSettingsStore } from '../../stores/settings-store';
import { useChatStore } from '../../stores/chat-store';

/** 上下文用量 chip：累计 token / 当前模型上下文窗口，超 80% 变警示色 */
const ContextUsageChip: React.FC<{ tokenTotal: number }> = ({ tokenTotal }) => {
  const activeModelId = useModelStore((s) => s.activeModelId);
  const activeModel = useModelStore((s) => s.availableModels.find((m) => m.id === s.activeModelId))
    ?? useModelStore.getState().availableModels.find((m) => m.id === activeModelId);
  const ctxMax = activeModel?.maxTokens || 0;
  const pct = ctxMax ? Math.min(100, (tokenTotal / ctxMax) * 100) : 0;
  const fmt = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const hot = pct >= 80;

  return (
    <Tooltip
      title={
        ctxMax
          ? `本会话约 ${tokenTotal.toLocaleString()} tokens，占模型上下文（${fmt(ctxMax)}）的 ${pct.toFixed(0)}%`
          : `本会话累计消耗约 ${tokenTotal.toLocaleString()} tokens（按助手消息 usage 统计）`
      }
    >
      <span className="g-chip" style={hot ? { color: 'var(--warn)', borderColor: 'var(--warn)' } : undefined}>
        <span className="chat-chip-text">
          {ctxMax ? `${fmt(tokenTotal)}/${fmt(ctxMax)} · ${pct.toFixed(0)}%` : `≈${fmt(tokenTotal)} tokens`}
        </span>
      </span>
    </Tooltip>
  );
};

interface ComposerHeaderProps {
  /** 在 HomeView 里首条消息创建后需要回调（可选） */
  onOpenProject?: () => void;
  /** 提供后显示「导出对话」按钮（只在 ChatView 传入，HomeView 没有） */
  onExport?: () => void;
}

/**
 * 输入区顶部上下文条：项目目录 / 本地环境 / 模型选择
 * 与 ChatView、HomeView 共享同一份 UI，避免两边重复维护。
 */
export const ComposerHeader: React.FC<ComposerHeaderProps> = ({ onExport }) => {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const rag = useRagStore();
  const openSettingsTab = useSettingsStore((s) => s.openSettingsTab);

  // 会话 token 用量：累计所有助手消息的 usage 汇总（用户消息未落 token）
  const tokenTotal = useChatStore((s) =>
    s.messages.reduce((sum, m) => sum + (m.tokenCount || 0), 0)
  );

  // 工作区变化时初始化 RAG 状态（store 内部保证只绑定一次进度监听）
  useEffect(() => {
    if (workspace?.path) rag.init(workspace.path);
  }, [workspace?.path]);

  const openProject = async () => {
    try {
      const api = (window as any).electronAPI;
      if (!api?.workspace?.open) {
        message.info('请在桌面端使用「选择目录」功能');
        return;
      }
      const result = await api.workspace.open();
      if (result.success && result.workspace) {
        useWorkspaceStore.getState().setWorkspace(result.workspace);
      } else {
        message.error(result?.error || '打开工作区失败');
      }
    } catch (error) {
      console.error('打开工作区失败:', error);
    }
  };

  return (
    <div className="chat-chips">
      <button className="g-chip" onClick={openProject} title={workspace ? `当前项目：${workspace.path}\n点击切换` : '打开项目目录'}>
        <FolderOpenOutlined />
        <span className="chat-chip-text">{workspace?.name || '选择目录'}</span>
      </button>

      <span className="g-chip" title="当前运行环境">
        <LaptopOutlined />
        本地
      </span>

      {/* 导出对话：仅 ChatView 传入时显示 */}
      {onExport && (
        <Tooltip title="把当前会话导出为 Markdown 文件">
          <button className="g-chip" onClick={onExport} type="button" aria-label="导出对话">
            <ExportOutlined />
            <span className="chat-chip-text">导出</span>
          </button>
        </Tooltip>
      )}

      {/* 会话 token 用量 + 上下文占比：有消耗才显示 */}
      {tokenTotal > 0 && (
        <ContextUsageChip tokenTotal={tokenTotal} />
      )}

      {/* 代码库语义索引：点开即跳到设置 → 知识库 */}
      {rag.available && (
        <button
          className="g-chip rag-chip"
          onClick={() => openSettingsTab('rag')}
          title={
            rag.status.chunks > 0
              ? `已索引 ${rag.status.chunks} 个向量块 / ${rag.status.files} 个文件\n${rag.status.model}\n对话时会自动检索相关代码注入上下文`
              : '尚未建立索引，点击前往「设置 → 知识库」建立'
          }
        >
          <DatabaseOutlined />
          <span className="chat-chip-text">
            {rag.status.chunks > 0 ? `知识库 ${rag.status.chunks}` : '建立索引'}
          </span>
          {rag.busy && <i className="rag-busy" />}
        </button>
      )}

      {/* 供应商 + 模型选择已移到输入框底部右侧（ComposerModelPicker），参考 WorkBuddy 输入框结构 */}
    </div>
  );
};
