// 工具是否下发由适配器决定，不再按模型 ID 做白名单。
// 供应商返回的模型名经常带日期或后缀，精确匹配会把能调用工具的模型全部挡掉。
export function supportsTools(_providerId: string, modelId?: string): boolean {
  return !!modelId?.trim();
}
