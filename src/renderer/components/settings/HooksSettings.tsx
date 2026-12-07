import React, { useCallback, useEffect, useState } from 'react';
import {
  Button, Card, Empty, Input, InputNumber, Popconfirm, Select, Space, Switch, Table, Tag, Typography, message,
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

type PermissionMode = 'read-only' | 'workspace-write' | 'full';

interface PermissionRule {
  tool: string;
  pattern?: string;
  effect: 'allow' | 'deny';
}

const PERMISSION_MODES: Array<{ value: PermissionMode; label: string; desc: string }> = [
  {
    value: 'read-only',
    label: '只读',
    desc: '只能浏览和搜索代码，任何写文件、执行命令、启动进程都会被直接拒绝，连弹窗都不会出现。',
  },
  {
    value: 'workspace-write',
    label: '工作区写入（推荐）',
    desc: '可以改工作区内的文件，但每次写入和执行命令都需要你确认。',
  },
  {
    value: 'full',
    label: '完全授权',
    desc: '工作区内改文件不再逐次确认（仍受路径限制）；执行命令与启动进程依然会确认。',
  },
];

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
  const [permMode, setPermMode] = useState<PermissionMode>('workspace-write');
  const [skillScope, setSkillScope] = useState<'strict' | 'grant'>('strict');
  const [allowText, setAllowText] = useState('');
  const [otherRules, setOtherRules] = useState<PermissionRule[]>([]);
  const [samplingCalls, setSamplingCalls] = useState(3);
  const [samplingTokens, setSamplingTokens] = useState(8192);

  useEffect(() => {
    void api?.getSetting?.('agent:auto_commit').then((v: string | null) => {
      setAutoCommit(v === 'true');
    });
    void api?.getSetting?.('agent:sampling_max_calls').then((v: string | null) => {
      const n = parseInt(String(v ?? ''), 10);
      if (Number.isFinite(n) && n >= 0) setSamplingCalls(n);
    });
    void api?.getSetting?.('agent:sampling_max_tokens').then((v: string | null) => {
      const n = parseInt(String(v ?? ''), 10);
      if (Number.isFinite(n) && n >= 1) setSamplingTokens(n);
    });
    void api?.getSetting?.('agent:permission_mode').then((v: string | null) => {
      if (v === 'read-only' || v === 'workspace-write' || v === 'full') setPermMode(v);
    });
    void api?.getSetting?.('agent:skill_scope').then((v: string | null) => {
      setSkillScope(v === 'grant' ? 'grant' : 'strict');
    });
    void api?.getSetting?.('agent:permission_rules').then((v: string | null) => {
      if (!v) return;
      try {
        const parsed = JSON.parse(v);
        if (!Array.isArray(parsed)) return;
        const allow = parsed.filter((r: PermissionRule) => r?.tool === 'run_command' && r?.effect === 'allow');
        setAllowText(allow.map((r: PermissionRule) => r.pattern || '').filter(Boolean).join('\n'));
        setOtherRules(parsed.filter((r: PermissionRule) => !(r?.tool === 'run_command' && r?.effect === 'allow')));
      } catch { /* 配置损坏时按空处理 */ }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 命令白名单用多行正则维护，保存时与其它规则合并 */
  const saveAllowList = (text: string) => {
    setAllowText(text);
    const patterns = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const rules: PermissionRule[] = [
      ...otherRules,
      ...patterns.map((pattern) => ({ tool: 'run_command', pattern, effect: 'allow' as const })),
    ];
    void api?.setSetting?.('agent:permission_rules', JSON.stringify(rules));
  };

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
      enabled: false, // 默认不启用，填好命令后再手动打开，避免空命令钩子反复报错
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
        title={<Space><SafetyCertificateOutlined />Agent 权限</Space>}
      >
        <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
          控制 Agent 能做什么。只读模式下写操作会被<Text strong>直接拒绝</Text>，连弹窗都不会出现。
        </Paragraph>
        <Select
          value={permMode}
          style={{ width: '100%' }}
          options={PERMISSION_MODES.map((m) => ({ value: m.value, label: m.label }))}
          onChange={(v: PermissionMode) => {
            setPermMode(v);
            void api?.setSetting?.('agent:permission_mode', v);
            message.success(`权限已切换为「${PERMISSION_MODES.find((m) => m.value === v)?.label}」`);
          }}
        />
        <Paragraph type="secondary" style={{ fontSize: 12, margin: '8px 0 0' }}>
          {PERMISSION_MODES.find((m) => m.value === permMode)?.desc}
        </Paragraph>

        <div style={{ marginTop: 16 }}>
          <Text style={{ fontSize: 12 }}>技能 allowed-tools 语义</Text>
          <Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 6px' }}>
            技能里的 <Text code>allowed-tools</Text> 是「白名单」还是「免确认名单」。
            <Text strong>严格</Text>：技能没声明的副作用工具直接被拒绝（推荐，和 Claude Code 一致）；
            <Text strong>仅免确认</Text>：没声明的工具仍可用，只是照样弹窗。
          </Paragraph>
          <Select
            value={skillScope}
            style={{ width: '100%' }}
            options={[
              { value: 'strict', label: '严格（白名单，范围外拒绝）' },
              { value: 'grant', label: '仅免确认（范围外仍弹窗）' },
            ]}
            onChange={(v: 'strict' | 'grant') => {
              setSkillScope(v);
              void api?.setSetting?.('agent:skill_scope', v);
              message.success(`技能授权已切换为「${v === 'strict' ? '严格' : '仅免确认'}」`);
            }}
          />
        </div>

        <div style={{ marginTop: 16 }}>
          <Text style={{ fontSize: 12 }}>MCP sampling 配额（每轮）</Text>
          <Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 6px' }}>
            MCP 服务器可以反过来借用你的模型（sampling），这会真实消耗额度。
            权限里的「完全授权」只是允许它花，这里限制它能花多少。
            次数填 <Text code>0</Text> 表示完全禁止。
          </Paragraph>
          <Space size={10} wrap>
            <Space size={6}>
              <Text style={{ fontSize: 12 }}>次数</Text>
              <InputNumber
                min={0}
                max={50}
                value={samplingCalls}
                style={{ width: 88 }}
                onChange={(v) => {
                  const n = typeof v === 'number' ? v : 0;
                  setSamplingCalls(n);
                  void api?.setSetting?.('agent:sampling_max_calls', String(n));
                }}
              />
            </Space>
            <Space size={6}>
              <Text style={{ fontSize: 12 }}>Token 上限</Text>
              <InputNumber
                min={1}
                max={200000}
                step={1024}
                value={samplingTokens}
                style={{ width: 120 }}
                onChange={(v) => {
                  const n = typeof v === 'number' ? v : 8192;
                  setSamplingTokens(n);
                  void api?.setSetting?.('agent:sampling_max_tokens', String(n));
                }}
              />
            </Space>
          </Space>
        </div>

        <div style={{ marginTop: 16 }}>
          <Text style={{ fontSize: 12 }}>命令免确认白名单</Text>
          <Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 6px' }}>
            每行一个正则，命中的命令不再弹窗（例如 <Text code>^npm run (build|test)</Text>）。
            留空表示全部需要确认；白名单只影响“是否弹窗”，不会绕过只读模式。
          </Paragraph>
          <Input.TextArea
            value={allowText}
            onChange={(e) => setAllowText(e.target.value)}
            onBlur={() => saveAllowList(allowText)}
            placeholder={'^npm run (build|test)\n^git (status|diff|log)'}
            autoSize={{ minRows: 2, maxRows: 5 }}
            style={{ fontSize: 12, fontFamily: 'var(--font-mono, monospace)' }}
          />
        </div>
      </Card>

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
