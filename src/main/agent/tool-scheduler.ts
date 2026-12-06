/**
 * 工具调度：只读工具并发，有副作用的工具串行。
 *
 * 模型一轮里经常同时发 3~5 个 read_file / search_files。以前是逐个 await，
 * 时间线性叠加；这些操作互不依赖、也不改状态，没理由排队。
 *
 * 判断标准只看「有没有副作用」，不看名字是否像读操作：
 * 拿不准的一律按串行处理（MCP 工具默认串行，因为不知道对面在干什么）。
 */

/** 可以安全并发的内置工具 */
const PARALLEL_SAFE = new Set([
  'list_dir',
  'read_file',
  'search_files',
  'search_codebase',
  'git_status',
  'git_diff',
  'git_log',
  'web_fetch',
  'web_search',
  'run_diagnostics',
  'read_process_output',
  'list_processes',
  'list_skills',
  // MCP 的只读枚举类工具
  'mcp_list_tools',
  'mcp_list_resources',
  'mcp_read_resource',
  'mcp_list_prompts',
  'mcp_complete',
  'mcp_server_logs',
]);

/**
 * 明确串行：写文件、执行命令、启停进程、提交、计划/待办、子代理、技能激活
 * （use_skill 会改变本轮授权上下文，必须按顺序生效）。
 */
const SERIAL_ONLY = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'run_command',
  'start_process',
  'kill_process',
  'git_commit',
  'git_create_branch',
  'build_codebase_index',
  'plan',
  'todo_write',
  'task',
  'use_skill',
  'mcp_call_tool',
  'mcp_get_prompt',
]);

export function isParallelSafeTool(name: string): boolean {
  if (SERIAL_ONLY.has(name)) return false;
  if (PARALLEL_SAFE.has(name)) return true;
  // 未知工具（例如未来新加的 MCP 工具）：宁可慢，不可乱序
  return false;
}

export interface ToolBatch<T> {
  items: T[];
  /** true 表示这批可以并发；false 表示必须单独串行执行 */
  parallel: boolean;
}

/**
 * 把一轮工具调用切成批次：连续的只读工具合成一批（受并发上限约束），
 * 有副作用的工具各自单独成批，从而保持「读-写-读」的原始顺序语义。
 */
export function planToolBatches<T>(
  items: T[],
  nameOf: (item: T) => string,
  concurrency = 6,
): ToolBatch<T>[] {
  const limit = Math.max(1, Math.floor(concurrency) || 1);
  const batches: ToolBatch<T>[] = [];
  let current: T[] = [];

  const flush = () => {
    if (current.length > 0) {
      batches.push({ items: current, parallel: true });
      current = [];
    }
  };

  for (const item of items) {
    if (!isParallelSafeTool(nameOf(item))) {
      flush();
      batches.push({ items: [item], parallel: false });
      continue;
    }
    current.push(item);
    if (current.length >= limit) flush();
  }
  flush();

  return batches;
}

/** 带并发上限的 map，结果顺序与输入一致 */
export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const max = Math.max(1, Math.min(Math.floor(limit) || 1, items.length || 1));
  let cursor = 0;

  const workers = Array.from({ length: max }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}
