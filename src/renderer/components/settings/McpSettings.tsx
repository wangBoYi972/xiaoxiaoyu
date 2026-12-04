import React, { useCallback, useEffect, useState } from 'react';
import {
  Button, Card, Tag, Space, Typography, message, Popconfirm,
  Modal, Form, Input, Alert, Spin, Tooltip,
} from 'antd';
import {
  PlusOutlined, PlayCircleOutlined, PauseCircleOutlined, DeleteOutlined,
  CloudServerOutlined, ApiOutlined, ReloadOutlined, WarningOutlined,
} from '@ant-design/icons';

const { Text, Paragraph } = Typography;
const { TextArea } = Input;

interface ServerInfo {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  disabled: boolean;
  status: 'running' | 'stopped' | 'error';
  toolCount: number;
}

interface McpBridge {
  listServers: () => Promise<ServerInfo[]>;
  addServer: (s: { name: string; command: string; args?: string[]; env?: Record<string, string> }) =>
    Promise<{ ok: boolean; error?: string; toolCount?: number }>;
  removeServer: (id: string) => Promise<{ ok: boolean; error?: string }>;
  toggleServer: (id: string, enabled: boolean) => Promise<{ ok: boolean; error?: string; toolCount?: number }>;
  listTools: () => Promise<Array<{ serverId: string; name: string }>>;
}

/** 与服务端 ALLOWED_MCP_COMMANDS 保持一致，添加前先本地拦一次 */
const ALLOWED_COMMANDS = ['node', 'python', 'python3', 'npx', 'uvx', 'docker', 'kubectl', 'git'];

/** 带引号的参数拆分：`-y @x/y --root "C:\My Dir"` → ['-y','@x/y','--root','C:\My Dir'] */
function parseArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 每行 KEY=VALUE → 对象 */
function parseEnv(input: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const raw of input.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function baseName(command: string): string {
  return command.split(/[/\\]/).pop() || command;
}

const STATUS_META: Record<ServerInfo['status'], { color: string; label: string; dot: string }> = {
  running: { color: 'green', label: '运行中', dot: '#52c41a' },
  error: { color: 'red', label: '启动失败', dot: '#ff4d4f' },
  stopped: { color: 'default', label: '已停止', dot: '#bfbfbf' },
};

export function McpSettings() {
  const [servers, setServers] = useState<ServerInfo[]>([]);
  const [toolCount, setToolCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm();

  const bridge = (window as unknown as { electronAPI?: { mcp?: McpBridge } }).electronAPI?.mcp;

  const load = useCallback(async () => {
    if (!bridge) { setLoading(false); return; }
    setLoading(true);
    try {
      const list = await bridge.listServers();
      setServers(Array.isArray(list) ? list : []);
      const tools = await bridge.listTools();
      setToolCount(Array.isArray(tools) ? tools.length : 0);
    } catch (e) {
      message.error(`读取 MCP 配置失败：${(e as Error).message || e}`);
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => { void load(); }, [load]);

  const handleToggle = async (server: ServerInfo) => {
    if (!bridge) return;
    const enable = server.disabled;
    setBusyId(server.id);
    try {
      const r = await bridge.toggleServer(server.id, enable);
      if (!r?.ok) {
        message.error(r?.error || '启动失败，请检查命令与参数');
      } else {
        message.success(`${server.name} 已${enable ? '启动' : '停止'}`);
      }
      await load();
    } catch (e) {
      message.error(`操作失败：${(e as Error).message || e}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (server: ServerInfo) => {
    if (!bridge) return;
    setBusyId(server.id);
    try {
      const r = await bridge.removeServer(server.id);
      if (!r?.ok) message.error(r?.error || '删除失败');
      else message.success(`已删除 ${server.name}`);
      await load();
    } catch (e) {
      message.error(`删除失败：${(e as Error).message || e}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmit = async () => {
    if (!bridge) return;
    let values: { name: string; command: string; args?: string; env?: string };
    try {
      values = await form.validateFields();
    } catch {
      return;
    }

    const name = values.name.trim();
    const command = values.command.trim();
    const bin = baseName(command);
    if (!ALLOWED_COMMANDS.includes(bin)) {
      message.error(`命令 "${bin}" 不在白名单内（${ALLOWED_COMMANDS.join(' / ')}）`);
      return;
    }
    if (servers.some((s) => s.id === name)) {
      message.error(`已存在同名服务器 "${name}"`);
      return;
    }

    setSubmitting(true);
    try {
      const r = await bridge.addServer({
        name,
        command,
        args: parseArgs(values.args || ''),
        env: parseEnv(values.env || ''),
      });
      if (!r?.ok) {
        message.error(`添加失败：${r?.error || '未知错误'}`);
        return;
      }
      message.success(`${name} 已添加并启动（${r.toolCount ?? 0} 个工具）`);
      setModalOpen(false);
      form.resetFields();
      await load();
    } catch (e) {
      message.error(`添加失败：${(e as Error).message || e}`);
    } finally {
      setSubmitting(false);
    }
  };

  if (!bridge) {
    return (
      <div style={{ padding: '32px 20px' }}>
        <Alert
          type="warning"
          showIcon
          message="当前环境不支持 MCP"
          description="MCP 服务器需要在桌面客户端中运行。浏览器 / Web 版没有主进程，无法拉起 stdio 子进程。"
        />
      </div>
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <Text strong style={{ fontSize: 15 }}>
          <CloudServerOutlined style={{ marginRight: 8, color: '#722ed1' }} />
          MCP 服务器管理
        </Text>
        <Space size={8}>
          {toolCount > 0 && (
            <Tag color="purple" style={{ borderRadius: 6, fontSize: 11, margin: 0 }}>
              已加载 {toolCount} 个工具
            </Tag>
          )}
          <Tooltip title="重新读取配置与状态">
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}
              style={{ borderRadius: 10 }} />
          </Tooltip>
          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}
            style={{ borderRadius: 10, background: 'linear-gradient(135deg, #722ed1, #b37feb)', border: 'none', fontWeight: 500 }}>
            添加服务器
          </Button>
        </Space>
      </div>

      <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 16, lineHeight: 1.6, padding: '10px 14px', borderRadius: 10, background: 'rgba(114,46,209,0.04)', border: '1px solid rgba(114,46,209,0.1)' }}>
        MCP (Model Context Protocol) 让 AI 能够访问文件系统、数据库、API 等外部工具。
        配置与 Claude Desktop 的 <Text code style={{ fontSize: 11 }}>mcpServers</Text> 写法一致，
        命令仅允许 {ALLOWED_COMMANDS.join(' / ')}。
      </Paragraph>

      <Spin spinning={loading}>
        {servers.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '40px 20px' }}>
            <ApiOutlined style={{ fontSize: 48, color: '#d9d9d9', marginBottom: 16 }} />
            <Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 8 }}>
              还没有配置 MCP 服务器
            </Paragraph>
            <Paragraph type="secondary" style={{ fontSize: 11, marginBottom: 16 }}>
              添加后，这些工具会一并注入到 Agent 的工具池，模型可以直接调用。
              <br />示例：<Text code style={{ fontSize: 11 }}>npx -y @modelcontextprotocol/server-filesystem D:\work</Text>
            </Paragraph>
            <Button size="small" icon={<PlusOutlined />} onClick={() => setModalOpen(true)} style={{ borderRadius: 10 }}>
              添加第一个服务器
            </Button>
          </div>
        ) : (
          <div>
            {servers.map((server) => {
              const meta = STATUS_META[server.status] || STATUS_META.stopped;
              return (
                <Card key={server.id} size="small" className="glass-card"
                  style={{ marginBottom: 8 }}
                  styles={{ body: { padding: 14 } }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Space>
                      <span style={{
                        width: 8, height: 8, borderRadius: '50%', display: 'inline-block',
                        background: meta.dot,
                        boxShadow: server.status === 'running' ? '0 0 6px rgba(82,196,26,0.5)' : 'none',
                      }} />
                      <Text strong>{server.name}</Text>
                      <Tag color={meta.color} style={{ borderRadius: 6, fontSize: 10 }}>{meta.label}</Tag>
                      {server.status === 'running' && (
                        <Text type="secondary" style={{ fontSize: 11 }}>{server.toolCount} 个工具</Text>
                      )}
                      {server.disabled && (
                        <Text type="secondary" style={{ fontSize: 11 }}>已禁用（不随启动加载）</Text>
                      )}
                    </Space>
                    <Space>
                      <Tooltip title={server.disabled ? '启用并启动' : '停止'}>
                        <Button type="text" size="small"
                          loading={busyId === server.id}
                          icon={server.disabled ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
                          onClick={() => void handleToggle(server)}
                          style={{ borderRadius: 8 }} />
                      </Tooltip>
                      <Popconfirm title={`确定删除 "${server.name}"？`} description="会同时停止进程并从配置文件中移除"
                        onConfirm={() => void handleDelete(server)}>
                        <Button type="text" size="small" danger icon={<DeleteOutlined />} style={{ borderRadius: 8 }} />
                      </Popconfirm>
                    </Space>
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <Text type="secondary" code style={{ fontSize: 11 }}>
                      {server.command} {(server.args || []).join(' ')}
                    </Text>
                  </div>
                  {server.status === 'error' && (
                    <div style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 11, color: '#ff4d4f' }}>
                        <WarningOutlined style={{ marginRight: 4 }} />
                        进程没起来，检查命令是否存在、参数是否正确（日志见 app-*.log）
                      </Text>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </Spin>

      <Modal
        title="添加 MCP 服务器"
        open={modalOpen}
        onCancel={() => { setModalOpen(false); form.resetFields(); }}
        onOk={() => void handleSubmit()}
        confirmLoading={submitting}
        okText="添加并启动"
        cancelText="取消"
        width={560}
      >
        <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '给这个服务器起个名字' }]}
            extra="仅作标识用，不能重复">
            <Input placeholder="filesystem" style={{ borderRadius: 8 }} />
          </Form.Item>
          <Form.Item name="command" label="启动命令" rules={[{ required: true, message: '填写可执行命令' }]}
            extra={`白名单：${ALLOWED_COMMANDS.join(' / ')}`}>
            <Input placeholder="npx" style={{ borderRadius: 8 }} />
          </Form.Item>
          <Form.Item name="args" label="参数"
            extra="空格分隔，路径含空格时用双引号包起来">
            <TextArea rows={2} placeholder="-y @modelcontextprotocol/server-filesystem D:\work"
              style={{ borderRadius: 8, fontSize: 12, fontFamily: 'ui-monospace, monospace' }} />
          </Form.Item>
          <Form.Item name="env" label="环境变量（可选）"
            extra="每行一个 KEY=VALUE，例如 API_KEY=xxx">
            <TextArea rows={2} placeholder="GITHUB_TOKEN=ghp_xxx"
              style={{ borderRadius: 8, fontSize: 12, fontFamily: 'ui-monospace, monospace' }} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
