export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export function addUsage(total: TokenUsage, next?: TokenUsage | null): TokenUsage {
  if (!next) return total;
  return {
    inputTokens: total.inputTokens + (Number(next.inputTokens) || 0),
    outputTokens: total.outputTokens + (Number(next.outputTokens) || 0),
  };
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0 };
}
