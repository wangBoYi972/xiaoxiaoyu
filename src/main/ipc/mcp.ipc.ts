import { ipcMain } from 'electron';
import { MCPManager, MCPServerConfig } from '../mcp/mcp-client';
import { logger } from '../utils/logger';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';

const mcpManager = new MCPManager();

// 允许的 MCP 命令白名单
const ALLOWED_MCP_COMMANDS = new Set([
  'node', 'python', 'python3', 'npx', 'uvx',
  'docker', 'kubectl', 'git',
]);

// 禁止的命令字符串模式
const FORBIDDEN_CMD_PATTERNS = [
  /rm\s+-rf/i, /del\s+\/f/i, /format\s/i,
  /shutdown/i, /reboot/i, /chmod\s+777/i,
  />\s*\/dev\//, /mkfs/i, /dd\s+if=/i,
];

function validateMcpCommand(command: string): string | null {
  const baseName = command.split(/[/\\]/).pop() || command;
  if (!ALLOWED_MCP_COMMANDS.has(baseName)) {
    return `MCP 命令 "${baseName}" 不在允许列表中`;
  }
  return null;
}

function validateMcpArgs(args?: string[]): string | null {
  if (!args || args.length === 0) return null;
  const joined = args.join(' ');
  for (const pattern of FORBIDDEN_CMD_PATTERNS) {
    if (pattern.test(joined)) {
      return `MCP 参数包含危险操作: ${pattern}`;
    }
  }
  return null;
}

/** 归一化：渲染层可能只给 name，MCPManager 内部以 id 为 map key，两者必须一致 */
function normalizeServer(input: MCPServerConfig): MCPServerConfig {
  const name = String(input?.name || input?.id || '').trim();
  return {
    ...input,
    id: name,
    name,
    command: String(input?.command || '').trim(),
    args: Array.isArray(input?.args) ? input.args.map(String) : [],
  };
}

/** 单个服务器的工具数量（用于列表展示） */
function countTools(serverId: string): number {
  return mcpManager.getAllTools().filter((t) => t.serverId === serverId).length;
}

export function registerMcpHandlers(): void {
  // 列出所有 MCP 服务器
  ipcMain.handle('mcp:list-servers', async () => {
    const config = loadMcpConfig();
    const servers = Object.entries(config.mcpServers || {}).map(([name, def]) => ({
      id: name,
      name,
      command: def.command,
      args: def.args || [],
      env: def.env,
      disabled: def.disabled || false,
      status: mcpManager.getServerStatus(name),
      toolCount: countTools(name),
    }));
    return servers;
  });

  // 添加 MCP 服务器（返回 { ok, error? } 以便渲染层提示具体原因）
  ipcMain.handle('mcp:add-server', async (_event, raw: MCPServerConfig) => {
    const server = normalizeServer(raw);
    if (!server.name) return { ok: false, error: '服务器名称不能为空' };
    if (!server.command) return { ok: false, error: '启动命令不能为空' };

    // 安全检查
    const cmdErr = validateMcpCommand(server.command);
    if (cmdErr) { logger.warn(`MCP 命令被拒绝: ${cmdErr}`); return { ok: false, error: cmdErr }; }
    const argErr = validateMcpArgs(server.args);
    if (argErr) { logger.warn(`MCP 参数被拒绝: ${argErr}`); return { ok: false, error: argErr }; }

    // 保存到配置文件
    const config = loadMcpConfig();
    config.mcpServers[server.name] = {
      command: server.command,
      args: server.args,
      env: server.env,
      disabled: server.disabled || false,
    };
    saveMcpConfig(config);

    // 启动服务器
    try {
      await mcpManager.addServer({ ...server, disabled: false });
      logger.info(`MCP 服务器已添加: ${server.name}`);
      return { ok: true, toolCount: countTools(server.name) };
    } catch (e) {
      const msg = (e as Error).message || String(e);
      logger.error(`MCP 服务器启动失败: ${server.name} - ${msg}`, e as Error);
      // 配置已落盘但进程没起来：保留配置，标记为错误状态由 UI 展示，用户可修命令后重开
      return { ok: false, error: msg };
    }
  });

  // 移除 MCP 服务器
  ipcMain.handle('mcp:remove-server', async (_event, id: string) => {
    const config = loadMcpConfig();
    delete config.mcpServers[id];
    saveMcpConfig(config);

    await mcpManager.removeServer(id);
    logger.info(`MCP 服务器已移除: ${id}`);
    return { ok: true };
  });

  // 开关 MCP 服务器
  ipcMain.handle('mcp:toggle-server', async (_event, id: string, enabled: boolean) => {
    const config = loadMcpConfig();
    const def = config.mcpServers[id];
    if (!def) return { ok: false, error: `服务器 "${id}" 不存在` };

    def.disabled = !enabled;
    saveMcpConfig(config);

    if (enabled) {
      try {
        await mcpManager.addServer(normalizeServer({
          id,
          name: id,
          command: def.command,
          args: def.args || [],
          env: def.env,
          disabled: false,
        }));
      } catch (e) {
        const msg = (e as Error).message || String(e);
        logger.error(`MCP 服务器启动失败: ${id} - ${msg}`, e as Error);
        return { ok: false, error: msg };
      }
    } else {
      await mcpManager.removeServer(id);
    }
    return { ok: true, toolCount: enabled ? countTools(id) : 0 };
  });

  // 列出所有工具
  ipcMain.handle('mcp:list-tools', async () => {
    return mcpManager.getAllTools();
  });

  // 调用工具
  ipcMain.handle('mcp:call-tool', async (_event, serverId: string, toolName: string, args: Record<string, unknown>) => {
    return mcpManager.callTool(serverId, toolName, args);
  });

  // 启动时恢复配置文件里未禁用的服务器（否则重启后全部变 stopped）
  void restoreServers();
}

/**
 * 启动时按 mcp-config.json 恢复服务器。
 * 串行启动：多个 npx/uvx 同时拉起会抢 IO，且首个失败不应影响后续。
 */
async function restoreServers(): Promise<void> {
  const config = loadMcpConfig();
  const entries = Object.entries(config.mcpServers || {}).filter(([, def]) => !def.disabled);
  if (entries.length === 0) return;

  logger.info(`正在恢复 ${entries.length} 个 MCP 服务器…`);
  for (const [name, def] of entries) {
    try {
      await mcpManager.addServer(normalizeServer({
        id: name,
        name,
        command: def.command,
        args: def.args || [],
        env: def.env,
      }));
      logger.info(`MCP 服务器已恢复: ${name} (${countTools(name)} 个工具)`);
    } catch (e) {
      logger.error(`MCP 服务器恢复失败: ${name}`, e as Error);
    }
  }
}

// 配置文件路径
function getMcpConfigPath(): string {
  const userDataPath = app.getPath('userData');
  return path.join(userDataPath, 'mcp-config.json');
}

interface MCPConfigFile {
  mcpServers: Record<string, {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    disabled?: boolean;
  }>;
}

function loadMcpConfig(): MCPConfigFile {
  try {
    const configPath = getMcpConfigPath();
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(content);
    }
  } catch (e) {
    logger.error('读取 MCP 配置文件失败', e as Error);
  }
  return { mcpServers: {} };
}

function saveMcpConfig(config: MCPConfigFile): void {
  try {
    const configPath = getMcpConfigPath();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
  } catch (e) {
    logger.error('保存 MCP 配置文件失败', e as Error);
  }
}

// 导出 mcpManager 供 AgentRunner 使用
export { mcpManager };
