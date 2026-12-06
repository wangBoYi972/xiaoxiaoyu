import api from '../../../api';
import React, { useEffect, useState } from 'react';
import { Button, Card, Statistic, Table, Typography, message } from 'antd';

const { Text } = Typography;

interface UsageRow {
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  calls?: number;
  createdAt?: number;
  interrupted?: boolean;
  costUsd?: number;
}

interface UsageSummary {
  today: { inputTokens: number; outputTokens: number };
  week: { inputTokens: number; outputTokens: number };
  all: { inputTokens: number; outputTokens: number };
  costUsd?: number;
  byModel: UsageRow[];
  recent: UsageRow[];
  byConversation: Array<{ conversationId: string; calls: number; inputTokens: number; outputTokens: number }>;
}

function total(usage?: { inputTokens: number; outputTokens: number }) {
  return (usage?.inputTokens || 0) + (usage?.outputTokens || 0);
}

export function UsageSettings() {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      setSummary(await api.getUsageSummary());
    } catch (error) {
      void message.error(`加载用量统计失败：${(error as Error)?.message || '未知错误'}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <Text strong>Token 消耗</Text>
        <Button size="small" onClick={() => void load()} loading={loading}>刷新</Button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 16 }}>
        <Card size="small"><Statistic title="近 24 小时" value={total(summary?.today)} suffix="tokens" /></Card>
        <Card size="small"><Statistic title="近 7 天" value={total(summary?.week)} suffix="tokens" /></Card>
        <Card size="small"><Statistic title="累计" value={total(summary?.all)} suffix="tokens" /></Card>
      </div>
      <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
        输入 {summary?.all.inputTokens || 0} · 输出 {summary?.all.outputTokens || 0}
        {' · '}估算成本 ${(summary?.costUsd || 0).toFixed(4)}
      </Text>
      <Table
        size="small"
        pagination={false}
        rowKey={(row) => `${row.providerId}:${row.modelId}`}
        dataSource={summary?.byModel || []}
        columns={[
          { title: '供应商', dataIndex: 'providerId' },
          { title: '模型', dataIndex: 'modelId' },
          { title: '次数', dataIndex: 'calls' },
          { title: '输入', dataIndex: 'inputTokens' },
          { title: '输出', dataIndex: 'outputTokens' },
          {
            title: '成本', dataIndex: 'costUsd',
            render: (v?: number) => v ? `$${v.toFixed(4)}` : '—',
          },
        ]}
      />
      <Text strong style={{ display: 'block', margin: '16px 0 8px' }}>按对话</Text>
      <Table
        size="small"
        pagination={false}
        rowKey={(row) => row.conversationId || 'none'}
        dataSource={summary?.byConversation || []}
        columns={[
          { title: '对话', dataIndex: 'conversationId', ellipsis: true },
          { title: '次数', dataIndex: 'calls' },
          { title: '输入', dataIndex: 'inputTokens' },
          { title: '输出', dataIndex: 'outputTokens' },
        ]}
      />
      <Text strong style={{ display: 'block', margin: '16px 0 8px' }}>最近调用</Text>
      <Table
        size="small"
        pagination={false}
        rowKey={(row) => `${row.createdAt}-${row.modelId}`}
        dataSource={summary?.recent || []}
        columns={[
          { title: '时间', dataIndex: 'createdAt', render: (value: number) => value ? new Date(value * 1000).toLocaleString() : '' },
          { title: '模型', dataIndex: 'modelId' },
          { title: '输入', dataIndex: 'inputTokens' },
          { title: '输出', dataIndex: 'outputTokens' },
          { title: '状态', dataIndex: 'interrupted', render: (value: boolean) => value ? '中断' : '完成' },
        ]}
      />
    </div>
  );
}
