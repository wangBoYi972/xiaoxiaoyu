/**
 * Agent 权限分级。
 *
 * 之前只有「每个操作弹一次窗」这一条路：要么烦到用户无脑点允许，要么拒绝后寸步难行。
 * 这里分三档 + 规则白名单，把「信任」变成可配置的连续量：
 *
 *   read-only        只读。任何写入 / 命令 / 进程都直接拒绝，连弹窗都不给。
 *   workspace-write  默认档。工作区内写入与命令需要确认；纯读取免确认。
 *   full             工作区内写入免确认（仍受路径沙箱约束），命令仍确认。
 *
 * 规则（rules）用于免掉重复确认，例如 `npm run build` 每次都弹很烦：
 *   { tool: 'run_command', pattern: '^npm run (build|test)', effect: 'allow' }
 * deny 永远优先于 allow，且 deny 优先于 mode。
 */
import { getDatabase, saveDatabase } from '../store/database';
import { logger } from '../utils/logger';
import { skillAllowsTool, skillAllowsCommand, skillAllowsMcpTool, skillHasMcpGrant, type SkillGrant } from './skill-loader';

export type PermissionMode = 'read-only' | 'workspace-write' | 'full';

/**
 * 技能的 allowed-tools 语义。
 *   strict  白名单：技能声明了 allowed-tools 后，没声明的工具一律拒绝（推荐，接近 Claude Code）
 *   grant   仅免确认：没声明的工具仍可用，只是照样弹窗（旧行为）
 * 若技能根本没声明 allowed-tools，两种模式都按「不限制」处理。
 */
export type SkillScope = 'strict' | 'grant';

export interface PermissionRule {
  tool: string;
  /** 正则，匹配命令或路径；省略表示该工具全部适用 */
  pattern?: string;
  effect: 'allow' | 'deny';
}

export interface PermissionConfig {
  mode: PermissionMode;
  rules: PermissionRule[];
  /** 省略时按 strict 处理 */
  skillScope?: SkillScope;
}

const MODE_KEY = 'agent:permission_mode';
const RULES_KEY = 'agent:permission_rules';
const SKILL_SCOPE_KEY = 'agent:skill_scope';

const DEFAULT_CONFIG: PermissionConfig = { mode: 'workspace-write', rules: [], skillScope: 'strict' };

/** 测试用：绕开数据库直接注入配置（生产代码不要用） */
let testOverride: PermissionConfig | null = null;
export function __setPermissionConfigForTest(config: PermissionConfig | null): void {
  testOverride = config;
}

/** 这些工具无论如何都不改变文件系统以外的状态，只读档也放行 */
const READ_ONLY_TOOLS = new Set([
  'list_dir', 'read_file', 'search_files', 'search_codebase', 'build_codebase_index',
  'git_status', 'git_diff', 'git_log', 'list_processes', 'read_process_output',
  'web_fetch', 'web_search', 'run_diagnostics', 'list_skills', 'use_skill',
  'mcp_list_tools', 'mcp_list_resources', 'mcp_read_resource', 'mcp_list_prompts', 'mcp_get_prompt',
  'mcp_complete', 'mcp_server_logs',
]);

/** 有副作用的工具 */
const MUTATING_TOOLS = new Set([
  'write_file', 'edit_file', 'apply_patch', 'git_commit', 'git_create_branch',
  'run_command', 'start_process', 'kill_process',
]);

function readSetting(key: string): string | null {
  try {
    const db = getDatabase();
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    stmt.bind([key]);
    if (stmt.step()) {
      const value = stmt.getAsObject().value as string;
      stmt.free();
      return value ?? null;
    }
    stmt.free();
  } catch {
    // 数据库未就绪（测试环境 / 启动早期）时退回默认值，不能让权限检查把对话打死
  }
  return null;
}

function writeSetting(key: string, value: string): void {
  try {
    const db = getDatabase();
    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, value]);
    saveDatabase();
  } catch (error: any) {
    logger.warn(`写入权限设置失败: ${error?.message || String(error)}`);
  }
}

export function getPermissionConfig(): PermissionConfig {
  if (testOverride) return testOverride;
  const rawMode = readSetting(MODE_KEY);
  const mode: PermissionMode = rawMode === 'read-only' || rawMode === 'full' || rawMode === 'workspace-write'
    ? rawMode
    : DEFAULT_CONFIG.mode;

  let rules: PermissionRule[] = [];
  const rawRules = readSetting(RULES_KEY);
  if (rawRules) {
    try {
      const parsed = JSON.parse(rawRules);
      if (Array.isArray(parsed)) {
        rules = parsed.filter((r: any) =>
          r && typeof r.tool === 'string' && (r.effect === 'allow' || r.effect === 'deny'),
        ).slice(0, 200);
      }
    } catch { /* 配置损坏时按无规则处理 */ }
  }

  const rawScope = readSetting(SKILL_SCOPE_KEY);
  const skillScope: SkillScope = rawScope === 'grant' ? 'grant' : 'strict';
  return { mode, rules, skillScope };
}

export function getSkillScope(): SkillScope {
  return getPermissionConfig().skillScope || 'strict';
}

export function setSkillScope(scope: SkillScope): void {
  if (scope !== 'strict' && scope !== 'grant') throw new Error(`未知技能授权范围: ${scope}`);
  writeSetting(SKILL_SCOPE_KEY, scope);
  logger.info(`技能 allowed-tools 语义切换为 ${scope}`);
}

export function setPermissionMode(mode: PermissionMode): void {
  if (!['read-only', 'workspace-write', 'full'].includes(mode)) {
    throw new Error(`未知权限模式: ${mode}`);
  }
  writeSetting(MODE_KEY, mode);
  logger.info(`Agent 权限模式切换为 ${mode}`);
}

export function setPermissionRules(rules: PermissionRule[]): void {
  const clean = (rules || []).filter((r) =>
    r && typeof r.tool === 'string' && (r.effect === 'allow' || r.effect === 'deny'),
  ).slice(0, 200);
  writeSetting(RULES_KEY, JSON.stringify(clean));
}

export interface PermissionSubject {
  tool: string;
  /** 命令文本或文件路径，用于和规则里的 pattern 匹配 */
  target?: string;
  /** 批量操作时的多个路径 */
  targets?: string[];
  /** 是否属于工作区内的写入（apply_patch / edit_file 等已通过沙箱校验） */
  insideWorkspace?: boolean;
}

export interface PermissionDecision {
  allowed: boolean;
  /** 是否需要弹窗确认；false 表示按规则或模式直接放行 */
  needsConfirm: boolean;
  reason?: string;
}

function ruleMatches(rule: PermissionRule, subject: PermissionSubject): boolean {
  if (rule.tool !== subject.tool && rule.tool !== '*') return false;
  if (!rule.pattern) return true;

  let regex: RegExp;
  try {
    regex = new RegExp(rule.pattern);
  } catch {
    return false;
  }
  const candidates = [
    subject.target,
    ...(subject.targets || []),
  ].filter(Boolean) as string[];
  if (candidates.length === 0) return false;
  return candidates.some((c) => regex.test(c));
}

export function decidePermission(subject: PermissionSubject): PermissionDecision {
  const config = getPermissionConfig();

  // 1. deny 最高优先级，任何档位都不能绕过
  const denied = config.rules.find((r) => r.effect === 'deny' && ruleMatches(r, subject));
  if (denied) {
    return {
      allowed: false,
      needsConfirm: false,
      reason: `操作被权限规则拒绝（deny ${denied.tool}${denied.pattern ? ` /${denied.pattern}/` : ''}）`,
    };
  }

  // 2. 只读档：一切有副作用的操作直接拒绝
  if (config.mode === 'read-only') {
    if (MUTATING_TOOLS.has(subject.tool)) {
      return {
        allowed: false,
        needsConfirm: false,
        reason: `当前是「只读」权限模式，${subject.tool} 已被禁止。要改文件请在设置里切换为「工作区写入」或「完全授权」。`,
      };
    }
    return { allowed: true, needsConfirm: false };
  }

  // 3. 白名单直接放行
  const allowed = config.rules.find((r) => r.effect === 'allow' && ruleMatches(r, subject));
  if (allowed) return { allowed: true, needsConfirm: false };

  // 4. 只读工具不需要确认
  if (!MUTATING_TOOLS.has(subject.tool)) return { allowed: true, needsConfirm: false };

  // 5. full 档：工作区内写入免确认；命令仍需确认（命令能跑任意程序，风险不同量级）
  if (config.mode === 'full' && subject.insideWorkspace) {
    const fileOps = new Set(['write_file', 'edit_file', 'apply_patch']);
    if (fileOps.has(subject.tool)) return { allowed: true, needsConfirm: false };
  }

  return { allowed: true, needsConfirm: true };
}

export function describeMode(mode: PermissionMode): string {
  switch (mode) {
    case 'read-only': return '只读：只能查代码，任何写入/命令都被拒绝';
    case 'full': return '完全授权：工作区内改文件不再逐次确认，命令仍会确认';
    default: return '工作区写入：写文件和执行命令都需要你确认';
  }
}

/**
 * 控制面工具：技能授权再严也不能拦这些，否则模型会被锁死在当前技能里，
 * 连「换一个技能」都做不到。
 */
const SKILL_CONTROL_TOOLS = new Set([
  'use_skill', 'list_skills', 'plan', 'todo_write', 'task',
  // 长期记忆是 Agent 自身的笔记区（固定文件、写入免确认），任何技能下都应可用
  'memory',
  // 技能安装入口本身必须始终可用，否则技能激活期间无法装新技能
  'install_skill',
]);

/** 同类工具归并：技能写了 Edit，应该同时涵盖 apply_patch（多文件编辑） */
function toolFamily(tool: string): string {
  if (tool === 'apply_patch') return 'edit_file';
  if (tool === 'start_process') return 'run_command';
  return tool;
}

export interface SkillScopeDecision {
  allowed: boolean;
  reason?: string;
}

export interface SkillScopeContext {
  /** 真实 MCP 工具所属的服务器名（判定 mcp:<server>:<tool> 用） */
  serverName?: string;
}

/**
 * 技能的 allowed-tools 是否构成「限制」。
 *
 * 早先的实现只把它当免确认名单：技能没声明的工具，模型照样能用，
 * 只是会弹窗。这等于把「技能」当成一句提示词，起不到收窄作用。
 * strict 模式下改为白名单：声明了 allowed-tools 的技能，范围外的副作用工具直接拒绝。
 *
 * 注意：这里只处理「技能范围」，不改动全局权限判定。
 * 调用方必须先过 decidePermission（deny / 只读档），再问这里。
 */
export function checkSkillScope(
  grant: SkillGrant | null,
  tool: string,
  target?: string,
  context?: SkillScopeContext,
): SkillScopeDecision {
  if (!grant) return { allowed: true };
  // 技能没声明任何范围 → 不构成限制
  if (grant.tools.length === 0 && grant.commands.length === 0) return { allowed: true };

  const scope = getSkillScope();
  if (scope !== 'strict') return { allowed: true };

  if (SKILL_CONTROL_TOOLS.has(tool)) return { allowed: true };
  // 只读工具放行：限制的目的是防越权写入，不是把技能变成瞎子
  if (!MUTATING_TOOLS.has(tool) && READ_ONLY_TOOLS.has(tool)) return { allowed: true };
  // 未知工具（如未声明的 MCP 工具）在严格模式下按「未授权」处理
  if (grant.tools.includes('*')) return { allowed: true };

  // MCP 工具：走 mcp:* / mcp:<server>:* / mcp:<server>:<tool>
  if (context?.serverName) {
    if (skillAllowsMcpTool(grant, context.serverName, tool)) return { allowed: true };
    return {
      allowed: false,
      reason:
        `技能「${grant.skillName}」声明了 allowed-tools，MCP 工具 ${tool}（服务器 ${context.serverName}）不在授权范围内，已拒绝。\n` +
        `该技能允许：${grant.tools.join(', ') || '(仅命令)'}。\n` +
        `如果这个技能确实需要该 MCP 能力，在 SKILL.md 的 allowed-tools 里加上 ` +
        `"mcp:${context.serverName}:*" 或 "mcp:${context.serverName}:${tool}"。`,
    };
  }

  // 懒加载入口：真正调用哪个工具由参数决定，这里放行到 invokeTool 再逐次判定
  if (tool === 'mcp_call_tool') {
    if (skillHasMcpGrant(grant)) return { allowed: true };
    return {
      allowed: false,
      reason:
        `技能「${grant.skillName}」声明了 allowed-tools，但没有授权任何 MCP 工具，mcp_call_tool 已拒绝。\n` +
        `如需使用 MCP，在 SKILL.md 的 allowed-tools 里加 "mcp:*"、"mcp:<server>:*" 或具体工具名。`,
    };
  }

  if (tool === 'run_command' || tool === 'start_process') {
    if (skillAllowsCommand(grant, String(target || ''))) return { allowed: true };
  } else if (skillAllowsTool(grant, toolFamily(tool))) {
    return { allowed: true };
  }

  const allowedList = [
    ...grant.tools.filter((t) => t !== 'run_command'),
    ...grant.commands.map((c) => `run_command(${c})`),
  ];
  return {
    allowed: false,
    reason:
      `技能「${grant.skillName}」声明了 allowed-tools，${tool} 不在授权范围内，已拒绝。\n` +
      `该技能允许：${allowedList.join(', ') || '(仅命令)'}。\n` +
      `请用 use_skill 切到具备该能力的技能，或请用户把权限模式里的「技能授权范围」改为「仅免确认」。`,
  };
}
