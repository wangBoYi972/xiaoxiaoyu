/**
 * 定时任务（WorkBuddy 式「定时任务」入口）
 *
 * 设计取舍：
 * - 任务存在 settings 表的单个 key（scheduled_tasks）里，避免新增表与迁移；
 * - 调度与执行都在主进程，窗口最小化/切标签都不影响，只有退出应用才停；
 * - 执行走 ModelRouter 非流式调用，结果落成一条新会话（user prompt + assistant 回复），
 *   并广播 task:done，渲染层可提示用户并直接打开该会话。
 */
import { ipcMain, BrowserWindow } from 'electron';
import { getDatabase, saveDatabase } from '../store/database';
import { decryptApiKey } from '../store/crypto';
import { logger } from '../utils/logger';
import { ModelRouter } from '../../adapters';
import { randomUUID } from 'crypto';

const TASKS_KEY = 'scheduled_tasks';

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  /** daily = 每天固定时刻；interval = 每隔 N 分钟 */
  scheduleType: 'daily' | 'interval';
  /** daily: 'HH:mm' */
  time: string;
  /** interval: 分钟数 */
  intervalMinutes: number;
  providerId: string;
  modelId: string;
  /** 秒级时间戳，0 表示从未运行 */
  lastRunAt: number;
  createdAt: number;
}

function queryOne(sql: string, params: any[] = []): any | null {
  const db = getDatabase();
  const stmt = db.prepare(sql);
  if (params.length > 0) stmt.bind(params);
  let row: any = null;
  if (stmt.step()) row = stmt.getAsObject();
  stmt.free();
  return row;
}

function execute(sql: string, params: any[] = []): void {
  const db = getDatabase();
  db.run(sql, params);
  saveDatabase();
}

export function loadTasks(): ScheduledTask[] {
  const row = queryOne('SELECT value FROM settings WHERE key = ?', [TASKS_KEY]);
  if (!row?.value) return [];
  try {
    const list = JSON.parse(row.value);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveTasks(tasks: ScheduledTask[]): void {
  execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [TASKS_KEY, JSON.stringify(tasks)]);
}

/** 正在执行的任务 id 集合（并发锁）：防止 30s tick 与「立即运行」重复触发同一任务 */
const running = new Set<string>();

/** 执行一个任务：建会话 → 写 user 消息 → 调模型 → 写 assistant 消息 → 广播 */
async function runTask(task: ScheduledTask): Promise<{ success: boolean; error?: string; conversationId?: string }> {
  if (running.has(task.id)) return { success: false, error: '该任务正在执行中，请稍候' };
  running.add(task.id);
  try {
    const row = queryOne(
      'SELECT api_key_enc, base_url, extra_headers_json FROM provider_configs WHERE id = ? AND enabled = 1',
      [task.providerId]
    );
    if (!row) return { success: false, error: '该任务的模型供应商未配置或未启用' };

    const apiKey = row.api_key_enc ? decryptApiKey(row.api_key_enc as string) : (task.providerId === 'ollama' ? 'ollama' : '');
    let baseUrl = String(row.base_url || '');
    // anthropic / gemini / ernie 的 baseUrl 在库里是空的，适配器内部有硬编码默认地址，
    // 不能因为空就判定失败（与 chat.ipc.ts 正常聊天路径保持一致）。
    if (task.providerId === 'ollama' && !baseUrl) baseUrl = 'http://127.0.0.1:11434';
    let extraHeaders: Record<string, string> | undefined;
    try { extraHeaders = row.extra_headers_json ? JSON.parse(row.extra_headers_json as string) : undefined; } catch { /* 忽略坏配置 */ }

    const now = Math.floor(Date.now() / 1000);
    const convId = randomUUID();
    const title = (task.name || task.prompt).slice(0, 16);

    // 会话 + user 消息
    execute(
      'INSERT INTO conversations (id, user_id, title, model_id, provider_id, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [convId, '', title, task.modelId, task.providerId, '', now, now]
    );
    execute(
      'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
      [randomUUID(), convId, 'user', task.prompt, now]
    );

    // 非流式调用模型：即使失败也要落一条 assistant 消息并更新 lastRunAt，
    // 否则会留下「只有 user 消息」的半截会话，且下一轮 tick 会重复建会话。
    let text = '';
    let failed = false;
    let errorMessage = '';
    try {
      const router = new ModelRouter();
      for await (const chunk of router.chat({
        providerId: task.providerId,
        modelId: task.modelId,
        apiKey,
        baseUrl,
        extraHeaders,
        messages: [{ role: 'user', content: task.prompt }],
        temperature: 0.7,
      })) {
        if (chunk.textDelta) text += chunk.textDelta;
      }
      if (!text) text = '（定时任务已执行，但模型未返回内容）';
    } catch (e: any) {
      failed = true;
      errorMessage = e?.message || '模型调用失败';
      text = `⚠️ 定时任务执行失败：${errorMessage}`;
      logger.warn(`定时任务模型调用失败: ${task.name} - ${errorMessage}`);
    }

    const doneAt = Math.floor(Date.now() / 1000);
    execute(
      'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
      [randomUUID(), convId, 'assistant', text, doneAt]
    );
    execute('UPDATE conversations SET message_count = 2, updated_at = ? WHERE id = ?', [doneAt, convId]);

    // 无论成败都更新 lastRunAt：避免失败任务被每 30s 反复触发
    const tasks = loadTasks();
    const idx = tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      tasks[idx] = { ...tasks[idx], lastRunAt: doneAt };
      saveTasks(tasks);
    }

    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('task:done', {
          taskId: task.id,
          name: task.name,
          success: !failed,
          error: errorMessage || undefined,
          conversationId: convId,
          preview: text.slice(0, 120),
        });
      }
    }
    if (!failed) logger.info(`定时任务执行完成: ${task.name} (${task.id})`);
    return failed
      ? { success: false, error: errorMessage, conversationId: convId }
      : { success: true, conversationId: convId };
  } catch (e: any) {
    logger.warn(`定时任务执行失败: ${task?.name} - ${e?.message}`);
    return { success: false, error: e?.message || '执行失败' };
  } finally {
    running.delete(task.id);
  }
}

/** 判断任务是否到期 */
function isDue(task: ScheduledTask, nowMs: number): boolean {
  if (!task.enabled) return false;
  const last = (task.lastRunAt || 0) * 1000;
  if (task.scheduleType === 'interval') {
    const intervalMs = Math.max(1, Number(task.intervalMinutes) || 60) * 60_000;
    return nowMs - last >= intervalMs;
  }
  // daily：算出最近一次应该执行的时刻
  const [hh, mm] = String(task.time || '09:00').split(':').map(Number);
  const target = new Date(nowMs);
  target.setHours(Number.isFinite(hh) ? hh : 9, Number.isFinite(mm) ? mm : 0, 0, 0);
  if (target.getTime() > nowMs) target.setDate(target.getDate() - 1);
  return last < target.getTime();
}

let schedulerTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;

export function startTaskScheduler(): void {
  if (schedulerTimer) return;
  const tick = () => {
    try {
      const now = Date.now();
      for (const task of loadTasks()) {
        if (isDue(task, now)) void runTask(task);
      }
    } catch (e) {
      logger.warn(`定时任务调度检查失败: ${(e as Error)?.message}`);
    }
  };
  // 每 30s 检查一次；启动 5s 后先跑一轮，避免刚开应用就错过整点
  schedulerTimer = setInterval(tick, 30_000);
  startupTimer = setTimeout(tick, 5_000);
}

/** 退出前停止调度：避免 before-quit 关闭数据库后仍有 tick 触发读写 */
export function stopTaskScheduler(): void {
  if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
}

export function registerTaskHandlers(): void {
  ipcMain.handle('task:list', () => loadTasks());

  ipcMain.handle('task:save', (_event, task: ScheduledTask) => {
    const tasks = loadTasks();
    const idx = tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      tasks[idx] = { ...tasks[idx], ...task };
    } else {
      const now = Math.floor(Date.now() / 1000);
      tasks.push({
        ...task,
        id: task.id || randomUUID(),
        // 新建任务从当前时间起算，避免刚建好就立刻跑一次
        lastRunAt: task.lastRunAt || now,
        createdAt: now,
      });
    }
    saveTasks(tasks);
    return tasks;
  });

  ipcMain.handle('task:delete', (_event, id: string) => {
    saveTasks(loadTasks().filter((t) => t.id !== id));
  });

  ipcMain.handle('task:run-now', async (_event, id: string) => {
    const task = loadTasks().find((t) => t.id === id);
    if (!task) return { success: false, error: '任务不存在' };
    return runTask(task);
  });

  startTaskScheduler();
}
