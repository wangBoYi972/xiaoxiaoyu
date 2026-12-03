import { randomUUID } from 'crypto';
import { getDatabase, saveDatabase } from './database';
import type { TokenUsage } from '../agent/usage';

export function recordTokenUsage(entry: {
  conversationId?: string;
  providerId: string;
  modelId: string;
  usage: TokenUsage;
  interrupted?: boolean;
}): void {
  const input = Math.max(0, Math.round(entry.usage.inputTokens || 0));
  const output = Math.max(0, Math.round(entry.usage.outputTokens || 0));
  if (input === 0 && output === 0) return;
  const db = getDatabase();
  db.run(
    `INSERT INTO token_usage (id, conversation_id, provider_id, model_id, input_tokens, output_tokens, interrupted, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      entry.conversationId || '',
      entry.providerId,
      entry.modelId,
      input,
      output,
      entry.interrupted ? 1 : 0,
      Math.floor(Date.now() / 1000),
    ],
  );
  saveDatabase();
}

export interface UsageSummary {
  today: TokenUsage;
  week: TokenUsage;
  all: TokenUsage;
  /** 按常见模型费率估算的美元成本（未知模型按 0 计） */
  costUsd: number;
  byModel: Array<TokenUsage & { providerId: string; modelId: string; calls: number; costUsd: number }>;
  recent: Array<TokenUsage & { providerId: string; modelId: string; createdAt: number; interrupted: boolean }>;
  byConversation: Array<TokenUsage & { conversationId: string; calls: number }>;
}

/** 每 1M token 的 [输入, 输出] 美元价。未知模型为 0，不瞎猜。 */
const PRICES: Array<[RegExp, number, number]> = [
  [/gpt-4o-mini/i, 0.15, 0.6],
  [/gpt-4o|gpt-4\.1/i, 2.5, 10],
  [/o[13](-|$)/i, 2, 8],
  [/claude-3-5-haiku|claude-haiku/i, 0.8, 4],
  [/claude-3-7-sonnet|claude-sonnet/i, 3, 15],
  [/claude-opus/i, 15, 75],
  [/deepseek-chat|deepseek-v3/i, 0.27, 1.1],
  [/deepseek-reasoner/i, 0.55, 2.19],
  [/qwen/i, 0.4, 1.2],
  [/glm-4|glm/i, 0.5, 1.5],
  [/moonshot|kimi/i, 0.6, 2.5],
  [/gemini-2\.0-flash/i, 0.1, 0.4],
  [/gemini-2\.5-pro/i, 1.25, 10],
  [/gemini/i, 0.3, 1.2],
  [/ernie/i, 0.4, 1.2],
];

export function estimateCostUsd(modelId: string, input: number, output: number): number {
  const price = PRICES.find(([re]) => re.test(modelId));
  if (!price) return 0;
  return (input / 1_000_000) * price[1] + (output / 1_000_000) * price[2];
}

function readUsage(row: any): TokenUsage {
  return {
    inputTokens: Number(row?.input_tokens || row?.inputTokens || 0),
    outputTokens: Number(row?.output_tokens || row?.outputTokens || 0),
  };
}

export function summarizeTokenUsage(now = Math.floor(Date.now() / 1000)): UsageSummary {
  const db = getDatabase();
  const sinceDay = now - 24 * 3600;
  const sinceWeek = now - 7 * 24 * 3600;
  const sum = (since: number) => {
    const stmt = db.prepare(
      'SELECT COALESCE(SUM(input_tokens),0) as input_tokens, COALESCE(SUM(output_tokens),0) as output_tokens FROM token_usage WHERE created_at >= ?',
    );
    stmt.bind([since]);
    stmt.step();
    const row = stmt.getAsObject();
    stmt.free();
    return readUsage(row);
  };
  const allStmt = db.prepare('SELECT COALESCE(SUM(input_tokens),0) as input_tokens, COALESCE(SUM(output_tokens),0) as output_tokens FROM token_usage');
  allStmt.step();
  const all = readUsage(allStmt.getAsObject());
  allStmt.free();

  const byModel: UsageSummary['byModel'] = [];
  const modelStmt = db.prepare(
    `SELECT provider_id as providerId, model_id as modelId, COUNT(*) as calls,
            COALESCE(SUM(input_tokens),0) as inputTokens, COALESCE(SUM(output_tokens),0) as outputTokens
     FROM token_usage GROUP BY provider_id, model_id ORDER BY (inputTokens + outputTokens) DESC`,
  );
  while (modelStmt.step()) {
    const row = modelStmt.getAsObject() as any;
    byModel.push({
      providerId: String(row.providerId || ''),
      modelId: String(row.modelId || ''),
      calls: Number(row.calls || 0),
      inputTokens: Number(row.inputTokens || 0),
      outputTokens: Number(row.outputTokens || 0),
      costUsd: estimateCostUsd(String(row.modelId || ''), Number(row.inputTokens || 0), Number(row.outputTokens || 0)),
    });
  }
  modelStmt.free();

  const recent: UsageSummary['recent'] = [];
  const recentStmt = db.prepare(
    `SELECT provider_id as providerId, model_id as modelId, input_tokens as inputTokens, output_tokens as outputTokens,
            interrupted, created_at as createdAt
     FROM token_usage ORDER BY created_at DESC LIMIT 20`,
  );
  while (recentStmt.step()) {
    const row = recentStmt.getAsObject() as any;
    recent.push({
      providerId: String(row.providerId || ''),
      modelId: String(row.modelId || ''),
      inputTokens: Number(row.inputTokens || 0),
      outputTokens: Number(row.outputTokens || 0),
      interrupted: Number(row.interrupted || 0) === 1,
      createdAt: Number(row.createdAt || 0),
    });
  }
  recentStmt.free();

  const byConversation: UsageSummary['byConversation'] = [];
  const convStmt = db.prepare(
    `SELECT conversation_id as conversationId, COUNT(*) as calls,
            COALESCE(SUM(input_tokens),0) as inputTokens, COALESCE(SUM(output_tokens),0) as outputTokens
     FROM token_usage WHERE conversation_id != ''
     GROUP BY conversation_id ORDER BY (inputTokens + outputTokens) DESC LIMIT 8`,
  );
  while (convStmt.step()) {
    const row = convStmt.getAsObject() as any;
    byConversation.push({
      conversationId: String(row.conversationId || ''),
      calls: Number(row.calls || 0),
      inputTokens: Number(row.inputTokens || 0),
      outputTokens: Number(row.outputTokens || 0),
    });
  }
  convStmt.free();

  // 成本必须覆盖全部模型，否则超出 top12 的消耗会被漏算
  const costUsd = byModel.reduce((s, m) => s + m.costUsd, 0);
  return {
    today: sum(sinceDay),
    week: sum(sinceWeek),
    all,
    costUsd,
    byModel: byModel.slice(0, 12), // 界面只展示消耗最高的 12 个模型
    recent,
    byConversation,
  };
}
