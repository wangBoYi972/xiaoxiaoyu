/**
 * 上下文压缩（compact）。
 *
 * 旧版 trimMessages 直接从最旧开始砍，模型会「忘记」之前做过的决定，
 * 表现为反复问同一个问题、重复已经改过的文件。这里改成：
 *   - 最近的对话原样保留（保证连续性）
 *   - 更早的对话压成一条结构化摘要消息（用户需求 / 已确认结论 / 触碰过的文件）
 *
 * 纯函数实现，不发额外模型请求：压缩本身零延迟、零成本、不会失败。
 */

export interface ChatMessageLike {
  role: string;
  content: string | any[];
  [key: string]: any;
}

/** 中英混排的粗略估算：中文约 1.5 字/token，英文约 4 字符/token，取 3 字符/token 居中 */
export function estimateTokens(text: string | any[]): number {
  if (Array.isArray(text)) {
    return Math.ceil(
      text.reduce((sum, p) => sum + (typeof p === 'string' ? p.length : JSON.stringify(p).length), 0) / 3,
    );
  }
  if (!text) return 0;
  return Math.ceil(String(text).length / 3);
}

function textOf(message: ChatMessageLike): string {
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  return '';
}

const FILE_RE = /(?:^|[\s"'`(])((?:[\w.@-]+\/)+[\w.@-]+\.[a-zA-Z0-9]{1,8})/g;

function collectFiles(messages: ChatMessageLike[]): string[] {
  const seen = new Set<string>();
  for (const m of messages) {
    const text = textOf(m);
    let match: RegExpExecArray | null;
    FILE_RE.lastIndex = 0;
    while ((match = FILE_RE.exec(text)) !== null) {
      if (seen.size >= 20) break;
      seen.add(match[1]);
    }
  }
  return [...seen];
}

/**
 * 从较早的消息里提炼摘要。
 * 不做语义理解，只做「保留信息骨架」的机械压缩，因此可预期、不会胡编。
 */
export function digestMessages(messages: ChatMessageLike[], budgetTokens = 1600): string {
  const userAsks: string[] = [];
  const assistantPoints: string[] = [];

  for (const m of messages) {
    const text = textOf(m).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (m.role === 'user') {
      // 用户消息基本都值得留；截断到 160 字避免长粘贴占满预算
      userAsks.push(text.length > 160 ? `${text.slice(0, 160)}…` : text);
    } else if (m.role === 'assistant') {
      // 助手消息只留开头结论，工具轨迹/代码块在压缩后价值低
      const head = text.split(/```/)[0].trim();
      if (head.length < 12) continue;
      assistantPoints.push(head.length > 200 ? `${head.slice(0, 200)}…` : head);
    }
  }

  const lines: string[] = [];
  lines.push(`【历史对话摘要】以下是本次会话较早的 ${messages.length} 条消息，为节省上下文已压缩。`);

  if (userAsks.length) {
    lines.push('', '用户的需求 / 反馈（按时间顺序）：');
    for (const ask of userAsks.slice(-12)) lines.push(`- ${ask}`);
  }
  if (assistantPoints.length) {
    lines.push('', '此前的处理结论：');
    for (const point of assistantPoints.slice(-10)) lines.push(`- ${point}`);
  }
  const files = collectFiles(messages);
  if (files.length) {
    lines.push('', `此前涉及的文件：${files.join('、')}`);
  }

  let digest = lines.join('\n');
  // 超预算时按行截断，保证摘要本身不会撑爆上下文
  const maxChars = Math.max(400, budgetTokens * 3);
  if (digest.length > maxChars) {
    digest = `${digest.slice(0, maxChars)}\n…（摘要已截断）`;
  }
  return digest;
}

export interface CompactResult {
  messages: ChatMessageLike[];
  compacted: boolean;
  digestTokens: number;
  droppedCount: number;
}

/**
 * 压缩消息列表。
 * @param maxTokens 总预算
 * @param keepRatio 给「最近原文」留的预算比例，默认 0.6
 */
export function compactMessages(
  messages: ChatMessageLike[],
  maxTokens = 80_000,
  keepRatio = 0.6,
): CompactResult {
  const systemMsgs = messages.filter((m) => m.role === 'system');
  const others = messages.filter((m) => m.role !== 'system');
  const systemTokens = systemMsgs.reduce((s, m) => s + estimateTokens(m.content), 0);
  const totalTokens = others.reduce((s, m) => s + estimateTokens(m.content), 0) + systemTokens;

  if (totalTokens <= maxTokens) {
    return { messages, compacted: false, digestTokens: 0, droppedCount: 0 };
  }

  // 从最新往旧收集原文，占用剩余预算的 keepRatio
  const keepBudget = (maxTokens - systemTokens) * keepRatio;
  const kept: ChatMessageLike[] = [];
  let keptTokens = 0;
  let cutIndex = others.length;

  for (let i = others.length - 1; i >= 0; i--) {
    const tok = estimateTokens(others[i].content);
    // 至少保留最近 4 条，避免把当前这一轮问答也压掉
    if (keptTokens + tok > keepBudget && kept.length >= 4) break;
    keptTokens += tok;
    cutIndex = i;
    kept.unshift(others[i]);
  }

  const dropped = others.slice(0, cutIndex);
  if (dropped.length === 0) {
    return { messages, compacted: false, digestTokens: 0, droppedCount: 0 };
  }

  const digest = digestMessages(dropped);
  const digestTokens = estimateTokens(digest);
  const summary: ChatMessageLike = {
    role: 'system',
    content: digest,
    __compacted: true,
  };

  return {
    messages: [...systemMsgs, summary, ...kept],
    compacted: true,
    digestTokens,
    droppedCount: dropped.length,
  };
}

export interface PackedForModel {
  /** 可直接发给模型的非 system 消息（已修掉孤立的 tool 结果） */
  messages: ChatMessageLike[];
  /** 需要并入 system 提示的历史摘要，空串表示本轮没压缩 */
  digest: string;
  compacted: boolean;
  droppedCount: number;
}

/**
 * 给「工具调用循环」用的压缩入口。
 *
 * 比 compactMessages 多两件事：
 *   1. 把摘要抠出来交给调用方并入 system —— 不给消息数组塞中途 system；
 *   2. 修掉被压断的 tool 配对。assistant(tool_calls) 被丢掉后，
 *      留下的 role:'tool' 是孤儿消息，OpenAI/Anthropic 都会直接 400。
 */
export function compactForModel(
  messages: ChatMessageLike[],
  maxTokens = 80_000,
): PackedForModel {
  const result = compactMessages(messages, maxTokens);
  if (!result.compacted) {
    return { messages, digest: '', compacted: false, droppedCount: 0 };
  }

  const summary = result.messages.find((m) => (m as any).__compacted);
  let kept = result.messages.filter((m) => !(m as any).__compacted && m.role !== 'system');

  // 丢掉开头的孤儿 tool 结果，直到遇到能自洽的边界
  while (kept.length > 0 && kept[0].role === 'tool') kept = kept.slice(1);
  // 末尾若是带 tool_calls 却没有结果的 assistant，也一并丢掉，避免协议不完整
  while (kept.length > 0) {
    const last = kept[kept.length - 1] as any;
    if (last.role === 'assistant' && Array.isArray(last.toolCalls) && last.toolCalls.length > 0) {
      kept = kept.slice(0, -1);
      continue;
    }
    break;
  }

  return {
    messages: kept,
    digest: summary ? String(summary.content) : '',
    compacted: true,
    droppedCount: result.droppedCount,
  };
}
