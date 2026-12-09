// 定时任务面板（WorkBuddy 式「定时任务」入口）
// 任务由主进程调度执行，这里负责增删改查、启用开关与立即运行。
import React, { useCallback, useEffect, useState } from 'react';
import {
  Button, Input, Switch, Select, Modal, Popconfirm, Typography, Empty, message, Spin, Tag,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, PlayCircleOutlined, ClockCircleOutlined,
  EditOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import type { ScheduledTask } from '../../../preload/electron-api';
import { useModelStore } from '../../stores/model-store';

const { Text, Paragraph } = Typography;

/** 把秒级时间戳格式化成本地时间 */
function fmtLast(ts?: number): string {
  if (!ts) return '尚未运行';
  const d = new Date(ts * 1000);
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function newTaskDefaults(providerId: string, modelId: string): ScheduledTask {
  return {
    id: '',
    name: '',
    prompt: '',
    enabled: true,
    scheduleType: 'daily',
    time: '09:00',
    intervalMinutes: 60,
    providerId,
    modelId,
    lastRunAt: 0,
    createdAt: 0,
  };
}

interface Props {
  /** 任务结果生成后刷新会话列表（新会话才会出现在左侧） */
  onConversationsChanged?: () => void;
}

export default function ScheduledTasksPanel({ onConversationsChanged }: Props) {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<ScheduledTask | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);

  const { providers, activeProviderId, activeModelId, availableModels } = useModelStore();

  const refresh = useCallback(async () => {
    try {
      const list = await window.electronAPI?.task?.list?.() ?? [];
      setTasks(list);
    } catch {
      setTasks([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // 任务执行完成 → 刷新运行时间与会话列表。
  // 通知统一在 App 顶层处理（面板卸载时用户仍能收到），这里不再弹通知。
  useEffect(() => {
    const off = window.electronAPI?.task?.onDone?.(() => {
      void refresh();
      onConversationsChanged?.();
    });
    return () => off?.();
  }, [refresh, onConversationsChanged]);

  const openNew = () => {
    setEditing(newTaskDefaults(activeProviderId || 'deepseek', activeModelId || ''));
    setModalOpen(true);
  };

  const openEdit = (task: ScheduledTask) => {
    setEditing({ ...task });
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!editing) return;
    if (!editing.name.trim() || !editing.prompt.trim()) {
      message.error('请填写任务名称和执行内容');
      return;
    }
    if (!editing.providerId || !editing.modelId) {
      message.error('请选择任务的模型供应商与模型');
      return;
    }
    setSaving(true);
    try {
      const next = await window.electronAPI.task.save(editing);
      setTasks(next);
      setModalOpen(false);
      message.success('定时任务已保存');
    } catch (e: any) {
      message.error(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (task: ScheduledTask, enabled: boolean) => {
    const next = await window.electronAPI.task.save({ ...task, enabled });
    setTasks(next);
  };

  const handleDelete = async (id: string) => {
    await window.electronAPI.task.remove(id);
    void refresh();
  };

  const handleRunNow = async (task: ScheduledTask) => {
    setRunningId(task.id);
    try {
      const res = await window.electronAPI.task.runNow(task.id);
      if (res.success) {
        void refresh();
        // 结果会话由主进程 task:done 广播统一处理（App 弹通知，点击进入），
        // 这里不再单独 dispatch，避免「立即运行」出现双重提示 / 双重打开。
      } else {
        message.error(res.error || '执行失败');
      }
    } finally {
      setRunningId(null);
    }
  };

  // 编辑弹窗里的模型选项：跟随所选供应商
  const providerModels = availableModels.filter((m) => !editing?.providerId || m.provider === editing.providerId);

  return (
    <div className="scheduled-panel g-scroll">
      <div className="scheduled-head">
        <div>
          <div className="scheduled-title"><ClockCircleOutlined /> 定时任务</div>
          <Paragraph type="secondary" style={{ fontSize: 11, margin: '4px 0 0' }}>
            按计划自动运行提示词，结果会生成一条新会话。需保持应用运行。
          </Paragraph>
        </div>
        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={openNew}>新建</Button>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: 32 }}><Spin /></div>
      ) : tasks.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary" style={{ fontSize: 12 }}>还没有定时任务</Text>}
          style={{ marginTop: 48 }}
        >
          <Button size="small" icon={<PlusOutlined />} onClick={openNew}>创建第一个任务</Button>
        </Empty>
      ) : (
        <div className="scheduled-list">
          {tasks.map((task) => (
            <div key={task.id} className={`scheduled-item ${task.enabled ? '' : 'is-off'}`}>
              <div className="scheduled-item-top">
                <div className="scheduled-item-name">{task.name}</div>
                <Switch size="small" checked={task.enabled} onChange={(v) => void handleToggle(task, v)} />
              </div>
              <div className="scheduled-item-prompt">{task.prompt}</div>
              <div className="scheduled-item-meta">
                <Tag icon={task.scheduleType === 'daily' ? <ClockCircleOutlined /> : <ThunderboltOutlined />}>
                  {task.scheduleType === 'daily' ? `每天 ${task.time}` : `每 ${task.intervalMinutes} 分钟`}
                </Tag>
                <Text type="secondary" style={{ fontSize: 11 }}>上次：{fmtLast(task.lastRunAt)}</Text>
              </div>
              <div className="scheduled-item-actions">
                <Button
                  type="text" size="small" icon={<PlayCircleOutlined />}
                  loading={runningId === task.id}
                  onClick={() => void handleRunNow(task)}
                >立即运行</Button>
                <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openEdit(task)}>编辑</Button>
                <Popconfirm title="删除这个定时任务？" onConfirm={() => void handleDelete(task.id)}>
                  <Button type="text" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal
        title={editing?.id ? '编辑定时任务' : '新建定时任务'}
        open={modalOpen}
        onOk={() => void handleSave()}
        onCancel={() => setModalOpen(false)}
        confirmLoading={saving}
        width={480}
        destroyOnClose
      >
        {editing && (
          <div className="scheduled-form">
            <label className="scheduled-field">
              <span>任务名称</span>
              <Input
                value={editing.name}
                placeholder="例：每日新闻速览"
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              />
            </label>
            <label className="scheduled-field">
              <span>执行内容</span>
              <Input.TextArea
                rows={4}
                value={editing.prompt}
                placeholder="输入要定时执行的提示词，例：帮我搜索今天的 AI 新闻并总结成 5 条要点"
                onChange={(e) => setEditing({ ...editing, prompt: e.target.value })}
              />
            </label>
            <label className="scheduled-field">
              <span>执行频率</span>
              <Select
                value={editing.scheduleType}
                onChange={(v) => setEditing({ ...editing, scheduleType: v })}
                options={[
                  { value: 'daily', label: '每天固定时间' },
                  { value: 'interval', label: '每隔 N 分钟' },
                ]}
              />
            </label>
            {editing.scheduleType === 'daily' ? (
              <label className="scheduled-field">
                <span>执行时间</span>
                <Input
                  type="time"
                  value={editing.time}
                  onChange={(e) => setEditing({ ...editing, time: e.target.value })}
                />
              </label>
            ) : (
              <label className="scheduled-field">
                <span>间隔（分钟）</span>
                <Input
                  type="number"
                  min={1}
                  value={editing.intervalMinutes}
                  onChange={(e) => setEditing({ ...editing, intervalMinutes: Number(e.target.value) })}
                />
              </label>
            )}
            <div className="scheduled-form-row">
              <label className="scheduled-field">
                <span>供应商</span>
                <Select
                  value={editing.providerId}
                  onChange={(v) => setEditing({ ...editing, providerId: v, modelId: '' })}
                  options={providers.filter((p) => p.enabled || p.id === 'ollama').map((p) => ({ value: p.id, label: p.name }))}
                />
              </label>
              <label className="scheduled-field">
                <span>模型</span>
                <Select
                  value={editing.modelId || undefined}
                  placeholder="选择模型"
                  onChange={(v) => setEditing({ ...editing, modelId: v })}
                  options={providerModels.map((m) => ({ value: m.id, label: m.displayName }))}
                />
              </label>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
