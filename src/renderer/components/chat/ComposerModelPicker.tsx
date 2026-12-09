// 输入区底部的紧凑模型选择器（参考 WorkBuddy/ZCode 输入框右下角的模型 chip）
// 供应商首字母图标 + 模型名，点开 Popover 选供应商/模型、加自定义模型、进模型设置。
import React, { useState } from 'react';
import { Popover, Input, Button, Typography, Tag, message } from 'antd';
import { DownOutlined, PlusOutlined, SettingOutlined } from '@ant-design/icons';
import { useModelStore } from '../../stores/model-store';
import { useSettingsStore } from '../../stores/settings-store';

const { Text } = Typography;

export default function ComposerModelPicker() {
  const {
    activeProviderId, activeModelId, providers, availableModels,
    setActiveProvider, setActiveModel, addCustomModel,
  } = useModelStore();
  const openSettingsTab = useSettingsStore((s) => s.openSettingsTab);

  const [open, setOpen] = useState(false);
  const [customModel, setCustomModel] = useState('');

  const activeProvider = providers.find((p) => p.id === activeProviderId);
  const activeModel = availableModels.find((m) => m.id === activeModelId)
    ?? availableModels.find((m) => m.id === activeModelId);
  const modelLabel = activeModel?.displayName || activeModelId || '选择模型';
  // 参考图用供应商首字母做图标（例：Z GLM-5.3-Flash）
  const providerLetter = (activeProvider?.name || activeProviderId || 'A').trim().charAt(0).toUpperCase();

  const submitCustomModel = async () => {
    const id = customModel.trim();
    if (!id) return;
    await addCustomModel(activeProviderId, id);
    setCustomModel('');
    void message.success(`已添加模型：${id}`);
  };

  const providerOptions = providers
    .filter((p) => p.enabled || p.id === 'ollama')
    .map((p) => ({ value: p.id, label: p.name }));

  const modelOptions = availableModels
    .filter((m) => !activeProviderId || m.provider === activeProviderId)
    .map((m) => ({ value: m.id, displayName: m.displayName, id: m.id }));

  const content = (
    <div className="model-picker-card" style={{ width: 300 }}>
      <div className="model-picker-row">
        <Text style={{ fontSize: 12, color: 'var(--text-secondary)', minWidth: 44 }}>供应商</Text>
        <select
          className="model-picker-select"
          value={activeProviderId}
          onChange={(e) => { setActiveProvider(e.target.value); setActiveModel(''); }}
        >
          {providerOptions.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
      </div>
      <div className="model-picker-row">
        <Text style={{ fontSize: 12, color: 'var(--text-secondary)', minWidth: 44 }}>模型</Text>
        <select
          className="model-picker-select"
          value={activeModelId || ''}
          onChange={(e) => setActiveModel(e.target.value)}
        >
          <option value="" disabled>选择模型</option>
          {modelOptions.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
        </select>
      </div>
      {activeModel && (
        <div className="model-picker-tags">
          {activeModel.supportsTools ? <Tag>工具调用</Tag> : <Tag>仅问答</Tag>}
          {activeModel.supportsVision && <Tag>视觉</Tag>}
          {activeModel.supportsThinking && <Tag>推理</Tag>}
        </div>
      )}
      <div className="model-picker-row" style={{ marginTop: 8 }}>
        <Input
          size="small"
          placeholder="手填模型 ID（中转站用）"
          value={customModel}
          onChange={(e) => setCustomModel(e.target.value)}
          onPressEnter={() => void submitCustomModel()}
        />
        <Button size="small" icon={<PlusOutlined />} onClick={() => void submitCustomModel()}>添加</Button>
      </div>
      <Button
        type="link"
        size="small"
        icon={<SettingOutlined />}
        style={{ paddingLeft: 0, marginTop: 4 }}
        onClick={() => { setOpen(false); openSettingsTab('models'); }}
      >模型设置</Button>
    </div>
  );

  return (
    <Popover
      content={content}
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      placement="topRight"
      overlayClassName="model-picker-popover"
    >
      <button type="button" className="composer-model-picker" title={`当前模型：${activeProvider?.name || activeProviderId} · ${modelLabel}`}>
        <span className="composer-model-letter">{providerLetter}</span>
        <span className="composer-model-name">{modelLabel}</span>
        <DownOutlined className="composer-model-caret" />
      </button>
    </Popover>
  );
}
