// 对齐 VS Code languageModelToolsService 的最小链路：
// 工具先注册，默认对所有模型可见；只有工具自己写了 models 才限定。
// 模型只返回工具名和参数，真正读写文件的是 invoke。
import type { ToolDefinition } from '../../adapters/types';

export interface ToolModelSelector {
  vendor?: string;
  id?: string;
}

export interface ToolModelInfo {
  id: string;
  vendor: string;
}

export interface RegisteredTool {
  id: string;
  source: 'internal' | 'mcp';
  modelDescription: string;
  inputSchema: Record<string, unknown>;
  models?: readonly ToolModelSelector[];
  invoke: (parameters: Record<string, unknown>) => Promise<{ success: boolean; output: string }>;
}

/** 没写 models 的工具对所有模型可用。与 VS Code toolMatchesModel 相同。 */
export function toolMatchesModel(tool: RegisteredTool, model?: ToolModelInfo): boolean {
  if (!tool.models || tool.models.length === 0) return true;
  if (!model) return true;
  return tool.models.some((selector) =>
    (!selector.id || selector.id === model.id)
    && (!selector.vendor || selector.vendor === model.vendor)
  );
}

export class LanguageModelToolsService {
  private readonly tools = new Map<string, RegisteredTool>();

  registerTool(tool: RegisteredTool): void {
    this.tools.set(tool.id, tool);
  }

  /**
   * 移除某个来源的工具。MCP 服务器热更新工具清单时用：
   * 直接重注册会留下已被服务器删除的旧工具，模型调过去只会拿到 404。
   */
  removeToolsBySource(source: RegisteredTool['source']): number {
    let removed = 0;
    for (const [id, tool] of [...this.tools]) {
      if (tool.source !== source) continue;
      this.tools.delete(id);
      removed++;
    }
    return removed;
  }

  getTools(model?: ToolModelInfo): RegisteredTool[] {
    return [...this.tools.values()].filter((tool) => toolMatchesModel(tool, model));
  }

  toDefinitions(model?: ToolModelInfo): ToolDefinition[] {
    return this.getTools(model).map((tool) => ({
      name: tool.id,
      description: tool.modelDescription,
      parameters: tool.inputSchema,
    }));
  }

  async invokeTool(
    name: string,
    parameters: Record<string, unknown>,
    model?: ToolModelInfo,
  ): Promise<{ success: boolean; output: string }> {
    const tool = this.tools.get(name);
    if (!tool || !toolMatchesModel(tool, model)) {
      return { success: false, output: `工具 "${name}" 不存在` };
    }
    return tool.invoke(parameters);
  }
}
