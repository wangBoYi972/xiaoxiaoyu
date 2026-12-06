import { create } from 'zustand';
import type { AgentPlan, TodoItem, SubAgentTask } from '../../shared/agent-types';

interface AgentStateStore {
  plan: AgentPlan | null;
  todos: TodoItem[];
  subagents: SubAgentTask[];
  apply: (state: { plan: AgentPlan | null; todos: TodoItem[]; subagents: SubAgentTask[] }) => void;
  reset: () => void;
}

export const useAgentStateStore = create<AgentStateStore>((set) => ({
  plan: null,
  todos: [],
  subagents: [],
  apply: (state) => set({
    plan: state.plan || null,
    todos: Array.isArray(state.todos) ? state.todos : [],
    subagents: Array.isArray(state.subagents) ? state.subagents : [],
  }),
  reset: () => set({ plan: null, todos: [], subagents: [] }),
}));

/** 在主进程状态广播到来时调用一次即可（App 挂载时） */
export function subscribeAgentState(): () => void {
  return window.electronAPI?.onAgentState?.((state) => useAgentStateStore.getState().apply(state))
    ?? (() => {});
}
