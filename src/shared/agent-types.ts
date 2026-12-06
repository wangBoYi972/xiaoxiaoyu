/**
 * Agent 增强能力的跨进程共享契约。
 * main（AgentRunner / 内置工具）与 renderer（卡片 / store）都从这里 import，
 * 避免两边各写一份字符串字面量导致对不上。
 */

/* ---------------- Plan 模式 ---------------- */

export interface PlanStep {
  title: string;
  detail?: string;
  status: 'pending' | 'running' | 'done' | 'skipped';
}

export interface AgentPlan {
  id: string;
  /** 一句话目标 */
  goal: string;
  steps: PlanStep[];
  /** 用户是否已批准执行 */
  approved: boolean;
  createdAt: number;
}

/* ---------------- Todo 任务列表 ---------------- */

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/* ---------------- 权限分级 ---------------- */

/** low=只读/低风险，medium=写文件，high=命令/删除/外部 MCP */
export type RiskLevel = 'low' | 'medium' | 'high';

export interface PermissionRequestPayload {
  id: string;
  title: string;
  detail: string;
  /** 触发该请求的工具名 */
  tool?: string;
  risk?: RiskLevel;
}

/** "始终允许"的粒度：按工具名 或 按工具+路径前缀 */
export interface PermissionGrant {
  key: string;
  tool: string;
  /** 路径前缀；为空表示该工具全部放行 */
  pathPrefix?: string;
  createdAt: number;
}

/* ---------------- Hooks ---------------- */

export type HookEvent = 'PreToolUse' | 'PostToolUse';

export interface HookConfig {
  id: string;
  event: HookEvent;
  /** 只在该工具名匹配时触发；为空表示所有工具 */
  tool?: string;
  /** 要执行的 shell 命令；环境变量 XXY_TOOL / XXY_ARGS / XXY_RESULT 可用 */
  command: string;
  enabled: boolean;
}

/* ---------------- 子代理 ---------------- */

export interface SubAgentTask {
  id: string;
  /** 交给子代理的自然语言任务描述 */
  description: string;
  status: 'running' | 'success' | 'error';
  output?: string;
  startedAt: number;
  finishedAt?: number;
}
