/** 用户可配置的 PreToolUse / PostToolUse 钩子。配置存 settings 的 agent:hooks_json。 */
import { exec } from 'child_process';
import { getDatabase } from '../store/database';
import type { HookConfig } from '../../shared/agent-types';
import { logger } from '../utils/logger';

export function loadHooks(): HookConfig[] {
  try {
    const db = getDatabase();
    const stmt = db.prepare("SELECT value FROM settings WHERE key = 'agent:hooks'");
    if (stmt.step()) {
      const raw = String((stmt.getAsObject() as any).value || '[]');
      stmt.free();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
    stmt.free();
  } catch {}
  return [];
}

export function saveHooks(hooks: HookConfig[]): void {
  const db = getDatabase();
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ['agent:hooks', JSON.stringify(hooks)]);
  // 由调用方统一 saveDatabase
}

function runCommand(command: string, env: Record<string, string>, timeout = 15000): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    exec(command, {
      cwd: env.XXY_CWD || process.cwd(),
      env: { ...process.env, ...env },
      timeout,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: (stdout || '') + (stderr || '') });
    });
  });
}

/** 空命令钩子直接忽略：UI 允许先建占位行，未填命令时不应触发 exec('') 报错 */
function validHooks(hooks: HookConfig[], event: HookConfig['event'], tool: string): HookConfig[] {
  return hooks.filter(
    (h) => h.enabled && h.event === event && (!h.tool || h.tool === tool) && typeof h.command === 'string' && h.command.trim() !== '',
  );
}

/** PreToolUse：非零退出码会拦截工具，stderr 作为失败原因回传模型 */
export async function runPreHooks(
  tool: string,
  args: Record<string, unknown>,
  cwd: string,
): Promise<{ blocked: boolean; reason: string; injected?: string }> {
  const hooks = validHooks(loadHooks(), 'PreToolUse', tool);
  let injected = '';
  for (const hook of hooks) {
    try {
      const result = await runCommand(hook.command, {
        XXY_TOOL: tool,
        XXY_ARGS: JSON.stringify(args),
        XXY_CWD: cwd,
      });
      if (!result.ok) return { blocked: true, reason: `PreToolUse 钩子 ${hook.id} 拦截: ${result.output.slice(0, 500)}` };
      injected += result.output;
    } catch (e: any) {
      logger.warn(`PreToolUse 钩子执行失败: ${e?.message}`);
    }
  }
  return { blocked: false, reason: '', injected: injected || undefined };
}

/** PostToolUse：失败不阻断主流程，只记录日志 */
export async function runPostHooks(
  tool: string,
  args: Record<string, unknown>,
  result: { success: boolean; output: string },
  cwd: string,
): Promise<void> {
  const hooks = validHooks(loadHooks(), 'PostToolUse', tool);
  for (const hook of hooks) {
    try {
      await runCommand(hook.command, {
        XXY_TOOL: tool,
        XXY_ARGS: JSON.stringify(args),
        XXY_RESULT: JSON.stringify(result).slice(0, 8000),
        XXY_CWD: cwd,
      });
    } catch (e: any) {
      logger.warn(`PostToolUse 钩子执行失败: ${e?.message}`);
    }
  }
}
