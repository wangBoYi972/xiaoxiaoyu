/**
 * 后台进程管理 — 让 Agent 能启动 dev server / watcher / 长任务并持续读日志。
 *
 * 与 run_command 的区别：
 *   run_command 是阻塞式 exec，命令不结束 Agent 就停住，超时直接被杀；
 *   这里的进程常驻，Agent 可以先启动、再分多次读取增量输出、最后按需 kill。
 *
 * 所有进程都继承工作目录，输出用环形缓冲（保留末尾 200KB），
 * 读取用单调递增的 offset，保证 trim 之后 offset 仍然有效。
 */
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { logger } from '../utils/logger';

const MAX_BUFFER_CHARS = 200_000;
const MAX_PROCESSES = 12;

export type ManagedProcessStatus = 'running' | 'exited' | 'killed' | 'error';

export interface ManagedProcessInfo {
  id: string;
  command: string;
  cwd: string;
  pid?: number;
  status: ManagedProcessStatus;
  exitCode?: number | null;
  signal?: string | null;
  startedAt: number;
  /** 已写入的总字符数（单调递增，供读取游标用） */
  totalChars: number;
  /** 因环形缓冲被丢弃的字符数 */
  droppedChars: number;
}

interface Entry {
  info: ManagedProcessInfo;
  child: ChildProcess;
  buffer: string;
  /** buffer 第 0 个字符对应的全局 offset */
  bufferStart: number;
}

const registry = new Map<string, Entry>();

function append(entry: Entry, chunk: string): void {
  if (!chunk) return;
  entry.buffer += chunk;
  entry.info.totalChars += chunk.length;
  if (entry.buffer.length > MAX_BUFFER_CHARS) {
    const overflow = entry.buffer.length - MAX_BUFFER_CHARS;
    entry.buffer = entry.buffer.slice(overflow);
    entry.bufferStart += overflow;
    entry.info.droppedChars += overflow;
  }
}

function snapshot(entry: Entry): ManagedProcessInfo {
  return { ...entry.info };
}

/** 回收僵尸进程：已退出且缓冲区被读空超过 10 分钟的条目 */
function reap(): void {
  const now = Date.now();
  for (const [id, entry] of registry) {
    if (entry.info.status !== 'running' && now - entry.info.startedAt > 30 * 60_000) {
      registry.delete(id);
    }
  }
  // 超过上限时淘汰最早的已退出进程
  if (registry.size >= MAX_PROCESSES) {
    const finished = [...registry.values()]
      .filter((e) => e.info.status !== 'running')
      .sort((a, b) => a.info.startedAt - b.info.startedAt);
    while (registry.size >= MAX_PROCESSES && finished.length > 0) {
      registry.delete(finished.shift()!.info.id);
    }
  }
}

export interface StartProcessOptions {
  cwd: string;
  /** 额外的环境变量（例如 PORT） */
  env?: Record<string, string>;
}

export function startProcess(command: string, options: StartProcessOptions): ManagedProcessInfo {
  reap();
  const id = randomUUID().slice(0, 8);
  const isWindows = process.platform === 'win32';

  const child = spawn(command, {
    cwd: path.resolve(options.cwd),
    // Windows 必须走 cmd.exe 才能解析 npm/npx 这类 .cmd 包装脚本
    shell: isWindows ? true : '/bin/sh',
    windowsHide: true,
    env: { ...process.env, ...(options.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  } as any);

  const info: ManagedProcessInfo = {
    id,
    command,
    cwd: path.resolve(options.cwd),
    pid: child.pid,
    status: 'running',
    startedAt: Date.now(),
    totalChars: 0,
    droppedChars: 0,
  };
  const entry: Entry = { info, child, buffer: '', bufferStart: 0 };
  registry.set(id, entry);

  const onData = (buf: Buffer) => {
    // Windows 控制台程序常输出 GBK；有替换符时回退解码
    let text = buf.toString('utf8');
    if (text.includes('\uFFFD')) {
      try { text = new TextDecoder('gbk').decode(buf); } catch { /* 保持 utf8 */ }
    }
    append(entry, text);
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);

  child.on('error', (error) => {
    entry.info.status = 'error';
    append(entry, `\n[进程启动失败] ${error.message}\n`);
    logger.warn(`后台进程 ${id} 启动失败: ${error.message}`);
  });

  child.on('exit', (code, signal) => {
    entry.info.exitCode = code;
    entry.info.signal = signal;
    if (entry.info.status === 'running') entry.info.status = 'exited';
    append(entry, `\n[进程已退出 code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}]\n`);
  });

  logger.info(`后台进程 ${id} 已启动: ${command} (pid=${child.pid})`);
  return snapshot(entry);
}

export interface ReadProcessOptions {
  /** 从此 offset 开始读，省略则从头（会被环形缓冲裁剪） */
  offset?: number;
  /** 只读末尾 N 字符，省略则读全部可用增量 */
  tail?: number;
  /** 等待新输出最多 N 毫秒（长轮询），省略则不等待 */
  waitMs?: number;
}

export interface ReadProcessResult {
  ok: boolean;
  info?: ManagedProcessInfo;
  output: string;
  /** 下次读取应使用的 offset */
  nextOffset?: number;
  message?: string;
}

export async function readProcessOutput(id: string, options: ReadProcessOptions = {}): Promise<ReadProcessResult> {
  const entry = registry.get(id);
  if (!entry) return { ok: false, output: '', message: `找不到进程 ${id}（可能已回收，用 list_processes 查看）` };

  const waitMs = Math.min(Math.max(options.waitMs || 0, 0), 30_000);
  const fromOffset = typeof options.offset === 'number' ? options.offset : entry.bufferStart;

  if (waitMs > 0 && entry.info.totalChars <= fromOffset && entry.info.status === 'running') {
    const target = entry.info.totalChars + 1;
    const deadline = Date.now() + waitMs;
    while (entry.info.totalChars < target && entry.info.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  const start = Math.max(fromOffset, entry.bufferStart);
  let output = entry.buffer.slice(start - entry.bufferStart);
  if (typeof options.tail === 'number' && options.tail > 0 && output.length > options.tail) {
    output = output.slice(-options.tail);
  }

  return {
    ok: true,
    info: snapshot(entry),
    output,
    nextOffset: entry.info.totalChars,
  };
}

export function killProcess(id: string, signal: NodeJS.Signals = 'SIGTERM'): { ok: boolean; message: string } {
  const entry = registry.get(id);
  if (!entry) return { ok: false, message: `找不到进程 ${id}` };
  if (entry.info.status !== 'running') return { ok: false, message: `进程 ${id} 已经结束（${entry.info.status}）` };

  entry.info.status = 'killed';
  try {
    if (process.platform === 'win32' && entry.info.pid) {
      // Windows 下 SIGTERM 不会连带子进程树，taskkill /T 才能关掉 npm 起的 node
      spawn('taskkill', ['/pid', String(entry.info.pid), '/T', '/F'], { windowsHide: true });
    } else {
      entry.child.kill(signal);
    }
    return { ok: true, message: `已终止进程 ${id}（pid=${entry.info.pid}）` };
  } catch (error: any) {
    return { ok: false, message: `终止失败: ${error?.message || String(error)}` };
  }
}

export function listProcesses(cwd?: string): ManagedProcessInfo[] {
  const all = [...registry.values()].map(snapshot);
  const filtered = cwd ? all.filter((p) => p.cwd === path.resolve(cwd)) : all;
  return filtered.sort((a, b) => b.startedAt - a.startedAt);
}

/** 应用退出时兜底清理，避免留下孤儿 dev server */
export function disposeAllProcesses(): void {
  for (const entry of registry.values()) {
    if (entry.info.status === 'running' && entry.info.pid) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(entry.info.pid), '/T', '/F'], { windowsHide: true });
        } else {
          entry.child.kill('SIGKILL');
        }
      } catch { /* 尽力而为 */ }
    }
  }
  registry.clear();
}

process.on('exit', disposeAllProcesses);
