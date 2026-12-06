import React from 'react';
import { Button, Progress, Tag, Typography } from 'antd';
import {
  CheckCircleFilled, ClockCircleOutlined, CloseCircleFilled,
  LoadingOutlined, SyncOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { useAgentStateStore } from '../../stores/agent-state-store';

const { Text } = Typography;

/**
 * Agent 编排状态面板：计划 / 任务清单 / 子代理。
 * 挂在消息流末尾（最后一条消息之后），跟着聊天滚动，不钉在顶部。
 */
export function AgentOrchestrationPanel() {
  const plan = useAgentStateStore((s) => s.plan);
  const todos = useAgentStateStore((s) => s.todos);
  const subagents = useAgentStateStore((s) => s.subagents);

  if (!plan && todos.length === 0 && subagents.length === 0) return null;

  const doneCount = todos.filter((t) => t.status === 'completed').length;
  const planDone = plan?.steps.filter((s) => s.status === 'done').length ?? 0;

  return (
    <div className="agent-orchestration g-panel g-sheen">
      {plan && (
        <div className="orch-section">
          <div className="orch-title">
            <ThunderboltOutlined /> 执行计划
            {plan.approved
              ? <Tag color="green" className="orch-tag">已批准</Tag>
              : <Tag color="orange" className="orch-tag">待批准</Tag>}
          </div>
          <div className="orch-goal">{plan.goal}</div>
          <ol className="orch-steps">
            {plan.steps.map((step, i) => (
              <li key={i} className={`orch-step is-${step.status}`}>
                <span className="orch-step-icon">
                  {step.status === 'done' ? <CheckCircleFilled />
                    : step.status === 'running' ? <LoadingOutlined />
                    : step.status === 'skipped' ? <CloseCircleFilled />
                    : <ClockCircleOutlined />}
                </span>
                <span>
                  <Text strong={step.status === 'running'}>{step.title}</Text>
                  {step.detail && <div className="orch-step-detail">{step.detail}</div>}
                </span>
              </li>
            ))}
          </ol>
          {!plan.approved && (
            <div className="orch-actions">
              <Button type="primary" size="small" onClick={() => window.electronAPI?.respondAgentPlan?.(true)}>
                批准并执行
              </Button>
              <Button size="small" onClick={() => window.electronAPI?.respondAgentPlan?.(false)}>
                要求修改
              </Button>
            </div>
          )}
        </div>
      )}

      {todos.length > 0 && (
        <div className="orch-section">
          <div className="orch-title">
            <SyncOutlined /> 任务进度
            <span className="orch-count">{doneCount}/{todos.length}</span>
          </div>
          <Progress percent={todos.length ? Math.round(doneCount / todos.length * 100) : 0} size="small" showInfo={false} />
          <ul className="orch-todos">
            {todos.map((t) => (
              <li key={t.id} className={`orch-todo is-${t.status}`}>
                {t.status === 'completed' ? <CheckCircleFilled /> : t.status === 'in_progress' ? <LoadingOutlined /> : <ClockCircleOutlined />}
                <span>{t.content}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {subagents.length > 0 && (
        <div className="orch-section">
          <div className="orch-title"><ThunderboltOutlined /> 子代理</div>
          {subagents.map((s) => (
            <div key={s.id} className="orch-subagent">
              <div className="orch-subagent-head">
                {s.status === 'running' ? <LoadingOutlined /> : s.status === 'success' ? <CheckCircleFilled /> : <CloseCircleFilled />}
                <Text ellipsis style={{ flex: 1 }}>{s.description}</Text>
                <Tag color={s.status === 'success' ? 'green' : s.status === 'error' ? 'red' : 'blue'}>
                  {s.status === 'running' ? '运行中' : s.status === 'success' ? '完成' : '失败'}
                </Tag>
              </div>
              {s.output && <pre className="orch-subagent-output">{s.output}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
