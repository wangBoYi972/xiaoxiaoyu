import React, { useCallback, useEffect, useState } from 'react';
import { Button, Input, List, Modal, Typography, message } from 'antd';
import { useWorkspaceStore } from '../../stores/workspace-store';

const { Text } = Typography;

interface GitFile { path: string; status: string }

export default function GitPanel() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const [files, setFiles] = useState<GitFile[]>([]);
  const [diff, setDiff] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!workspace || !window.electronAPI?.git) return;
    try {
      const result = await window.electronAPI.git.status(workspace.path);
      setFiles(result.files || []);
      setError(result.success ? '' : (result.error || ''));
      const diffResult = await window.electronAPI.git.diff(workspace.path);
      setDiff([diffResult.staged, diffResult.unstaged].filter(Boolean).join('\n'));
    } catch (err) {
      setError(`读取 Git 状态失败：${(err as Error)?.message || '未知错误'}`);
      void message.error('读取 Git 状态失败');
    }
  }, [workspace]);

  useEffect(() => { void refresh(); }, [refresh]);

  if (!workspace) return <div className="wb-loading">先打开一个项目目录</div>;

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <div style={{ width: 280, overflow: 'auto', borderRight: '1px solid var(--border, rgba(255,255,255,0.08))' }}>
        <div style={{ padding: 8, display: 'flex', justifyContent: 'space-between' }}>
          <Text strong>变更</Text>
          <Button size="small" onClick={() => void refresh()}>刷新</Button>
        </div>
        {error && <Text type="danger" style={{ padding: 8, display: 'block' }}>{error}</Text>}
        <List
          size="small"
          dataSource={files}
          locale={{ emptyText: '工作区是干净的' }}
          renderItem={(file) => (
            <List.Item
              actions={[
                <Button key="discard" type="link" size="small" danger onClick={() => {
                  Modal.confirm({
                    title: '丢弃未暂存的改动',
                    content: file.path,
                    okText: '丢弃',
                    cancelText: '取消',
                    onOk: async () => {
                      const result = await window.electronAPI.git.discard(workspace.path, file.path);
                      if (!result.success) message.error(result.error || '丢弃失败');
                      await refresh();
                    },
                  });
                }}>丢弃</Button>,
                <Button key="unstage" type="link" size="small" onClick={async () => {
                  const result = await window.electronAPI.git.unstage(workspace.path, file.path);
                  if (!result.success) message.error(result.error || '取消暂存失败');
                  await refresh();
                }}>取消暂存</Button>,
                <Button key="stage" type="link" size="small" onClick={async () => {
                  const result = await window.electronAPI.git.stage(workspace.path, file.path);
                  if (!result.success) message.error(result.error || '暂存失败');
                  await refresh();
                }}>暂存</Button>,
              ]}
            >
              <Text code>{file.status}</Text> {file.path}
            </List.Item>
          )}
        />
        <div style={{ padding: 8 }}>
          <Input.TextArea rows={2} value={commitMessage} placeholder="提交说明" onChange={(event) => setCommitMessage(event.target.value)} />
          <Button
            block
            style={{ marginTop: 8 }}
            onClick={async () => {
              const result = await window.electronAPI.git.commit(workspace.path, commitMessage);
              if (!result.success) message.error(result.error || '提交失败');
              else { message.success('已提交'); setCommitMessage(''); }
              await refresh();
            }}
          >提交已暂存的改动</Button>
        </div>
      </div>
      <pre style={{ flex: 1, margin: 0, padding: 12, overflow: 'auto', fontSize: 12 }}>{diff || '没有 diff'}</pre>
    </div>
  );
}
