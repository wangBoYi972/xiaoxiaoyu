// 「资料库」面板：当前工作区的知识库（RAG）概览与操作
// 复用 rag-store：索引状态、构建/清空、检索测试；详细配置跳设置页。
import React, { useEffect, useState } from 'react';
import {
  Button, Input, Typography, Progress, Space, Tag, Empty, Tooltip, message,
} from 'antd';
import {
  DatabaseOutlined, ReloadOutlined, DeleteOutlined, SearchOutlined,
  SettingOutlined, FileTextOutlined,
} from '@ant-design/icons';
import { useRagStore } from '../../stores/rag-store';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { useSettingsStore } from '../../stores/settings-store';

const { Text, Paragraph } = Typography;

export default function LibraryPanel() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const openSettingsTab = useSettingsStore((s) => s.openSettingsTab);
  const { available, status, progress, busy, backendLabel, hits, lastQuery, init, buildIndex, cancel, clear, search, refresh } = useRagStore();
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    if (workspace?.path) init(workspace.path);
  }, [workspace?.path, init]);

  const doSearch = async () => {
    const q = query.trim();
    if (!q) return;
    setSearched(true);
    await search(q);
  };

  if (!workspace) {
    return (
      <div className="library-panel">
        <Empty description="先打开一个项目目录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      </div>
    );
  }

  const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="library-panel g-scroll">
      <div className="discover-head">
        <div>
          <div className="scheduled-title"><DatabaseOutlined /> 资料库</div>
          <Paragraph type="secondary" style={{ fontSize: 11, margin: '4px 0 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {workspace.name} · 代码语义索引
          </Paragraph>
        </div>
        <Tooltip title="知识库详细设置">
          <Button type="text" size="small" icon={<SettingOutlined />} onClick={() => openSettingsTab('rag')} />
        </Tooltip>
      </div>

      {!available ? (
        <Paragraph type="secondary" style={{ fontSize: 12 }}>
          向量检索需要桌面端主进程支持，浏览器预览模式下不可用。
        </Paragraph>
      ) : (
        <>
          {/* 索引状态卡 */}
          <div className="library-stat-card">
            <div className="library-stat-row">
              <Text type="secondary" style={{ fontSize: 12 }}>索引状态</Text>
              {status.chunks > 0 ? (
                <Tag color="success">已建立</Tag>
              ) : (
                <Tag>未建立</Tag>
              )}
            </div>
            <div className="library-stat-row">
              <Text type="secondary" style={{ fontSize: 12 }}>向量块</Text>
              <Text strong>{status.chunks || 0}</Text>
            </div>
            <div className="library-stat-row">
              <Text type="secondary" style={{ fontSize: 12 }}>已索引文件</Text>
              <Text strong>{status.files || 0}</Text>
            </div>
            <div className="library-stat-row">
              <Text type="secondary" style={{ fontSize: 12 }}>嵌入后端</Text>
              <Text style={{ fontSize: 12 }} ellipsis>{backendLabel || '—'}</Text>
            </div>
            {status.model && (
              <div className="library-stat-row">
                <Text type="secondary" style={{ fontSize: 12 }}>模型</Text>
                <Text style={{ fontSize: 12 }} ellipsis>{status.model}</Text>
              </div>
            )}
          </div>

          {/* 构建进度 */}
          {busy && progress && (
            <div className="library-progress">
              <Text type="secondary" style={{ fontSize: 11 }}>
                {progress.phase === 'embed' ? '生成向量中' : progress.phase === 'scan' ? '扫描文件中' : progress.phase === 'pull' ? '拉取模型中' : '处理中'}
                {progress.current ? ` · ${progress.current}` : ''}
              </Text>
              <Progress percent={pct} size="small" status="active" />
              <Button size="small" danger onClick={cancel}>取消</Button>
            </div>
          )}

          {/* 操作按钮 */}
          <Space style={{ margin: '12px 0' }} wrap>
            <Button
              type="primary"
              size="small"
              icon={<ReloadOutlined />}
              loading={busy}
              onClick={() => void buildIndex(status.chunks > 0)}
            >
              {status.chunks > 0 ? '重建索引' : '建立索引'}
            </Button>
            <Button size="small" onClick={() => void refresh()} icon={<ReloadOutlined />}>刷新状态</Button>
            <Button size="small" danger icon={<DeleteOutlined />} disabled={!status.chunks || busy} onClick={() => void clear().then(() => message.success('索引已清空'))}>
              清空
            </Button>
          </Space>

          <DividerLite text="检索测试" />
          <div className="library-search">
            <Input
              prefix={<SearchOutlined />}
              placeholder="输入关键词测试语义检索…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onPressEnter={() => void doSearch()}
              size="small"
              disabled={!status.chunks}
            />
            <Button size="small" type="primary" onClick={() => void doSearch()} disabled={!query.trim() || !status.chunks} style={{ marginTop: 8 }}>检索</Button>
          </div>

          {!status.chunks && (
            <Paragraph type="secondary" style={{ fontSize: 11, marginTop: 12 }}>
              建立索引后，对话时会自动检索相关代码注入上下文。可到设置页调整嵌入后端与分块参数。
            </Paragraph>
          )}

          {searched && lastQuery && (
            <div className="library-hits">
              <Text type="secondary" style={{ fontSize: 11 }}>「{lastQuery}」的检索结果 · {hits.length} 条</Text>
              {hits.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有命中" style={{ marginTop: 12 }} />
              ) : hits.map((hit) => (
                <div key={hit.id} className="library-hit">
                  <div className="library-hit-head">
                    <FileTextOutlined />
                    <Text style={{ fontSize: 11 }} ellipsis>{hit.path}:{hit.startLine}-{hit.endLine}</Text>
                    <Tag style={{ fontSize: 10 }}>{hit.score.toFixed(3)}</Tag>
                  </div>
                  <pre className="library-hit-content">{hit.content}</pre>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** 轻量分隔标题（避免引入整段 Divider 样式占用） */
function DividerLite({ text }: { text: string }) {
  return <div className="library-divider">{text}</div>;
}
