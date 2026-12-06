/**
 * 编辑匹配与多文件补丁。
 *
 * 模型写 old_string 时最容易犯三种错：缩进多一个空格、行尾多一个空格、
 * CRLF 文件用 LF 写。原来只要差一个字符就直接失败，模型只能重读文件再试，
 * 一个文件能耗掉十几轮。这里按「精确 → 换行符 → 行尾空白 → 忽略缩进」逐级降级。
 *
 * 降级只放宽空白，绝不放宽内容：不会出现「匹配到别的函数」这种错误改动。
 */
import * as fs from 'fs/promises';
import * as path from 'path';

export type MatchStrategy = 'exact' | 'crlf' | 'trailing' | 'indent';

export interface Match {
  index: number;
  length: number;
  strategy: MatchStrategy;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailing(line: string): string {
  return line.replace(/[ \t]+$/, '');
}

/**
 * 把 needle 构造成按行匹配的正则，并把正文包进捕获组。
 * 前缀用 (?:^|\r?\n) 保证从行首开始，避免匹配到某一行的中间。
 */
function buildLineRegex(needle: string, indentTolerant: boolean): RegExp {
  const lines = needle.replace(/\r\n/g, '\n').split('\n');
  const parts = lines.map((line) => {
    const body = escapeRegExp(stripTrailing(line));
    return indentTolerant ? `[ \\t]*${body}[ \\t]*` : `${body}[ \\t]*`;
  });
  const body = parts.join('\\r?\\n');
  return new RegExp(`(?:^|\\r?\\n)(${body})`, 'm');
}

function matchWith(regex: RegExp, content: string, strategy: MatchStrategy): Match | null {
  const m = regex.exec(content);
  if (!m || m[0].length === 0) return null;
  const offset = m[0].length - m[1].length;
  return { index: m.index + offset, length: m[1].length, strategy };
}

export function findMatch(content: string, needle: string): Match | null {
  if (!needle) return null;

  const exact = content.indexOf(needle);
  if (exact >= 0) return { index: exact, length: needle.length, strategy: 'exact' };

  // CRLF 文件里用 LF 写的片段
  if (content.includes('\r\n') && !needle.includes('\r\n')) {
    const crlf = needle.replace(/\r?\n/g, '\r\n');
    const i = content.indexOf(crlf);
    if (i >= 0) return { index: i, length: crlf.length, strategy: 'crlf' };
  }

  // 行尾空白差异（模型常把行尾空格吃掉）
  const trailing = matchWith(buildLineRegex(needle, false), content, 'trailing');
  if (trailing) return trailing;

  // 缩进差异：每行都允许任意前导空白
  return matchWith(buildLineRegex(needle, true), content, 'indent');
}

function countMatches(content: string, needle: string): number {
  // 只用于「唯一性」判断，按最宽松策略统计，避免漏判
  const regex = buildLineRegex(needle, true);
  let count = 0;
  let guard = 0;
  const global = new RegExp(regex.source, 'gm');
  while (global.exec(content) !== null) {
    count++;
    guard++;
    if (guard > 50) break;
    // 零宽匹配保护
    if (global.lastIndex === 0) global.lastIndex++;
  }
  return count;
}

export interface EditResult {
  ok: boolean;
  content?: string;
  strategy?: MatchStrategy;
  error?: string;
}

/** 让新内容沿用文件既有的换行风格 */
function normalizeEol(text: string, sample: string): string {
  if (sample.includes('\r\n') && !text.includes('\r\n')) {
    return text.replace(/\r?\n/g, '\r\n');
  }
  return text;
}

export function applyEdit(
  content: string,
  oldStr: string,
  newStr: string,
  replaceAll = false,
): EditResult {
  if (!oldStr) return { ok: false, error: 'old_string 不能为空' };
  if (oldStr === newStr) return { ok: false, error: 'old_string 与 new_string 相同' };

  const match = findMatch(content, oldStr);
  if (!match) {
    const preview = content.split(/\r?\n/).slice(0, 3).join('\n');
    return {
      ok: false,
      error: `old_string 未找到。文件开头是：\n${preview}\n请先用 read_file 确认原文（注意缩进与空行）。`,
    };
  }

  if (replaceAll) {
    // 全量替换只接受精确匹配，避免误伤相似代码块
    if (match.strategy !== 'exact') {
      return {
        ok: false,
        error: `replace_all 需要精确匹配，当前只能按「${match.strategy}」策略模糊命中。请先用 read_file 确认原文，或逐个替换。`,
      };
    }
    const count = content.split(oldStr).length - 1;
    return {
      ok: true,
      content: content.split(oldStr).join(normalizeEol(newStr, content)),
      strategy: 'exact',
    };
  }

  const ambiguous = countMatches(content, oldStr);
  if (ambiguous > 1) {
    return {
      ok: false,
      error: `old_string 命中 ${ambiguous} 处，不唯一。请扩大上下文片段，或设置 replace_all=true。`,
    };
  }

  const updated =
    content.slice(0, match.index)
    + normalizeEol(newStr, content)
    + content.slice(match.index + match.length);

  return { ok: true, content: updated, strategy: match.strategy };
}

// ============ 多文件原子补丁 ============

export interface PatchOp {
  path: string;
  op?: 'replace' | 'create' | 'delete';
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
}

export interface ResolvedPatch {
  relPath: string;
  absPath: string;
  before: string | null;
  after: string;
  how: MatchStrategy | 'create' | 'delete';
}

export interface PatchPlan {
  ok: boolean;
  patches: ResolvedPatch[];
  /** 失败时指出第几个 patch、为什么 */
  failedIndex?: number;
  error?: string;
}

/**
 * 先全量校验再落盘：任何一个 patch 不合法，整批都不写。
 * 这样模型不会留下「改了一半」的中间态——那种状态最难排查。
 */
export async function planPatches(
  ops: PatchOp[],
  resolve: (p: string) => string,
): Promise<PatchPlan> {
  const patches: ResolvedPatch[] = [];
  const touched = new Set<string>();

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const relPath = String(op.path || '').trim();
    if (!relPath) return { ok: false, patches, failedIndex: i, error: '缺少 path' };

    const absPath = resolve(relPath);
    if (touched.has(absPath)) {
      return {
        ok: false, patches, failedIndex: i,
        error: `第 ${i + 1} 个 patch 重复修改 ${relPath}；同一文件的多处改动请合并成一次 replace（或用 replace_all）。`,
      };
    }
    touched.add(absPath);

    const kind = op.op || 'replace';
    let before: string | null = null;
    try {
      before = await fs.readFile(absPath, 'utf8');
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, patches, failedIndex: i, error: `读取 ${relPath} 失败：${error.message}` };
      }
    }

    if (kind === 'delete') {
      if (before === null) {
        return { ok: false, patches, failedIndex: i, error: `${relPath} 不存在，无法删除` };
      }
      patches.push({ relPath, absPath, before, after: '', how: 'delete' });
      continue;
    }

    if (kind === 'create') {
      if (typeof op.new_string !== 'string') {
        return { ok: false, patches, failedIndex: i, error: 'create 操作需要 new_string' };
      }
      if (before !== null) {
        return {
          ok: false, patches, failedIndex: i,
          error: `${relPath} 已存在。要覆盖请用 op="replace" + 精确 old_string，或先 delete。`,
        };
      }
      patches.push({ relPath, absPath, before: null, after: op.new_string, how: 'create' });
      continue;
    }

    // replace
    if (before === null) {
      return { ok: false, patches, failedIndex: i, error: `${relPath} 不存在；新建文件请用 op="create"` };
    }
    if (typeof op.old_string !== 'string' || typeof op.new_string !== 'string') {
      return { ok: false, patches, failedIndex: i, error: 'replace 操作需要 old_string 与 new_string' };
    }
    const result = applyEdit(before, op.old_string, op.new_string, op.replace_all === true);
    if (!result.ok) {
      return { ok: false, patches, failedIndex: i, error: `${relPath}: ${result.error}` };
    }
    patches.push({ relPath, absPath, before, after: result.content!, how: result.strategy! });
  }

  return { ok: true, patches };
}

/** 补丁摘要，用于一次性的用户确认弹窗 */
export function summarizePatches(patches: ResolvedPatch[]): string {
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  for (const p of patches) {
    const beforeLines = p.before ? p.before.split(/\r?\n/).length : 0;
    const afterLines = p.after ? p.after.split(/\r?\n/).length : 0;
    const delta = afterLines - beforeLines;
    added += Math.max(0, delta);
    removed += Math.max(0, -delta);
    const tag = p.how === 'create' ? '新建' : p.how === 'delete' ? '删除' : `修改(${p.how})`;
    lines.push(`  [${tag}] ${p.relPath}  ${beforeLines} → ${p.how === 'delete' ? 0 : afterLines} 行`);
  }
  lines.push(`共 ${patches.length} 个文件，约 +${added} / -${removed} 行`);
  return lines.join('\n');
}

export function patchDirName(absPath: string): string {
  return path.dirname(absPath);
}
