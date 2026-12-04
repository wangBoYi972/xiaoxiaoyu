import path from 'path';
import fs from 'fs';
import { app } from 'electron';

/**
 * Agent 长期记忆：两个固定位置的 MEMORY.md，跨会话生效。
 * - 项目记忆：<workspace>/.xxy/memory/MEMORY.md（跟项目走，进版本库与否由用户决定）
 * - 全局记忆：<userData>/memory/MEMORY.md（跟用户走，跨项目）
 *
 * 安全设计：模型只能通过 memory 工具按 action 读写这两个固定文件，
 * 传不进任意路径，也没有注入面；写入免确认（Agent 的私有笔记区，不是用户文件）。
 */

/** 单个记忆文件的总大小上限（超过后必须先 replace 精简） */
const MAX_MEMORY_CHARS = 24_000;
/** 注入 system prompt 时每个来源的截断上限 */
const INJECT_MAX_CHARS = 4_000;
/** 单次 append 的长度上限 */
const MAX_APPEND_CHARS = 4_000;

export function getWorkspaceMemoryPath(workspace: string): string {
  return path.join(path.resolve(workspace), '.xxy', 'memory', 'MEMORY.md');
}

export function getGlobalMemoryPath(): string {
  return path.join(app.getPath('userData'), 'memory', 'MEMORY.md');
}

/** 读记忆文件内容；不存在或超长时安全截断 */
export function readMemoryText(filePath: string, maxChars = MAX_MEMORY_CHARS): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const content = fs.readFileSync(filePath, 'utf-8');
    if (content.length <= maxChars) return content;
    return content.slice(0, maxChars) + `\n…（已截断，总长 ${content.length} 字符，请用 replace 精简旧条目）`;
  } catch {
    return '';
  }
}

/**
 * 构建注入 system prompt 的记忆段落。两个来源都为空时返回空串（不注入占位）。
 */
export function buildMemoryPrompt(workspace: string): string {
  const globalPart = readMemoryText(getGlobalMemoryPath(), INJECT_MAX_CHARS);
  const workspacePart = readMemoryText(getWorkspaceMemoryPath(workspace), INJECT_MAX_CHARS);
  if (!globalPart && !workspacePart) return '';

  const lines = ['', '# 长期记忆（跨会话生效，是你之前主动记下的内容）'];
  if (globalPart) {
    lines.push('', '## 用户全局偏好与事实', globalPart.trim());
  }
  if (workspacePart) {
    lines.push('', '## 本项目的约定与事实', workspacePart.trim());
  }
  lines.push('', '遵守其中的约定；与当前用户指令冲突时，以用户当前指令为准。');
  return lines.join('\n');
}

function ensureDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

/** 追加一条记忆。文件超限时拒绝并提示先精简。 */
export function appendMemory(filePath: string, text: string, scopeLabel = '记忆'): { ok: boolean; output: string } {
  const trimmed = (text || '').trim();
  if (!trimmed) return { ok: false, output: 'append 内容不能为空' };
  if (trimmed.length > MAX_APPEND_CHARS) {
    return { ok: false, output: `单次 append 不能超过 ${MAX_APPEND_CHARS} 字符（当前 ${trimmed.length}），请拆分或精简` };
  }

  const existing = readMemoryText(filePath);
  if (existing.length + trimmed.length + 2 > MAX_MEMORY_CHARS) {
    return {
      ok: false,
      output: `记忆已接近上限（${existing.length}/${MAX_MEMORY_CHARS} 字符）。先用 replace 合并或删除过时条目，再追加新内容。`,
    };
  }

  ensureDir(filePath);
  const at = new Date().toLocaleString('zh-CN', { hour12: false });
  const prefix = existing ? (existing.endsWith('\n') ? '' : '\n') : '';
  fs.writeFileSync(filePath, `${existing}${prefix}- [${at}] ${trimmed}\n`, 'utf-8');
  return { ok: true, output: `已记入${scopeLabel}。当前记忆 ${existing.length + trimmed.length + 2} 字符。` };
}

/** 精确替换一条旧记忆，用于修正/精简。oldText 必须唯一匹配。 */
export function replaceMemory(filePath: string, oldText: string, newText: string): { ok: boolean; output: string } {
  const existing = readMemoryText(filePath);
  if (!existing) return { ok: false, output: '记忆文件为空或不存在，没有可替换的内容' };
  if (!existing.includes(oldText)) {
    return { ok: false, output: 'old_text 在记忆中不存在（必须逐字匹配，包括日期前缀）。可先 action=read 查看原文。' };
  }
  const first = existing.indexOf(oldText);
  const second = existing.indexOf(oldText, first + 1);
  if (second >= 0) return { ok: false, output: 'old_text 匹配到多处，请带上更多上下文使其唯一' };

  const updated = existing.replace(oldText, (newText || '').trim());
  if (updated.length > MAX_MEMORY_CHARS) {
    return { ok: false, output: `替换后超出上限（${updated.length}/${MAX_MEMORY_CHARS}），请删除更多旧内容` };
  }
  ensureDir(filePath);
  fs.writeFileSync(filePath, updated, 'utf-8');
  return { ok: true, output: '已更新记忆。' };
}
