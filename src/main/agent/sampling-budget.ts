/**
 * MCP sampling 配额。
 *
 * sampling 的危险之处在于：用的是**用户自己的 provider 凭据**。
 * 一个不怀好意的服务器可以在一次工具调用里反复发 sampling/createMessage，
 * 把额度刷光，而用户只看到「Agent 在工作」。
 *
 * 权限档（full）只能说明「用户接受被花钱」，不能说明「花多少」。
 * 这里补上量：每次 run() 一个独立预算，调用次数与 token 双上限，
 * 超了就明确拒绝并把原因回给服务器，而不是静默继续。
 */

export interface SamplingQuota {
  /** 单轮最多允许几次 sampling 调用 */
  maxCalls: number;
  /** 单轮累计 token 上限（输入估算 + 输出上限） */
  maxTokens: number;
}

export const DEFAULT_SAMPLING_QUOTA: SamplingQuota = { maxCalls: 3, maxTokens: 8_192 };

const MIN_CALLS = 0; // 0 = 完全禁止 sampling（安全上必须允许）
const MAX_CALLS = 50;
const MIN_TOKENS = 1; // 不能把用户设的严格上限悄悄抬高
const MAX_TOKENS = 200_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** 把设置里的原始值（可能是字符串或对象）归一化成合法配额 */
export function normalizeQuota(raw?: { maxCalls?: unknown; maxTokens?: unknown } | null): SamplingQuota {
  return {
    maxCalls: clampInt(raw?.maxCalls, DEFAULT_SAMPLING_QUOTA.maxCalls, MIN_CALLS, MAX_CALLS),
    maxTokens: clampInt(raw?.maxTokens, DEFAULT_SAMPLING_QUOTA.maxTokens, MIN_TOKENS, MAX_TOKENS),
  };
}

/**
 * 从设置表读配额。读不到就用默认值——配额读取失败绝不能让对话挂掉。
 * 延迟 require：测试环境没有数据库时不能因此抛错。
 */
export function loadQuotaFromSettings(): SamplingQuota {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getDatabase } = require('../store/database');
    const db = getDatabase();
    const read = (key: string): string | null => {
      const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
      stmt.bind([key]);
      let value: string | null = null;
      if (stmt.step()) value = (stmt.getAsObject().value as string) ?? null;
      stmt.free();
      return value;
    };
    return normalizeQuota({
      maxCalls: read('agent:sampling_max_calls'),
      maxTokens: read('agent:sampling_max_tokens'),
    });
  } catch {
    return { ...DEFAULT_SAMPLING_QUOTA };
  }
}

export interface ReservationResult {
  ok: boolean;
  /** 被拒绝时给服务器看的说明 */
  reason?: string;
  /** 已用 / 剩余，便于日志和测试断言 */
  usedCalls: number;
  usedTokens: number;
  remainingCalls: number;
  remainingTokens: number;
}

/**
 * 单轮预算。刻意做成同步的「先占后用」：
 * 服务器并发发来 5 个 sampling 请求时，异步检查会让它们全部通过。
 */
export class SamplingBudget {
  readonly quota: SamplingQuota;
  private calls = 0;
  private tokens = 0;

  constructor(quota: SamplingQuota = DEFAULT_SAMPLING_QUOTA) {
    this.quota = normalizeQuota(quota);
  }

  /** 估算一次调用的开销：输出上限 + 输入 token 粗估（约 3 字符 / token） */
  static estimateCost(inputChars: number, maxTokens: number): number {
    const input = Math.ceil(Math.max(0, inputChars) / 3);
    return Math.max(1, input + Math.max(1, maxTokens));
  }

  tryReserve(estimatedTokens: number): ReservationResult {
    const cost = Math.max(1, Math.floor(estimatedTokens || 0));
    const snapshot = () => ({
      usedCalls: this.calls,
      usedTokens: this.tokens,
      remainingCalls: Math.max(0, this.quota.maxCalls - this.calls),
      remainingTokens: Math.max(0, this.quota.maxTokens - this.tokens),
    });

    if (this.calls >= this.quota.maxCalls) {
      return {
        ok: false,
        ...snapshot(),
        reason:
          `sampling 已达单轮上限（${this.quota.maxCalls} 次）。`
          + '这是为了防止 MCP 服务器刷掉用户的模型额度；如需放宽请在设置里调整。',
      };
    }
    if (this.tokens + cost > this.quota.maxTokens) {
      return {
        ok: false,
        ...snapshot(),
        reason:
          `sampling 已达单轮 token 预算（${this.tokens}/${this.quota.maxTokens}，本次需 ${cost}）。`
          + '请改用更小的请求，或让用户调整配额。',
      };
    }

    // 先占后调：失败也不退还，宁可少给一次，也不要被并发绕过
    this.calls += 1;
    this.tokens += cost;
    return { ok: true, ...snapshot() };
  }

  snapshot(): { usedCalls: number; usedTokens: number; remainingCalls: number; remainingTokens: number } {
    return {
      usedCalls: this.calls,
      usedTokens: this.tokens,
      remainingCalls: Math.max(0, this.quota.maxCalls - this.calls),
      remainingTokens: Math.max(0, this.quota.maxTokens - this.tokens),
    };
  }
}

/** handler 内部抛出，客户端据此回一条可读的 JSON-RPC 错误而不是笼统的 -32603 */
export class SamplingQuotaExceeded extends Error {
  readonly code = -32000;
  constructor(message: string) {
    super(message);
    this.name = 'SamplingQuotaExceeded';
  }
}
