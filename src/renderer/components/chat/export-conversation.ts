import type { ChatMessage } from '../../stores/chat-store';

/**
 * 把当前会话导出为 Markdown：
 * 每条消息按角色分节；助手消息里的工具调用轨迹渲染成折叠引用块，
 * 参数与输出各截断到合理长度，保证导出文件可读、不臃肿。
 */

const TOOL_OUTPUT_MAX = 600;
const TOOL_ARGS_MAX = 300;

function fmtTime(sec?: number): string {
  if (!sec) return '';
  return new Date(sec * 1000).toLocaleString('zh-CN', { hour12: false });
}

function toolCallLines(msg: ChatMessage): string[] {
  const calls = Object.values(msg.toolCalls || {});
  if (!calls.length) return [];
  const lines: string[] = ['<details><summary>🔧 工具调用轨迹</summary>', ''];
  for (const call of calls) {
    const status = call.status === 'success' ? '✅' : call.status === 'error' ? '❌' : '⏳';
    const dur = call.durationMs ? `（${(call.durationMs / 1000).toFixed(1)}s）` : '';
    lines.push(`- ${status} \`${call.name}\`${dur}`);
    if (call.args) {
      let args = call.args;
      try { args = JSON.stringify(JSON.parse(call.args), null, 2); } catch { /* 保持原样 */ }
      if (args.length > TOOL_ARGS_MAX) args = `${args.slice(0, TOOL_ARGS_MAX)}…`;
      lines.push('  ```json');
      for (const l of args.split('\n')) lines.push(`  ${l}`);
      lines.push('  ```');
    }
    if (call.output) {
      let out = String(call.output);
      if (out.length > TOOL_OUTPUT_MAX) out = `${out.slice(0, TOOL_OUTPUT_MAX)}…（截断）`;
      lines.push('  ```text');
      for (const l of out.split('\n')) lines.push(`  ${l}`);
      lines.push('  ```');
    }
  }
  lines.push('', '</details>');
  return lines;
}

export function buildConversationMarkdown(title: string, messages: ChatMessage[]): string {
  const parts: string[] = [
    `# ${title}`,
    '',
    `> 导出自小小榆 · ${new Date().toLocaleString('zh-CN', { hour12: false })} · 共 ${messages.length} 条消息`,
    '',
  ];
  for (const msg of messages) {
    if (msg.role === 'system') {
      parts.push(`> ℹ️ ${msg.content}`, '');
      continue;
    }
    const who = msg.role === 'user' ? '👤 用户' : '🤖 小小榆';
    const when = fmtTime(msg.createdAt);
    parts.push(`## ${who}${when ? ` · ${when}` : ''}`, '');
    if (msg.thinking) parts.push('<details><summary>💭 思考过程</summary>', '', msg.thinking, '', '</details>', '');
    if (msg.content) parts.push(msg.content, '');
    parts.push(...toolCallLines(msg));
    if (msg.toolCalls && Object.keys(msg.toolCalls).length) parts.push('');
    if (msg.images?.length) parts.push(`_（附 ${msg.images.length} 张图片）_`, '');
  }
  return parts.join('\n');
}

/** 生成安全的下载文件名：保留中英文数字，替换非法字符 */
export function exportFileName(title: string): string {
  const safe = (title || '对话').replace(/[\\/:*?"<>|\n\r]/g, '_').trim().slice(0, 40) || '对话';
  return `${safe}-${new Date().toISOString().slice(0, 10)}.md`;
}
