// Agent 内置工具集 — 类 Claude Code 的核心能力
// 所有文件操作被限制在工作区(cwd)内；命令执行需要用户确认
import { exec } from 'child_process';
import * as fs from 'fs/promises';
import path from 'path';
import type { ToolDefinition } from '../../adapters/types';
import { logger } from '../utils/logger';
import { searchWorkspace } from './file-search';
import { startProcess, readProcessOutput, killProcess, listProcesses } from './process-manager';
import { webFetch, webSearch } from './web-tools';
import { runDiagnostics, formatDiagnostics } from './diagnostics';
import { applyEdit, planPatches, summarizePatches, type PatchOp } from './edit-utils';
import { decidePermission, getPermissionConfig, checkSkillScope } from './permissions';
import { loadSkills, getSkillBody, buildSkillGrant, describeSkillGrant, describeSkillScripts, skillAllowsTool, skillAllowsCommand, scriptCommand, type SkillGrant } from './skill-loader';
import { getFileDiagnostics, getAffectedDiagnostics, isWarm, warmUp } from './ts-service';
import { getWorkspaceMemoryPath, getGlobalMemoryPath, readMemoryText, appendMemory, replaceMemory } from './memory';
import { installSkillFromUrl } from '../ipc/skill-remote';
import type { AffectedResult } from './ts-service';

export interface ToolContext {
  /** 工作区根目录（相对路径的解析基准） */
  cwd: string;
  /** 沙箱根目录（默认 = cwd）。工作区在用户主目录下时主进程会放宽到主目录，
   *  模型可用绝对路径写桌面/下载等工作区外文件，写入仍逐次弹确认。 */
  sandboxRoot?: string;
  /** 有副作用的工具执行前请求用户确认（由 chat.ipc 提供渲染进程弹窗实现） */
  requestConfirm?: (title: string, detail: string, tool?: string) => Promise<boolean>;
  /** 本轮 Agent 改动检查点。写入前记下原文，供整轮撤销。 */
  checkpointId?: string;
  /** 本轮已激活的技能授权（来自 SKILL.md 的 allowed-tools / allowed-commands） */
  getActiveSkill?: () => SkillGrant | null;
  /** 模型调用 use_skill 命中后登记授权；传 null 表示撤销上一个技能的授权 */
  onSkillActivated?: (grant: SkillGrant | null) => void;
}

const MAX_OUTPUT_CHARS = 8 * 1024;
const MAX_FILE_CHARS = 48 * 1024;
const MAX_READ_LINES = 1500;
const CMD_TIMEOUT_MS = 120_000;

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt',
  'coverage', '.cache', 'tmp', 'out', 'release', '.venv', '__pycache__',
]);

/** 解析路径并确保在沙箱内（防路径穿越）。
 *  相对路径按 cwd（工作区）解析；绝对路径允许落在沙箱根（sandboxRoot || cwd）内，
 *  这样工作区在用户主目录下时，模型可以写桌面、下载等主目录内的其他位置。 */
function resolveSafe(cwd: string, p: string, sandboxRoot?: string): string {
  const root = path.resolve(sandboxRoot || cwd);
  const base = path.resolve(cwd);
  const resolved = path.isAbsolute(p || '.') ? path.resolve(p || '.') : path.resolve(base, p || '.');
  // Windows 盘符大小写不敏感，比较时统一小写
  const norm = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x);
  const nResolved = norm(resolved);
  const nRoot = norm(root);
  if (nResolved !== nRoot && !nResolved.startsWith(nRoot + path.sep)) {
    throw new Error(
      sandboxRoot && norm(path.resolve(cwd)) !== nRoot
        ? `路径越界: 目标必须在沙箱根 ${root} 内。工作区是 ${path.resolve(cwd)}，可用绝对路径访问桌面/下载等主目录下的其他位置`
        : `路径越界: 只能访问工作区 ${root} 内的文件`,
    );
  }
  return resolved;
}

/** Windows 下命令输出常见 GBK 编码，utf8 出现替换符时尝试回退解码 */
function decodeOutput(buf: Buffer): string {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n... (已截断，总长 ${text.length} 字符)`;
}

interface AuthOutcome {
  ok: boolean;
  output?: string;
}

/**
 * 统一的权限闸门：模式 + 规则 → 拒绝 / 免确认 / 弹窗确认。
 * 所有有副作用的工具都必须过这一关，不要在各自函数里手写 requestConfirm。
 */
async function authorize(
  ctx: ToolContext,
  tool: string,
  detail: string,
  target?: string,
  title?: string,
): Promise<AuthOutcome> {
  const decision = decidePermission({ tool, target, insideWorkspace: true });
  if (!decision.allowed) {
    return { ok: false, output: decision.reason || '当前权限模式不允许该操作' };
  }
  if (!decision.needsConfirm) return { ok: true };

  // 技能声明的 allowed-tools：命中即免确认。
  // 注意顺序——deny 规则和只读档在上面已经拦掉了，这里绕不过去。
  const grant = ctx.getActiveSkill?.();
  if (grant) {
    // 命令类工具只认命令模式：Bash(echo:*) 不能顺带把任意命令都放行
    if (tool === 'run_command' || tool === 'start_process') {
      if (skillAllowsCommand(grant, String(target || ''))) return { ok: true };
    } else if (skillAllowsTool(grant, tool)) {
      return { ok: true };
    }
  }

  if (!ctx.requestConfirm) return { ok: true };
  const allowed = await ctx.requestConfirm(title || `确认操作：${tool}`, detail, tool);
  return allowed ? { ok: true } : { ok: false, output: '用户拒绝了该操作' };
}

/**
 * 跨文件诊断结果的分层呈现。
 *
 * 为什么分层：2 层诊断会把「远处文件本来就有的错误」一起捞回来。
 * 如果平铺给模型，它往往会去修那些跟本轮改动无关的文件——既浪费迭代，
 * 又可能把别人正常工作的代码改坏。所以：
 *   distance=1（直接引用方）→ 明细，这是最可能被我改坏的
 *   distance≥2（间接引用方）→ 少量给明细，多了只给摘要
 */
function summarizeAffected(affected: AffectedResult, detailLimit = 10): string {
  const near = affected.diagnostics.filter((d) => (d.distance ?? 1) <= 1);
  const far = affected.diagnostics.filter((d) => (d.distance ?? 1) > 1);
  const fmt = (d: typeof affected.diagnostics[number]) =>
    `  ${d.file}:${d.line}:${d.column} TS${d.code} ${d.message}`;
  const parts: string[] = [];

  if (near.length > 0) {
    parts.push(
      `直接引用方：${near.length} 个错误（最可能由本次改动引起）\n`
      + near.slice(0, detailLimit).map(fmt).join('\n')
      + (near.length > detailLimit ? `\n  …(还有 ${near.length - detailLimit} 条)` : ''),
    );
  }

  if (far.length > 0) {
    if (far.length <= 3) {
      parts.push(`间接引用方：${far.length} 个错误\n${far.map(fmt).join('\n')}`);
    } else {
      const byFile = new Map<string, number>();
      for (const d of far) byFile.set(d.file, (byFile.get(d.file) ?? 0) + 1);
      const rows = [...byFile.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([file, n]) => `  ${file} → ${n} 个`);
      parts.push(
        `间接引用方：${byFile.size} 个文件共 ${far.length} 个错误。`
        + '这些很可能是仓库里原本就存在的问题，**不要主动去改**，除非能确认是本轮改动引起的：\n'
        + rows.join('\n')
        + (byFile.size > 8 ? `\n  …(还有 ${byFile.size - 8} 个文件)` : ''),
      );
    }
  }

  if (parts.length === 0) return '';
  const skipped = affected.skipped > 0 ? `\n（另有 ${affected.skipped} 个引用文件因预算未检查）` : '';
  return `${parts.join('\n\n')}${skipped}`;
}

/**
 * 写入后回灌诊断。
 * 语言服务没预热时不阻塞：触发预热并提示模型稍后确认。
 */
function diagnosticsAfterEdit(ctx: ToolContext, relFiles: string[], maxFiles = 3): string {
  const targets = relFiles
    .filter((f) => /\.(ts|tsx|mts|cts)$/i.test(f))
    .slice(0, maxFiles);
  if (targets.length === 0) return '';

  if (!isWarm(ctx.cwd)) {
    warmUp(ctx.cwd);
    return '\n\n(类型检查正在后台预热，稍后可用 run_diagnostics file=... 确认)';
  }

  const lines: string[] = [];
  let count = 0;
  for (const file of targets) {
    const result = getFileDiagnostics(ctx.cwd, file);
    if (!result.available || result.diagnostics.length === 0) continue;
    count += result.diagnostics.length;
    lines.push(...result.diagnostics.slice(0, 5).map((d) =>
      `  ${d.file}:${d.line}:${d.column} TS${d.code} ${d.message}`,
    ));
  }
  if (count > 0) {
    return `\n\n⚠ 该文件现在有 ${count} 个类型错误，请修复后再继续：\n${lines.join('\n')}`;
  }

  // 自己干净还不够：改了导出签名会把引用方改坏，错误只出现在别的文件里。
  // 查 2 层：a → b → c，只看直接引用者会漏掉 c。层数不往上调：3 层以上
  // 在 2000 文件级仓库里只是把远处的存量错误捞回来，慢且误导。
  const affected = getAffectedDiagnostics(ctx.cwd, targets[0], { maxFiles: 8, depth: 2, budgetMs: 1_800 });
  if (affected.available && affected.diagnostics.length > 0) {
    const summary = summarizeAffected(affected, 8);
    if (!summary) return '';
    return [
      `\n\n⚠ ${targets[0]} 自身没有错误，但引用它的 ${affected.checkedFiles.length} 个文件里有错误：`,
      summary,
      '只修与本次改动相关的；确认全量时运行 run_diagnostics。',
    ].filter(Boolean).join('\n');
  }

  return '';
}

function previewChange(filePath: string, before: string | null, after: string): string {
  const limit = 12_000;
  const beforeLines = before?.split(/\r?\n/) ?? [];
  const afterLines = after.split(/\r?\n/);
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix
    && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) suffix++;

  const context = 3;
  const prefixStart = Math.max(0, prefix - context);
  const beforeEnd = beforeLines.length - suffix;
  const afterEnd = afterLines.length - suffix;
  const suffixEnd = Math.min(afterLines.length, afterEnd + context);
  const lines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    before === null ? '@@ 新建文件 @@' : '@@ 待应用改动 @@',
    ...afterLines.slice(prefixStart, prefix).map((line) => ` ${line}`),
    ...beforeLines.slice(prefix, beforeEnd).map((line) => `-${line}`),
    ...afterLines.slice(prefix, afterEnd).map((line) => `+${line}`),
    ...afterLines.slice(afterEnd, suffixEnd).map((line) => ` ${line}`),
  ];
  const preview = lines.join('\n');
  return preview.length > limit ? `${preview.slice(0, limit)}\n…（diff 预览已截断）` : preview;
}

async function writeAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.xxy-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tempPath, content, 'utf8');
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

// ============ 工具定义 ============

export function getBuiltinToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'list_dir',
      description: '列出工作区内某个目录的内容（文件与子目录）。path 为相对工作区的路径，默认根目录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录路径（相对或绝对，必须在工作区内）' },
        },
      },
    },
    {
      name: 'read_file',
      description: '读取工作区内一个文本文件的内容，带行号。大文件自动截断，可用 offset 指定起始行。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          offset: { type: 'number', description: '起始行号（从 1 开始），可选' },
        },
        required: ['path'],
      },
    },
    {
      name: 'write_file',
      description: '创建或覆盖工作区内的一个文件。用于新建文件或整体重写，修改已有文件优先用 edit_file。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'edit_file',
      description: '对工作区内文件做精确字符串替换。old_string 必须与文件内容完全一致且唯一，否则报错；有多处匹配时提供更大的上下文或设置 replace_all。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          old_string: { type: 'string', description: '要被替换的原文（精确匹配）' },
          new_string: { type: 'string', description: '替换后的新文本' },
          replace_all: { type: 'boolean', description: '替换所有匹配项，默认 false' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
    {
      name: 'apply_patch',
      description: `一次提交多个文件的改动，全部成功才落盘（原子）。跨文件重构、"改 A 的接口 + 改 B 的调用方"必须用它，不要分多次 edit_file。
每个 patch：{ path, op?: "replace"|"create"|"delete", old_string?, new_string?, replace_all? }，op 默认 replace。
空白容错：缩进/行尾空格/CRLF 差异会自动匹配；但内容必须一致。任一 patch 失败则整批不写。`,
      parameters: {
        type: 'object',
        properties: {
          patches: {
            type: 'array',
            description: '按顺序应用的补丁，最多 20 个文件',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '相对工作区的路径' },
                op: { type: 'string', enum: ['replace', 'create', 'delete'], description: '默认 replace' },
                old_string: { type: 'string', description: 'replace 时必填：要被替换的原文' },
                new_string: { type: 'string', description: 'replace/create 时必填：替换后的内容' },
                replace_all: { type: 'boolean', description: '替换所有匹配（仅精确匹配时可用）' },
              },
              required: ['path'],
            },
          },
        },
        required: ['patches'],
      },
    },
    {
      name: 'run_command',
      description: `在项目根目录执行 shell 命令（Windows 使用 cmd /c）。用于构建、测试、git、安装依赖等。执行前会请求用户确认。禁止交互式命令。
需要长期运行的东西（dev server、watch、npm run dev）不要用它——用 start_process，否则会一直阻塞到超时。
cwd 传相对工作区的目录（如技能目录），不要自己拼绝对路径。`,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录（相对工作区），默认工作区根目录' },
          timeout_ms: { type: 'number', description: '超时毫秒数，默认 120000，上限 300000' },
        },
        required: ['command'],
      },
    },
    {
      name: 'start_process',
      description: `在后台启动一个常驻进程并立即返回（dev server、文件监听、长任务）。不会阻塞，进程会一直活着直到 kill_process 或应用退出。
启动后用 read_process_output 读日志；确认服务起来后再做别的事。`,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令，例如 npm run dev' },
          cwd: { type: 'string', description: '工作目录（相对工作区），默认工作区根目录' },
          env: { type: 'object', description: '额外环境变量，例如 {"PORT":"5173"}' },
        },
        required: ['command'],
      },
    },
    {
      name: 'read_process_output',
      description: '读取后台进程的输出。默认只返回上次读取之后的增量；wait_ms 可等待新输出（最长 30 秒），适合等编译完成或服务就绪。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'start_process 返回的进程 id' },
          offset: { type: 'number', description: '读取起点偏移，通常填上次返回的 nextOffset，可选' },
          tail: { type: 'number', description: '只取末尾 N 个字符，可选' },
          wait_ms: { type: 'number', description: '等待新输出的毫秒数，可选，上限 30000' },
        },
        required: ['id'],
      },
    },
    {
      name: 'kill_process',
      description: '终止一个后台进程（连同它派生的子进程）。任务结束或端口被占用时务必清理。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '进程 id' },
        },
        required: ['id'],
      },
    },
    {
      name: 'list_processes',
      description: '列出当前工作区启动的后台进程及其状态（运行中/已退出/退出码）。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'web_fetch',
      description: '抓取一个网页或 JSON 接口并转成纯文本。用于查官方文档、API 说明、报错含义、版本变更。返回正文（已去标签、已截断）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整 http/https 地址' },
          max_chars: { type: 'number', description: '最多返回多少字符，默认 24000' },
        },
        required: ['url'],
      },
    },
    {
      name: 'web_search',
      description: '联网搜索（Bing，失败自动切 DuckDuckGo），返回标题、链接、摘要。用于不确定该看哪个文档时。搜到链接后可用 web_fetch 读正文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索词，越具体越好' },
        },
        required: ['query'],
      },
    },
    {
      name: 'run_diagnostics',
      description: '运行类型检查 / lint（项目 typecheck、lint 脚本，或本地 tsc），把错误列出来。改完代码后必须调用它验证，不要假设改对了。检查单个文件时会顺带检查引用它的文件，能发现「改了签名把别处改坏」的跨文件错误。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '只关心某个文件时填它的路径，可选；省略则返回项目级结果' },
          affected: { type: 'boolean', description: '检查单文件时是否连带检查引用它的文件，默认 true' },
          depth: { type: 'number', description: '跨文件检查的层数 1-3，默认 2（a→b→c 的链式改动需要 2 层）。3 层只在明确怀疑远端受影响时用，会更慢且可能带出无关的存量错误' },
        },
      },
    },
    {
      name: 'list_skills',
      description: '列出本机与本项目注册的技能（名称、用途、触发条件）。做不确定的专门任务前先看一眼有没有对应技能。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'use_skill',
      description: '取回某个技能的完整说明（步骤、脚本、注意事项），之后按说明执行。技能目录里的脚本可用 run_command 运行。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '技能 id 或名称，来自 list_skills / 系统提示词里的技能目录' },
        },
        required: ['id'],
      },
    },
    {
      name: 'search_files',
      description: '在工作区内搜索。三种用法：query 匹配文件名子串；content 匹配文件内容；glob 按通配符过滤（如 **/*.ts）。会遵守 .gitignore。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '文件名/路径关键字（模糊匹配）' },
          content: { type: 'string', description: '文件内容关键字（默认大小写不敏感）' },
          glob: { type: 'string', description: '通配符过滤，例如 **/*.{ts,tsx}，可选' },
          path: { type: 'string', description: '搜索起点目录，默认工作区根目录' },
          case_sensitive: { type: 'boolean', description: '内容匹配是否区分大小写，默认 false' },
        },
      },
    },
    {
      name: 'search_codebase',
      description:
        '语义检索工作区代码库（向量检索）：用自然语言或关键词描述要找的实现、函数、配置，返回最相关的代码片段（含文件路径与行号）。不知道代码在哪个文件时优先用它；若返回为空说明索引尚未建立。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索意图，例如「登录态校验在哪里」「ollama 适配器怎么处理工具调用」' },
          top_k: { type: 'number', description: '返回片段数量，默认 6' },
        },
        required: ['query'],
      },
    },
     {
      name: 'build_codebase_index',
      description:
        '为当前工作区建立/更新语义索引（向量化所有源码文件）。search_codebase 返回空或代码刚大改过时调用它，之后再用 search_codebase 检索。耗时可能较长。',
      parameters: {
        type: 'object',
        properties: {
          rebuild: { type: 'boolean', description: 'true = 全量重建（忽略增量缓存），默认 false' },
        },
      },
    },
    {
      name: 'git_status',
      description: '查看当前仓库的 Git 状态：当前分支、已修改/已暂存/未跟踪文件。改完代码准备提交前先看一眼。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'git_diff',
      description: '查看工作区的改动内容（unified diff）。用于提交前自查改了什么。',
      parameters: {
        type: 'object',
        properties: {
          staged: { type: 'boolean', description: 'true = 查看已暂存的改动，默认 false（未暂存）' },
          file: { type: 'string', description: '只看某个文件，可选' },
        },
      },
    },
    {
      name: 'git_log',
      description: '查看最近的提交记录（oneline 格式），用于了解仓库历史与提交信息风格。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '条数，默认 10，上限 50' },
        },
      },
    },
    {
      name: 'git_commit',
      description: '把改动提交到 Git。会先把改动暂存（默认全部），再以给定 message 提交。提交前会请求用户确认。message 用一句话说明改了什么、为什么。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '提交说明（一句话，不要空泛）' },
          files: {
            type: 'array',
            description: '只提交指定文件/目录，可选；省略则提交全部改动',
            items: { type: 'string' },
          },
        },
        required: ['message'],
      },
    },
    {
      name: 'git_create_branch',
      description: '创建并切换到新分支。适合在动手改代码前隔离风险。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '分支名，例如 feature/login-fix' },
        },
        required: ['name'],
      },
    },
    {
      name: 'memory',
      description: `读写你的长期记忆（跨会话生效，每次新会话自动注入）。两种范围：
- workspace（默认）：当前项目的约定与事实，如端口/命令/架构决定/踩坑教训。
- global：用户本人的偏好与习惯，跨项目生效，如"回复要简洁中文"。
写入免确认（这是你的私有笔记区，不是用户文件）。
何时记：用户明确说"记住…"，或用户表达偏好/纠正你的做法/给出项目关键事实时，当场用 append 记一条（一句话一条，带结论不要带过程）。
不要记：一次性任务细节、代码内容、临时状态。记忆快满时用 replace 合并或删除过时条目。`,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'append', 'replace'], description: 'read=查看；append=追加一条；replace=修正旧条目' },
          scope: { type: 'string', enum: ['workspace', 'global'], description: '默认 workspace' },
          text: { type: 'string', description: 'append 时的内容（一条，≤4000 字符）' },
          old_text: { type: 'string', description: 'replace 时必填：要改掉的原文（逐字匹配且唯一，含日期前缀）' },
          new_text: { type: 'string', description: 'replace 时的新文本，传空串表示删除该条' },
        },
        required: ['action'],
      },
    },
    {
      name: 'install_skill',
      description: `从地址安装技能到技能库，安装成功后立即可以 list_skills / use_skill 调用。支持：
- GitHub 仓库或目录地址（自动定位 SKILL.md，连不上自动尝试 jsDelivr 镜像）
- Gitee 仓库地址（国内网络推荐）
- raw.githubusercontent.com / cdn.jsdelivr.net 的 SKILL.md 或技能 JSON 直链
用户发来一个技能地址（比如"装这个技能: https://github.com/..."）时，用这个工具安装，装完告诉用户技能名和用法。`,
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '技能地址（GitHub/Gitee 仓库、目录、或 SKILL.md / JSON 直链）' },
        },
        required: ['url'],
      },
    },
  ];
}

export function isBuiltinTool(name: string): boolean {
  return [
    'list_dir', 'read_file', 'write_file', 'edit_file',
    'run_command', 'search_files', 'search_codebase', 'build_codebase_index',
    'git_status', 'git_diff', 'git_log', 'git_commit', 'git_create_branch',
    'start_process', 'read_process_output', 'kill_process', 'list_processes',
    'web_fetch', 'web_search', 'run_diagnostics',
    'apply_patch', 'list_skills', 'use_skill', 'memory', 'install_skill',
  ].includes(name);
}

// ============ 工具执行 ============

export async function executeBuiltinTool(
  name: string,
  args: Record<string, any>,
  ctx: ToolContext
): Promise<{ success: boolean; output: string }> {
  try {
    // 技能范围闸门：放在最前面，覆盖所有内置工具。
    // 全局权限（deny / 只读档）不受影响——这里只按技能声明的白名单收窄。
    const scopeTarget = (name === 'run_command' || name === 'start_process')
      ? String(args.command || '')
      : undefined;
    const scope = checkSkillScope(ctx.getActiveSkill?.() || null, name, scopeTarget);
    if (!scope.allowed) {
      return { success: false, output: scope.reason || '当前技能授权范围不允许该操作' };
    }

    switch (name) {
      case 'list_dir': return await toolListDir(ctx, args);
      case 'read_file': return await toolReadFile(ctx, args);
      case 'write_file': return await toolWriteFile(ctx, args);
      case 'edit_file': return await toolEditFile(ctx, args);
      case 'run_command': return await toolRunCommand(ctx, args);
      case 'search_files': return await toolSearchFiles(ctx, args);
      case 'search_codebase': return await toolSearchCodebase(ctx, args);
      case 'build_codebase_index': return await toolBuildIndex(ctx, args);
      case 'git_status': return await toolGitStatus(ctx);
      case 'git_diff': return await toolGitDiff(ctx, args);
      case 'git_log': return await toolGitLog(ctx, args);
      case 'git_commit': return await toolGitCommit(ctx, args);
      case 'git_create_branch': return await toolGitCreateBranch(ctx, args);
      case 'start_process': return await toolStartProcess(ctx, args);
      case 'read_process_output': return await toolReadProcessOutput(args);
      case 'kill_process': return toolKillProcess(ctx, args);
      case 'list_processes': return toolListProcesses(ctx);
      case 'web_fetch': return await toolWebFetch(args);
      case 'web_search': return await toolWebSearch(args);
      case 'run_diagnostics': return await toolRunDiagnostics(ctx, args);
      case 'apply_patch': return await toolApplyPatch(ctx, args);
      case 'list_skills': return toolListSkills(ctx);
      case 'use_skill': return toolUseSkill(ctx, args);
      case 'memory': return toolMemory(ctx, args);
      case 'install_skill': return await toolInstallSkill(args);
      default: return { success: false, output: `未知工具: ${name}` };
    }
  } catch (e: any) {
    logger.error(`内置工具 ${name} 执行失败: ${e.message}`);
    return { success: false, output: `执行失败: ${e.message}` };
  }
}

/** 从地址安装技能：下载与解析在 skill-remote.ts，这里只做结果呈现 */
async function toolInstallSkill(args: any) {
  const url = String(args.url || '').trim();
  if (!url) return { success: false, output: '缺少 url 参数' };
  const r = await installSkillFromUrl(url);
  if (!r.success || !r.skill) return { success: false, output: r.error || '安装失败' };
  return {
    success: true,
    output: [
      `技能已安装到技能库：`,
      `- id: ${r.skill.id}`,
      `- 名称: ${r.skill.name}`,
      `- 描述: ${r.skill.description}`,
      `现在可以立即用 use_skill（id=${r.skill.id}）加载并按其说明执行任务。`,
    ].join('\n'),
  };
}

/** 长期记忆：固定文件读写，不走工作区沙箱（路径由本模块决定，模型传不进任意路径），写入免确认 */
function toolMemory(ctx: ToolContext, args: any) {
  const action = String(args.action || '');
  const scope = args.scope === 'global' ? 'global' : 'workspace';
  const label = scope === 'global' ? '全局记忆' : '项目记忆';
  const filePath = scope === 'global'
    ? getGlobalMemoryPath()
    : getWorkspaceMemoryPath(ctx.cwd);

  if (action === 'read') {
    const content = readMemoryText(filePath);
    if (!content) return { success: true, output: `${label}目前是空的。` };
    return { success: true, output: truncate(content) };
  }

  if (action === 'append') {
    const r = appendMemory(filePath, String(args.text || ''), label);
    return { success: r.ok, output: r.output };
  }

  if (action === 'replace') {
    if (typeof args.old_text !== 'string' || !args.old_text) {
      return { success: false, output: 'replace 需要 old_text（可先 action=read 查看原文）' };
    }
    const r = replaceMemory(filePath, args.old_text, String(args.new_text ?? ''));
    return { success: r.ok, output: r.output };
  }

  return { success: false, output: `未知 action: ${action}（支持 read / append / replace）` };
}

async function toolListDir(ctx: ToolContext, args: any) {
  const dir = resolveSafe(ctx.cwd, args.path || '.', ctx.sandboxRoot);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const lines: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      lines.push(`[目录] ${entry.name}/`);
    } else {
      let size = 0;
      try { size = (await fs.stat(path.join(dir, entry.name))).size; } catch {}
      lines.push(`[文件] ${entry.name} (${formatSize(size)})`);
    }
  }
  if (lines.length === 0) return { success: true, output: '(空目录)' };
  return { success: true, output: truncate(lines.join('\n')) };
}

async function toolReadFile(ctx: ToolContext, args: any) {
  if (!args.path) throw new Error('缺少 path 参数');
  const filePath = resolveSafe(ctx.cwd, args.path, ctx.sandboxRoot);
  const stat = await fs.stat(filePath);
  if (stat.size > 2 * 1024 * 1024) throw new Error('文件过大（>2MB），不支持读取');
  const raw = await fs.readFile(filePath, 'utf8');
  const allLines = raw.split('\n');
  const offset = Math.max(1, parseInt(args.offset, 10) || 1);
  const slice = allLines.slice(offset - 1, offset - 1 + MAX_READ_LINES);
  const numbered = slice.map((line, i) => {
    const clipped = line.length > 500 ? line.slice(0, 500) + '…' : line;
    return `${String(offset + i).padStart(5)} | ${clipped}`;
  });
  let output = numbered.join('\n');
  if (offset - 1 + MAX_READ_LINES < allLines.length) {
    output += `\n... (共 ${allLines.length} 行，已截断。可用 offset 参数继续读取)`;
  }
  return { success: true, output: truncate(output, MAX_FILE_CHARS) };
}

async function toolWriteFile(ctx: ToolContext, args: any) {
  if (!args.path || typeof args.content !== 'string') throw new Error('缺少 path 或 content 参数');
  const filePath = resolveSafe(ctx.cwd, args.path, ctx.sandboxRoot);
  let before: string | null = null;
  try { before = await fs.readFile(filePath, 'utf8'); } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const auth = await authorize(ctx, 'write_file', previewChange(args.path, before, args.content), filePath, '应用文件改动');
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了文件改动' };
  if (ctx.checkpointId) {
    const { rememberBeforeWrite } = await import('./checkpoints');
    await rememberBeforeWrite(ctx.checkpointId, filePath, before);
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeAtomically(filePath, args.content);
  logger.info(`Agent 写入文件: ${filePath}`);
  return {
    success: true,
    output: `已写入 ${args.path}（${args.content.length} 字符）${diagnosticsAfterEdit(ctx, [args.path])}`,
  };
}

async function toolEditFile(ctx: ToolContext, args: any) {
  const { path: p, old_string: oldStr, new_string: newStr } = args;
  if (!p || typeof oldStr !== 'string' || typeof newStr !== 'string') {
    throw new Error('缺少 path / old_string / new_string 参数');
  }
  if (oldStr === newStr) throw new Error('old_string 与 new_string 相同');
  const filePath = resolveSafe(ctx.cwd, p, ctx.sandboxRoot);
  const content = await fs.readFile(filePath, 'utf8');

  // 精确 → 换行符 → 行尾空白 → 忽略缩进，逐级降级；内容本身必须一致
  const result = applyEdit(content, oldStr, newStr, args.replace_all === true);
  if (!result.ok) return { success: false, output: result.error || '编辑失败' };
  const updated = result.content!;

  const auth = await authorize(ctx, 'edit_file', previewChange(p, content, updated), filePath, '应用文件改动');
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了文件改动' };

  if (ctx.checkpointId) {
    const { rememberBeforeWrite } = await import('./checkpoints');
    await rememberBeforeWrite(ctx.checkpointId, filePath, content);
  }
  await writeAtomically(filePath, updated);
  logger.info(`Agent 编辑文件: ${filePath}（匹配策略 ${result.strategy}）`);
  const how = result.strategy === 'exact' ? '' : `（按 ${result.strategy} 容错匹配）`;
  return { success: true, output: `已编辑 ${p}${how}${diagnosticsAfterEdit(ctx, [p])}` };
}

async function toolApplyPatch(ctx: ToolContext, args: any) {
  const ops: PatchOp[] = Array.isArray(args.patches) ? args.patches : [];
  if (ops.length === 0) throw new Error('patches 不能为空');
  if (ops.length > 20) throw new Error('单次补丁最多 20 个文件，请分批提交');

  // 先全量校验，任何一个不合法就整批不写
  const plan = await planPatches(ops, (p) => resolveSafe(ctx.cwd, p, ctx.sandboxRoot));
  if (!plan.ok) {
    const idx = typeof plan.failedIndex === 'number' ? `第 ${plan.failedIndex + 1} 个文件：` : '';
    return {
      success: false,
      output: `补丁未应用（整批回滚，没有写入任何文件）。${idx}${plan.error}`,
    };
  }

  const auth = await authorize(ctx, 'apply_patch', summarizePatches(plan.patches), plan.patches[0]?.absPath, '应用文件改动（批量）');
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了这批改动' };

  if (ctx.checkpointId) {
    const { rememberBeforeWrite } = await import('./checkpoints');
    for (const patch of plan.patches) {
      await rememberBeforeWrite(ctx.checkpointId, patch.absPath, patch.before);
    }
  }

  const done: string[] = [];
  for (const patch of plan.patches) {
    if (patch.how === 'delete') {
      await fs.unlink(patch.absPath);
      done.push(`删除 ${patch.relPath}`);
      continue;
    }
    await fs.mkdir(path.dirname(patch.absPath), { recursive: true });
    await writeAtomically(patch.absPath, patch.after);
    done.push(`${patch.how === 'create' ? '新建' : '修改'} ${patch.relPath}`);
  }
  logger.info(`Agent 应用补丁：${done.join('，')}`);
  const diag = diagnosticsAfterEdit(ctx, plan.patches.map((p) => p.relPath));
  return { success: true, output: `已应用 ${done.length} 个文件改动：\n${done.join('\n')}${diag}` };
}

async function toolRunCommand(ctx: ToolContext, args: any) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('缺少 command 参数');
  // 技能脚本 / monorepo 子包需要在自己的目录里跑，路径仍受工作区沙箱约束
  const cwd = resolveSafe(ctx.cwd, args.cwd || '.', ctx.sandboxRoot);

  // 交互式/危险命令拦截
  const blocked = /^\s*(ssh|telnet|sudo|su\s|shutdown|restart|format|diskpart)\b/i.test(command)
    || /\b(pause|choice)\b/i.test(command);
  if (blocked) {
    return { success: false, output: '该命令被安全策略拦截（交互式或高危命令）' };
  }

  // 权限闸门：模式 / 规则 / 弹窗
  const auth = await authorize(ctx, 'run_command', command, command, '执行终端命令');
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了该命令的执行' };

  const timeout = Math.min(300_000, Math.max(5_000, parseInt(args.timeout_ms, 10) || CMD_TIMEOUT_MS));

  return await new Promise<{ success: boolean; output: string }>((resolve) => {
    exec(command, {
      cwd,
      timeout,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      encoding: 'buffer',
    } as any, (error, stdout, stderr) => {
      const out = decodeOutput(Buffer.from(stdout as any || ''));
      const err = decodeOutput(Buffer.from(stderr as any || ''));
      let output = '';
      if (out.trim()) output += out;
      if (err.trim()) output += (output ? '\n--- stderr ---\n' : '') + err;
      if (error && (error as any).killed) {
        output += `\n[命令超时（${timeout}ms）被终止]`;
      } else if (error) {
        output += `\n[退出码: ${error.code ?? '非零'}]`;
      }
      if (!output.trim()) {
        output = error ? `[退出码: ${(error as any).code ?? 1}，无输出]` : '(命令执行完成，无输出)';
      }
      resolve({
        success: !error,
        output: truncate(output.trim()),
      });
    });
  });
}

async function toolSearchFiles(ctx: ToolContext, args: any) {
  const query = String(args.query || '').trim();
  const content = String(args.content || '').trim();
  if (!query && !content) throw new Error('缺少 query 或 content 参数');
  const root = resolveSafe(ctx.cwd, args.path || '.', ctx.sandboxRoot);

  const result = await searchWorkspace({
    root,
    content: content || undefined,
    name: query || undefined,
    glob: args.glob ? String(args.glob) : undefined,
    caseSensitive: args.case_sensitive === true || args.case_sensitive === 'true',
    maxHits: 80,
  });

  if (result.hits.length === 0) {
    return {
      success: true,
      output: `(未找到匹配项，已扫描 ${result.scannedFiles} 个文件${args.glob ? `，glob=${args.glob}` : ''})`,
    };
  }

  const lines = result.hits.map((h) =>
    h.line ? `${h.file}:${h.line}: ${h.text}` : h.file,
  );
  const footer = result.reason ? `\n... (${result.reason})` : '';
  return {
    success: true,
    output: truncate(lines.join('\n') + footer, MAX_OUTPUT_CHARS + 4096),
  };
}

// ============ 后台进程 ============

async function toolStartProcess(ctx: ToolContext, args: any) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('缺少 command 参数');
  const dir = resolveSafe(ctx.cwd, args.cwd || '.', ctx.sandboxRoot);
  const env = args.env && typeof args.env === 'object'
    ? Object.fromEntries(Object.entries(args.env).map(([k, v]) => [k, String(v)]))
    : undefined;

  const auth = await authorize(
    ctx,
    'start_process',
    `命令：${command}\n目录：${dir}\n\n进程会持续运行，直到被终止或应用退出。`,
    command,
    '启动后台进程',
  );
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了启动该进程' };

  const info = startProcess(command, { cwd: dir, env });
  await new Promise((r) => setTimeout(r, 400));
  const initial = await readProcessOutput(info.id, { offset: 0, tail: 2000 });

  return {
    success: true,
    output: [
      `已启动进程 ${info.id}（pid=${info.pid}，状态 ${info.status}）`,
      `命令：${command}`,
      initial.output.trim() ? `初始输出：\n${initial.output.trim()}` : '(暂无输出，稍后用 read_process_output 读取)',
      `提示：读取日志用 read_process_output {id:"${info.id}", wait_ms:2000}；结束后用 kill_process 清理。`,
    ].join('\n'),
  };
}

async function toolReadProcessOutput(args: any) {
  const id = String(args.id || '').trim();
  if (!id) throw new Error('缺少 id 参数');
  const r = await readProcessOutput(id, {
    offset: typeof args.offset === 'number' ? args.offset : undefined,
    tail: typeof args.tail === 'number' ? args.tail : undefined,
    waitMs: typeof args.wait_ms === 'number' ? args.wait_ms : undefined,
  });
  if (!r.ok || !r.info) return { success: false, output: r.message || '读取失败' };

  const head = `进程 ${id}：${r.info.status}${r.info.exitCode != null ? `（exit=${r.info.exitCode}）` : ''}，累计 ${r.info.totalChars} 字符`;
  const body = r.output.trim() || '(没有新输出)';
  return {
    success: true,
    output: truncate(`${head}\n${body}\n[nextOffset=${r.nextOffset}]`),
  };
}

function toolKillProcess(ctx: ToolContext, args: any) {
  const id = String(args.id || '').trim();
  if (!id) throw new Error('缺少 id 参数');
  const decision = decidePermission({ tool: 'kill_process', target: id, insideWorkspace: true });
  if (!decision.allowed) return { success: false, output: decision.reason || '当前权限模式不允许终止进程' };
  const r = killProcess(id);
  return { success: r.ok, output: r.message };
}

function toolListProcesses(ctx: ToolContext) {
  const list = listProcesses(ctx.cwd);
  if (list.length === 0) return { success: true, output: '(当前工作区没有后台进程)' };
  const lines = list.map((p) => {
    const state = p.status === 'running'
      ? '运行中'
      : `已结束${p.exitCode != null ? ` code=${p.exitCode}` : ''}`;
    return `- ${p.id} [${state}] pid=${p.pid ?? '?'} 输出 ${p.totalChars} 字符 · ${p.command}`;
  });
  return { success: true, output: lines.join('\n') };
}

// ============ 联网 ============

async function toolWebFetch(args: any) {
  const url = String(args.url || '').trim();
  if (!url) throw new Error('缺少 url 参数');
  const maxChars = Math.max(2_000, Math.min(60_000, Number(args.max_chars) || 24_000));
  const result = await webFetch(url, maxChars);
  const head = [
    `URL: ${result.url}`,
    result.title ? `标题: ${result.title}` : '',
    `类型: ${result.contentType}`,
  ].filter(Boolean).join('\n');
  return {
    success: true,
    output: truncate(`${head}\n\n${result.text}`, maxChars + 600),
  };
}

async function toolWebSearch(args: any) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('缺少 query 参数');
  const { items, engine } = await webSearch(query);
  const lines = items.map((item, i) =>
    `${i + 1}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ''}`,
  );
  return {
    success: true,
    output: `搜索「${query}」（来源 ${engine}，${items.length} 条）：\n${lines.join('\n')}\n\n提示：需要正文就用 web_fetch 打开其中链接。`,
  };
}

// ============ 诊断 ============

async function toolRunDiagnostics(ctx: ToolContext, args: any) {
  const file = args.file ? String(args.file) : undefined;
  // 默认查 2 层：a → b → c 的链式改动，只看直接引用者会把 c 漏掉
  const depth = Math.max(1, Math.min(3, parseInt(args.depth, 10) || 2));

  // 单文件走 Language Service：几十毫秒，能做到「改完立刻知道」
  if (file) {
    const precise = getFileDiagnostics(ctx.cwd, file);
    if (precise.available) {
      const wantAffected = args.affected !== false;
      const affected = wantAffected
        ? getAffectedDiagnostics(ctx.cwd, file, { maxFiles: 14, depth, budgetMs: 2_500 })
        : null;
      const affectedDiags = affected?.diagnostics || [];

      if (precise.diagnostics.length === 0 && affectedDiags.length === 0) {
        const extra = affected && affected.checkedFiles.length > 0
          ? `，引用它的 ${affected.checkedFiles.length} 个文件也没有错误`
          : '';
        return {
          success: true,
          output: `${file} 没有类型错误${extra}（Language Service，${precise.durationMs + (affected?.durationMs || 0)}ms）`,
        };
      }

      const blocks: string[] = [];
      if (precise.diagnostics.length > 0) {
        const lines = precise.diagnostics.slice(0, 40).map((d) =>
          `  ${d.file}:${d.line}:${d.column}  TS${d.code} ${d.message}`,
        );
        const more = precise.diagnostics.length > 40 ? `\n  …(还有 ${precise.diagnostics.length - 40} 条)` : '';
        blocks.push(`${file} 有 ${precise.diagnostics.length} 个错误：\n${lines.join('\n')}${more}`);
      }
      if (affectedDiags.length > 0 && affected) {
        const summary = summarizeAffected(affected, 20);
        if (summary) {
          blocks.push(
            `引用它的 ${affected.checkedFiles.length} 个文件里有 ${affectedDiags.length} 个错误`
            + `${affected.skipped > 0 ? `（另有 ${affected.skipped} 个引用文件未检查）` : ''}：\n`
            + summary,
          );
        }
      }
      return {
        success: true,
        output: `${blocks.join('\n\n')}\n\n（Language Service，${precise.durationMs + (affected?.durationMs || 0)}ms）`,
      };
    }
    // LS 不可用时不直接失败，回落到项目级 tsc（下面继续）
  }

  const report = await runDiagnostics(ctx.cwd, { file });
  // 工具本身执行成功；报告里有没有错误由文本表达，避免被上层当成「工具挂了」
  return { success: true, output: formatDiagnostics(report) };
}

// ============ 技能 ============

function toolListSkills(ctx: ToolContext) {
  const skills = loadSkills(ctx.cwd);
  if (skills.length === 0) {
    return {
      success: true,
      output: '(没有注册任何技能。可在 userData/skills 或项目 .xxy/skills 下放 SKILL.md)',
    };
  }
  const lines = skills.map((s) => {
    const trigger = s.whenToUse ? `\n    适用：${s.whenToUse}` : '';
    return `- ${s.id}（${s.name}）：${s.description}${trigger}`;
  });
  return { success: true, output: `共 ${skills.length} 个技能：\n${lines.join('\n')}` };
}

function toolUseSkill(ctx: ToolContext, args: any) {
  const id = String(args.id || '').trim();
  if (!id) throw new Error('缺少 id 参数');
  const result = getSkillBody(id, ctx.cwd);
  if (!result.ok || !result.skill) return { success: false, output: result.error || '技能不存在' };

  // 技能自带的授权声明：命中后本轮这些工具/命令不再逐次弹窗
  const grant = buildSkillGrant(result.skill);
  ctx.onSkillActivated?.(grant);

  return {
    success: true,
    output: [
      `# 技能：${result.skill.name}（${result.skill.id}）`,
      `来源：${result.skill.source} · ${result.skill.filePath}`,
      '',
      result.body || '(该技能没有正文)',
      '',
      '## 本技能的授权范围',
      describeSkillGrant(grant),
      '',
      describeSkillScripts(result.skill, ctx.cwd),
    ].join('\n'),
  };
}

// ============ 语义检索（RAG）============

async function toolSearchCodebase(ctx: ToolContext, args: any) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('缺少 query 参数');
  const topK = Math.max(1, Math.min(20, parseInt(args.top_k, 10) || 6));

  const { search, stats, getConfig } = await import('../rag/rag-store');
  const { embed } = await import('../rag/embedder');

  const s = stats(ctx.cwd);
  if (s.chunks === 0) {
    return {
      success: true,
      output: '(代码库索引为空。请先调用 build_codebase_index 建立索引，或改用 search_files 做关键字搜索。)',
    };
  }

  const cfg = getConfig();
  const hits = await search(ctx.cwd, query, topK, async (texts) => {
    try {
      const r = await embed(texts, cfg);
      return r.vectors;
    } catch {
      return []; // search() 内部会自动回退到本地哈希向量
    }
  });

  if (hits.length === 0) {
    return { success: true, output: `(未检索到与「${query}」相关的代码片段，可试试更具体的关键词或先重建索引)` };
  }

  const blocks = hits.map((h) => {
    const head = `── ${h.path}:${h.startLine}-${h.endLine}  (相关度 ${h.score.toFixed(3)})`;
    const body = h.content.length > 1800 ? h.content.slice(0, 1800) + '\n…(片段截断)' : h.content;
    return `${head}\n${body}`;
  });
  return { success: true, output: truncate(blocks.join('\n\n'), MAX_FILE_CHARS) };
}

async function toolBuildIndex(ctx: ToolContext, args: any) {
  const rebuild = args?.rebuild === true || args?.rebuild === 'true';
  const { buildIndex } = await import('../rag/indexer');
  const { clearWorkspace } = await import('../rag/rag-store');

  if (rebuild) clearWorkspace(ctx.cwd);

  const result = await buildIndex(ctx.cwd, () => {});
  if (!result.ok) {
    return { success: false, output: `索引失败: ${result.message || '未知错误'}` };
  }
  const backend = result.backend ? `（后端：${result.backend}）` : '';
  return {
    success: true,
    output: `索引完成：处理 ${result.files} 个文件，新增 ${result.chunks} 个向量块${backend}。现在可以用 search_codebase 检索了。`,
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ============ Git 工具 ============

function runGit(args: string, cwd: string, timeout = 30_000): Promise<{ ok: boolean; output: string; raw: string }> {
  return new Promise((resolve) => {
    exec(`git ${args}`, { cwd: path.resolve(cwd), timeout, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      const raw = (stdout || '') + (stderr || '');
      resolve({ ok: !error, output: raw.trim() || (error ? `退出码 ${error.code ?? '?'}` : ''), raw });
    });
  });
}

/** 非 git 仓库时返回统一失败，避免每次都让模型猜 */
async function ensureRepo(ctx: ToolContext): Promise<{ success: boolean; output: string }> {
  const r = await runGit('rev-parse --is-inside-work-tree', ctx.cwd);
  if (!r.ok || r.output !== 'true') {
    return { success: false, output: `工作区不是 Git 仓库（${ctx.cwd}），无法执行 git 操作` };
  }
  return { success: true, output: '' };
}

async function toolGitStatus(ctx: ToolContext): Promise<{ success: boolean; output: string }> {
  const repo = await ensureRepo(ctx);
  if (!repo.success) return repo;
  const branch = await runGit('branch --show-current', ctx.cwd);
  const status = await runGit('status --porcelain=v1 -u', ctx.cwd);
  if (!status.output) {
    return { success: true, output: `分支 ${branch.output || 'HEAD'}：工作区干净，没有未提交改动` };
  }
  const lines = status.raw.split('\n')
    .filter((l) => l.trim())  // 注意：不能用整体 trim 后的 output，porcelain 首行的前导空格是状态列
    .map((l) => {
    const code = l.slice(0, 2).trim();
    const file = l.slice(3).trim();
    const mark = code.includes('?') ? '未跟踪' : code.includes('D') ? '已删除' : code.includes('A') ? '新增' : code.includes('M') ? '已修改' : code;
    return `- [${mark}] ${file}`;
  });
  return { success: true, output: `分支 ${branch.output || 'HEAD'}，${lines.length} 个改动：\n${truncate(lines.join('\n'))}` };
}

async function toolGitDiff(ctx: ToolContext, args: any): Promise<{ success: boolean; output: string }> {
  const repo = await ensureRepo(ctx);
  if (!repo.success) return repo;
  const base = args?.staged === true || args?.staged === 'true' ? '--cached' : '';
  const fileArg = args?.file ? ` -- ${JSON.stringify(String(args.file))}` : '';
  const r = await runGit(`diff ${base}${fileArg}`, ctx.cwd);
  if (!r.ok) return { success: false, output: r.output };
  return { success: true, output: r.output ? truncate(r.output, MAX_FILE_CHARS) : '(无改动)' };
}

async function toolGitLog(ctx: ToolContext, args: any): Promise<{ success: boolean; output: string }> {
  const repo = await ensureRepo(ctx);
  if (!repo.success) return repo;
  const limit = Math.max(1, Math.min(50, parseInt(args?.limit, 10) || 10));
  const r = await runGit(`log --oneline -n ${limit}`, ctx.cwd);
  return r.ok
    ? { success: true, output: r.output || '(还没有提交记录)' }
    : { success: false, output: r.output };
}

async function toolGitCommit(ctx: ToolContext, args: any): Promise<{ success: boolean; output: string }> {
  const message = String(args?.message || '').trim();
  if (!message) throw new Error('缺少 message 参数');
  const repo = await ensureRepo(ctx);
  if (!repo.success) return repo;

  // 暂存：指定文件则逐个 add，否则全量 add
  if (Array.isArray(args?.files) && args.files.length > 0) {
    const paths = args.files.map((f: any) => JSON.stringify(String(f))).join(' ');
    const add = await runGit(`add -- ${paths}`, ctx.cwd);
    if (!add.ok) return { success: false, output: `git add 失败: ${add.output}` };
  } else {
    const add = await runGit('add -A', ctx.cwd);
    if (!add.ok) return { success: false, output: `git add 失败: ${add.output}` };
  }
  const staged = await runGit('diff --cached --name-only', ctx.cwd);
  if (!staged.output.trim()) return { success: true, output: '(没有可提交的改动)' };

  const safeMsg = message.replace(/[\r\n"]+/g, ' ').slice(0, 200);
  const auth = await authorize(
    ctx,
    'git_commit',
    `提交 ${staged.output.split('\n').length} 个文件：\n${staged.output}\n\n提交信息：${safeMsg}`,
    safeMsg,
    'Git 提交',
  );
  if (!auth.ok) return { success: false, output: auth.output || '用户拒绝了这次提交' };
  const commit = await runGit(`commit -m "${safeMsg}"`, ctx.cwd);
  if (!commit.ok) return { success: false, output: `git commit 失败: ${commit.output}` };
  const hash = await runGit('rev-parse --short HEAD', ctx.cwd);
  logger.info(`Agent git commit: ${hash.output} ${safeMsg}`);
  return { success: true, output: `已提交 ${hash.output}：${safeMsg}\n${staged.output}` };
}

async function toolGitCreateBranch(ctx: ToolContext, args: any): Promise<{ success: boolean; output: string }> {
  const name = String(args?.name || '').trim();
  if (!name || /[^\w./\-]/.test(name)) throw new Error('缺少 name 参数或分支名含非法字符');
  const repo = await ensureRepo(ctx);
  if (!repo.success) return repo;
  const r = await runGit(`checkout -b ${JSON.stringify(name)}`, ctx.cwd);
  return r.ok
    ? { success: true, output: `已创建并切换到分支 ${name}` }
    : { success: false, output: `创建分支失败: ${r.output}` };
}
