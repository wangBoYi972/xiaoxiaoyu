/**
 * Agent 编排状态：Plan / Todo / 子代理。
 * 每次变更广播到所有窗口（Workbench 与独立 Agent 窗口都要同步）。
 */
import { BrowserWindow } from 'electron';
import { randomUUID } from 'crypto';
import type { AgentPlan, PlanStep, TodoItem, SubAgentTask } from '../../shared/agent-types';

export interface AgentStateSnapshot {
  plan: AgentPlan | null;
  todos: TodoItem[];
  subagents: SubAgentTask[];
}

const emptyState = (): AgentStateSnapshot => ({ plan: null, todos: [], subagents: [] });

/** 按会话隔离，key 为 conversationId；空会话用固定 key */
const states = new Map<string, AgentStateSnapshot>();
let activeKey = '__default__';

function current(): AgentStateSnapshot {
  let s = states.get(activeKey);
  if (!s) { s = emptyState(); states.set(activeKey, s); }
  return s;
}

function broadcast(): void {
  const snapshot = current();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('agent:state', snapshot);
  }
}

export function setActiveConversation(id?: string | null): void {
  activeKey = id || '__default__';
  broadcast();
}

export function getAgentState(): AgentStateSnapshot {
  return { ...current(), todos: [...current().todos], subagents: [...current().subagents] };
}

export function clearAgentState(): void {
  states.set(activeKey, emptyState());
  broadcast();
}

/* ---------------- Plan ---------------- */

export function createPlan(goal: string, steps: Array<{ title: string; detail?: string }>): AgentPlan {
  const plan: AgentPlan = {
    id: randomUUID(),
    goal,
    steps: steps.map((s): PlanStep => ({ ...s, status: 'pending' })),
    approved: false,
    createdAt: Date.now(),
  };
  current().plan = plan;
  broadcast();
  return plan;
}

export function approvePlan(approved: boolean): void {
  const plan = current().plan;
  if (!plan) return;
  plan.approved = approved;
  if (!approved) plan.steps = plan.steps.map((s) => ({ ...s, status: 'skipped' }));
  broadcast();
}

export function updatePlanStep(index: number, status: PlanStep['status']): void {
  const plan = current().plan;
  if (!plan?.steps[index]) return;
  plan.steps[index] = { ...plan.steps[index], status };
  broadcast();
}

/* ---------------- Todo ---------------- */

/** 全量替换待办列表；status 缺省视为 pending */
export function setTodos(items: Array<{ content: string; status?: TodoItem['status'] }>): TodoItem[] {
  const todos = items.map((t, i) => ({
    id: `todo-${i}-${randomUUID().slice(0, 6)}`,
    content: t.content,
    status: t.status || 'pending',
  }));
  current().todos = todos;
  broadcast();
  return todos;
}

/* ---------------- 子代理 ---------------- */

export function addSubAgent(description: string): SubAgentTask {
  const task: SubAgentTask = {
    id: randomUUID(),
    description,
    status: 'running',
    startedAt: Date.now(),
  };
  current().subagents = [...current().subagents, task];
  broadcast();
  return task;
}

export function finishSubAgent(id: string, status: 'success' | 'error', output: string): void {
  const s = current();
  const task = s.subagents.find((t) => t.id === id);
  if (!task) return;
  task.status = status;
  task.output = output.slice(0, 4000);
  task.finishedAt = Date.now();
  s.subagents = [...s.subagents];
  broadcast();
}
