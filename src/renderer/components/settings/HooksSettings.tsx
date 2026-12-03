import React, { useCallback, useEffect, useState } from 'react';
import {
  Button, Card, Empty, Input, Popconfirm, Select, Space, Switch, Table, Tag, Typography, message,
} from 'antd';
import {
  CodeOutlined, DeleteOutlined, PlusOutlined, SafetyCertificateOutlined,
} from '@ant-design/icons';
import type { HookConfig, HookEvent, PermissionGrant } from '../../../shared/agent-types';

const { Text, Paragraph } = Typography;

const TOOL_OPTIONS = [
  { value: '', label: '所有工具' },
  { value: 'write_file', label: 'write_file' },
  { value: 'edit_file', label: 'edit_file' },
  { value: 'run_command', label: 'run_command' },
  { value: 'read_file', label: 'read_file' },
  { value: 'list_files', label: 'list_files' },
  { value: 'search_files', label: 'search_files' },
  { value: 'task', label: 'task（子代理）' },
];

const newId = () => `hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Hooks + 授权管理。
 * Hooks 在工具执行前后触发 shell 命令，可用于自动 lint / 格式化 / 阻断危险命令。
 */
export function HooksSettings() {
  const api = window.electronAPI;
  const [hooks, setHooks] = useState<HookConfig[]>([]);
  const [grants, setGrants] = useState<PermissionGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoCommit, setAutoCommit] = useState(false);

  useEffect(() => {
    void api?.getSetting?.('agent:auto_commit').then((v: string | null) => {
      setAutoCommit(v === 'true');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async () => {
    if (!api?.listAgentHooks) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [nextHooks, nextGrants] = await Promise.all([
        api.listAgentHooks(),
        api.listPermissionGrants?.() ?? Promise.resolve([]),
      ]);
      setHooks(Array.isArray(nextHooks) ? nextHooks : []);
      setGrants(Array.isArray(nextGrants) ? nextGrants : []);
    } catch (error: any) {
      message.error(`加载 Agent 配置失败：${error?.message || '未知错误'}`);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void refresh(); }, [refresh]);

  /** 统一保存：写库成功后以主进程返回值（或本地数组）为准刷新 */
  const persist = async (next: HookConfig[]) => {
    setHooks(next);
    try {
      await api?.saveAgentHooks?.(next);
    } catch (error: any) {
      message.error(`保存失败：${error?.message || '未知错误'}`);
      void refresh();
    }
  };

  const patchHook = (id: string, patch: Partial<HookConfig>) => {
    void persist(hooks.map((h) => (h.id === id ? { ...h, ...patch } : h)));
  };

  const removeHook = (id: string) => {
    void persist(hooks.filter((h) => h.id !== id));
  };

  const addHook = () => {
    const hook: HookConfig = {
      id: newId(),
      event: 'PostToolUse',
      tool: 'edit_file',
      command: '',
      enabled: true,
    };
    void persist([...hooks, hook]);
  };

  const revoke = async (key: string) => {
    try {
      await api?.revokePermissionGrant?.(key);
      setGrants((list) => list.filter((g) => g.key !== key));
      message.success('已撤销授权');
    } catch (error: any) {
      message.error(`撤销失败：${error?.message || '未知错误'}`);
    }
  };

  if (!api?.listAgentHooks) {
    return (
      <div style={{ padding: '32px 8px', textAlign: 'center' }}>
        <CodeOutlined style={{ fontSize: 32, color: 'var(--text-tertiary)' }} />
        <Paragraph style={{ marginTop: 12, color: 'var(--text-tertiary)', fontSize: 12 }}>
          Hooks 需要桌面端主进程支持，浏览器预览模式下不可用。
        </Paragraph>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card
        size="small"
        className="glass-card"
        title={<Space><SafetyCertificateOutlined />Git 自动提交</Space>}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
            开启后，Agent 每轮完成任务且实际改动了文件时，自动 <Text code>git add -A</Text> 并以
            「agent: 你的请求摘要」提交。仅对 Git 仓库生效，失败不影响对话。
          </Paragraph>
          <Switch
            checked={autoCommit}
            onChange={(v) => {
              setAutoCommit(v);
              void api?.setSetting?.('agent:auto_commit', String(v));
            }}
          />
        </div>
      </Card>

      <Card
        size="small"
        className="glass-card"
        title={<Space><CodeOutlined />工具钩子（Hooks）</Space>}
        extra={<Button size="small" icon={<PlusOutlined />} onClick={addHook}>新增</Button>}
        loading={loading && hooks.length === 0}
      >
        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
          PreToolUse 在工具执行前运行，命令退出码非 0 会<Text strong>阻断</Text>该工具并把输出回传给模型；
          PostToolUse 在工具执行后运行，失败不影响主流程。可用环境变量
          {' '}<Text code>XXY_TOOL</Text>、<Text code>XXY_ARGS</Text>、<Text code>XXY_RESULT</Text>、<Text code>XXY_CWD</Text>。
        </Paragraph>

        {hooks.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有配置钩子" />
        ) : (
          <Space direction="vertical" style={{ width: '100%' }} size={10}>
            {hooks.map((hook) => (
              <div key={hook.id} className="hook-row">
                <Space wrap size={8} style={{ width: '100%' }}>
                  <Select
                    size="small"
                    value={hook.event}
                    style={{ width: 130 }}
                    options={[
                      { value: 'PreToolUse', label: 'PreToolUse' },
                      { value: 'PostToolUse', label: 'PostToolUse' },
                    ]}
                    onChange={(v) => patchHook(hook.id, { event: v as HookEvent })}
                  />
                  <Select
                    size="small"
                    value={hook.tool || ''}
                    style={{ width: 160 }}
                    options={TOOL_OPTIONS}
                    onChange={(v) => patchHook(hook.id, { tool: v || undefined })}
                  />
                  <Input
                    size="small"
                    placeholder="要执行的命令，例如 npx eslint --fix $XXY_ARGS"
                    style={{ flex: 1, minWidth: 240 }}
                    value={hook.command}
                    onChange={(e) => patchHook(hook.id, { command: e.target.value })}
                  />
                  <Switch
                    size="small"
                    checked={hook.enabled}
                    onChange={(v) => patchHook(hook.id, { enabled: v })}
                  />
                  <Popconfirm title="删除这个钩子？" onConfirm={() => removeHook(hook.id)}>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              </div>
            ))}
          </Space>
        )}
      </Card>

      <Card
        size="small"
        className="glass-card"
        title={<Space><SafetyCertificateOutlined />已记住的授权</Space>}
        extra={<Button size="small" onClick={() => void refresh()}>刷新</Button>}
      >
        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
          在权限卡片上选择「始终允许」后，对应工具（或路径前缀）不再弹窗确认。随时可以在这里撤销。
        </Paragraph>
        {grants.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有持久授权" />
        ) : (
          <Table
            size="small"
            rowKey="key"
            pagination={false}
            dataSource={grants}
            columns={[
              { title: '工具', dataIndex: 'tool', width: 130, render: (v: string) => <Tag>{v}</Tag> },
              {
                title: '范围',
                dataIndex: 'pathPrefix',
                render: (v?: string) => v ? <Text code style={{ fontSize: 11 }}>{v}</Text> : <Text type="secondary">全部</Text>,
              },
              {
                title: '',
                width: 90,
                render: (_: unknown, row: PermissionGrant) => (
                  <Button size="small" type="link" danger onClick={() => void revoke(row.key)}>撤销</Button>
                ),
              },
            ]}
          />
        )}
      </Card>
    </div>
  );
}

export default HooksSettings;
