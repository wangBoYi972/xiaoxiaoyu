/**
 * 技能加载器（Claude Code SKILL.md 兼容）。
 *
 * 之前的技能系统只是个「systemPrompt 字符串」，Agent 循环根本不看它。
 * 这里改成渐进式披露：
 *   1. 启动时只把 name + description 注入系统提示词（几十个技能也只占几百 token）
 *   2. 模型判断需要某个技能时，调用 use_skill(id) 取回完整正文
 *   3. 技能正文里的脚本放在技能目录下，模型可以用 run_command 执行
 *
 * 查找顺序（同名后者覆盖前者）：
 *   - 应用数据目录 skills/*.json（旧格式，systemPrompt 作为正文）
 *   - 应用数据目录 skills/<id>/SKILL.md
 *   - <workspace>/.xxy/skills/<id>/SKILL.md
 *   - <workspace>/.claude/skills/<id>/SKILL.md
 */
import * as fs from 'fs';
import * as path from 'path';

/** 技能目录里的可执行脚本 */
export interface SkillScript {
  /** 文件名，便于模型引用 */
  name: string;
  /** 绝对路径 */
  absPath: string;
  /** 扩展名（小写，含点） */
  ext: string;
}

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  /** 触发条件，来自 frontmatter 的 when_to_use / description */
  whenToUse?: string;
  body: string;
  filePath: string;
  /** 技能所在目录（绝对路径），脚本的相对路径都基于它 */
  dir: string;
  source: 'builtin-json' | 'user' | 'workspace';
  /** 技能声明可免确认使用的工具（已归一化为本应用的内部工具名） */
  allowedTools: string[];
  /** 技能声明可免确认执行的命令（来自 Bash(...) 或 allowed-commands） */
  allowedCommands: string[];
  /** frontmatter 的 entry：技能的主入口脚本（相对技能目录） */
  entry?: string;
  /** 扫描到的脚本（scripts/ 子目录 + 根目录下的脚本文件） */
  scripts: SkillScript[];
}

const MAX_BODY_CHARS = 24_000;
const CACHE_TTL_MS = 5_000;

/** 技能目录里视为「可执行脚本」的扩展名 */
const SCRIPT_EXTS = new Set([
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.py', '.js', '.cjs', '.mjs', '.ts', '.rb', '.pl',
]);

/**
 * 扫描技能目录里的脚本。
 *
 * 之前模型只能靠猜：技能正文说「运行 scripts/build.sh」，
 * 但没说清相对谁、用什么解释器，于是经常 `node scripts/build.sh` 之类地瞎试。
 * 这里把真实存在的脚本列出来，并给出可直接执行的命令。
 */
function collectScripts(dir: string, maxFiles = 24): SkillScript[] {
  const out: SkillScript[] = [];
  const pushFile = (file: string) => {
    const ext = path.extname(file).toLowerCase();
    if (!SCRIPT_EXTS.has(ext)) return;
    if (out.length >= maxFiles) return;
    out.push({ name: path.basename(file), absPath: file, ext });
  };

  const walk = (base: string, depth: number) => {
    if (depth > 2 || out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(base, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else pushFile(full);
    }
  };

  // 根目录只看第一层，scripts/ 下再看两层
  let rootEntries: fs.Dirent[] = [];
  try { rootEntries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* 忽略 */ }
  for (const entry of rootEntries) {
    if (entry.isFile()) pushFile(path.join(dir, entry.name));
  }
  walk(path.join(dir, 'scripts'), 0);
  if (out.length < maxFiles) walk(path.join(dir, 'bin'), 0);

  return out;
}

/** 按扩展名给出可直接粘贴执行的命令（路径用正斜杠，Windows cmd 也认） */
export function scriptCommand(relPath: string, ext: string): string {
  const p = `"${relPath.replace(/\\/g, '/')}"`;
  switch (ext) {
    case '.ps1': return `powershell -NoProfile -ExecutionPolicy Bypass -File ${p}`;
    case '.bat':
    case '.cmd': return p;
    case '.py': return `python ${p}`;
    case '.js':
    case '.cjs':
    case '.mjs': return `node ${p}`;
    case '.ts': return `npx tsx ${p}`;
    case '.rb': return `ruby ${p}`;
    case '.pl': return `perl ${p}`;
    default: return `bash ${p}`;
  }
}

/** 技能脚本清单：给 use_skill 的输出用，路径相对工作区（run_command 的 cwd 也是相对工作区） */
export function describeSkillScripts(skill: SkillEntry, workspace: string): string {
  const root = path.resolve(workspace);
  const relDir = path.relative(root, skill.dir).split(path.sep).join('/') || '.';
  // 应用级技能装在 userData 下，不在工作区里：cwd 进不去，只能用绝对路径执行
  const inside = relDir !== '..' && !relDir.startsWith('../');

  if (skill.scripts.length === 0) {
    return [
      '## 脚本',
      `该技能没有附带脚本。技能目录：${inside ? relDir : skill.dir}`,
      inside
        ? '需要执行命令时，把 cwd 设为该目录（相对工作区），不要自己拼绝对路径。'
        : '该技能目录在工作区之外，执行时命令里请用绝对路径（cwd 仍保持在）工作区根目录。',
    ].join('\n');
  }

  const lines = skill.scripts.slice(0, 16).map((s) => {
    const rel = inside
      ? path.relative(root, s.absPath).split(path.sep).join('/')
      : s.absPath.split(path.sep).join('/');
    const isEntry = skill.entry && path.basename(skill.entry) === s.name;
    return `- ${isEntry ? '★ ' : ''}${rel}  →  ${scriptCommand(rel, s.ext)}`;
  });
  if (skill.scripts.length > 16) lines.push(`- …（还有 ${skill.scripts.length - 16} 个脚本）`);

  const head = [
    '## 脚本（已扫描到真实文件，直接用下面的命令，不要猜路径）',
    inside
      ? `技能目录：${relDir}（run_command 可用 cwd："${relDir}"）`
      : `技能目录：${skill.dir}（在工作区之外，不能用 cwd 进入，请用绝对路径执行）`,
    '★ 表示 frontmatter 里声明的 entry（主入口）。',
  ];
  if (skill.entry) {
    const entryAbs = path.join(skill.dir, skill.entry);
    const entryPath = inside
      ? path.relative(root, entryAbs).split(path.sep).join('/')
      : entryAbs.split(path.sep).join('/');
    head.push(`推荐入口：run_command { command: ${JSON.stringify(scriptCommand(entryPath, path.extname(skill.entry).toLowerCase()))}${inside ? `, cwd: "${relDir}"` : ''} }`);
  }
  return [...head, ...lines].join('\n');
}

let cache: { key: string; at: number; skills: SkillEntry[] } | null = null;

function appSkillsDir(): string | null {
  try {
    // 延迟 require：测试环境可能没有 electron
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'skills');
  } catch {
    return null;
  }
}

interface FrontMatter {
  name?: string;
  description?: string;
  whenToUse?: string;
  allowedTools?: string[];
  allowedCommands?: string[];
  /** 主入口脚本，相对技能目录 */
  entry?: string;
}

/** Claude Code 的工具名 → 本应用的工具名 */
const CLAUDE_TOOL_ALIASES: Record<string, string> = {
  bash: 'run_command',
  read: 'read_file',
  write: 'write_file',
  edit: 'edit_file',
  multiedit: 'apply_patch',
  glob: 'search_files',
  grep: 'search_files',
  ls: 'list_dir',
  webfetch: 'web_fetch',
  websearch: 'web_search',
  task: 'task',
  todowrite: 'todo_write',
};

/**
 * 解析 allowed-tools。同时兼容两种写法：
 *   - 本应用工具名：`read_file, edit_file`
 *   - Claude Code 写法：`Read, Edit, Bash(npm test:*)`
 * Bash(...) 里的命令会转成 allowed-commands（`npm test:*` → 前缀匹配 `npm test`）。
 */
export function normalizeAllowedTools(raw: string[]): { tools: string[]; commands: string[] } {
  const tools = new Set<string>();
  const commands: string[] = [];

  for (const entry of raw) {
    const item = String(entry || '').trim();
    if (!item) continue;

    // Bash(cmd) / Bash(cmd:*)
    const call = /^([A-Za-z_][\w-]*)\s*\(([\s\S]*)\)$/.exec(item);
    if (call) {
      const base = call[1].toLowerCase();
      const arg = call[2].trim();
      if (base === 'bash' || base === 'shell') {
        tools.add('run_command');
        if (arg) {
          commands.push(arg.endsWith(':*') ? `${arg.slice(0, -2).trim()}*` : arg);
        }
      } else {
        tools.add(CLAUDE_TOOL_ALIASES[base] || item);
      }
      continue;
    }

    const key = item.toLowerCase();
    if (key === '*' || key === 'all') { tools.add('*'); continue; }
    tools.add(CLAUDE_TOOL_ALIASES[key] || item);
  }

  return { tools: [...tools], commands };
}

function splitListValue(value: string): string[] {
  let text = String(value || '').trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  // 只按逗号拆：命令里可能含空格（`npm run build`），按空白拆会把命令拆坏
  return text
    .split(/[,，]/)
    .map((s) => s.trim().replace(/\s+/g, ' ').replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

/**
 * 极简 YAML frontmatter 解析。
 * 支持标量、内联数组 `[a, b]`、逗号分隔，以及块状列表：
 *   allowed-tools:
 *     - read_file
 *     - edit_file
 */
export function parseFrontMatter(raw: string): { meta: FrontMatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) return { meta: {}, body: raw };

  const meta: FrontMatter = {};
  const lists = new Map<string, string[]>();
  let pendingKey: string | null = null;

  const setScalar = (key: string, value: string) => {
    const clean = value.trim().replace(/^["']|["']$/g, '');
    if (key === 'name') meta.name = clean;
    else if (key === 'description') meta.description = clean;
    else if (key === 'when-to-use' || key === 'whentouse') meta.whenToUse = clean;
    else if (key === 'entry') meta.entry = clean;
    else if (key === 'allowed-tools') lists.set('tools', splitListValue(clean));
    else if (key === 'allowed-commands') lists.set('commands', splitListValue(clean));
  };

  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && pendingKey) {
      const bucket = lists.get(pendingKey) || [];
      bucket.push(listItem[1].trim().replace(/^["']|["']$/g, ''));
      lists.set(pendingKey, bucket);
      continue;
    }

    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;

    const key = m[1].toLowerCase().replace(/_/g, '-');
    pendingKey = null;
    if (!m[2].trim()) {
      // 值在下面的块状列表里
      if (key === 'allowed-tools') pendingKey = 'tools';
      else if (key === 'allowed-commands') pendingKey = 'commands';
      continue;
    }
    setScalar(key, m[2]);
  }

  const allowed = normalizeAllowedTools([
    ...(lists.get('tools') || []),
  ]);

  meta.allowedTools = allowed.tools;
  meta.allowedCommands = [
    ...allowed.commands,
    ...(lists.get('commands') || []),
  ];

  return { meta, body: raw.slice(match[0].length) };
}

function readSkillFile(filePath: string, source: SkillEntry['source']): SkillEntry | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { meta, body } = parseFrontMatter(raw);
    const dir = path.dirname(filePath);
    const id = meta.name || path.basename(dir);
    if (!id) return null;
    const description = meta.description || body.split(/\r?\n/).find((l) => l.trim())?.slice(0, 160) || '';
    return {
      id: id.toLowerCase().replace(/[^\w-]+/g, '-'),
      name: meta.name || id,
      description,
      whenToUse: meta.whenToUse,
      body: body.trim(),
      filePath,
      dir,
      source,
      allowedTools: meta.allowedTools || [],
      allowedCommands: meta.allowedCommands || [],
      entry: meta.entry,
      scripts: collectScripts(dir),
    };
  } catch {
    return null;
  }
}

function scanSkillDir(baseDir: string, source: SkillEntry['source'], out: Map<string, SkillEntry>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(baseDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const skill = readSkillFile(file, source);
    if (skill) out.set(skill.id, skill);
  }
}

function scanLegacyJson(baseDir: string, out: Map<string, SkillEntry>): void {
  let files: string[];
  try {
    files = fs.readdirSync(baseDir).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(baseDir, file), 'utf8'));
      if (!data?.id || !data?.name) continue;
      const id = String(data.id).toLowerCase().replace(/[^\w-]+/g, '-');
      const granted = normalizeAllowedTools(
        Array.isArray(data.allowedTools) ? data.allowedTools.map(String) : [],
      );
      out.set(id, {
        id,
        name: String(data.name),
        description: String(data.description || ''),
        whenToUse: data.whenToUse,
        body: String(data.systemPrompt || data.body || data.description || ''),
        filePath: path.join(baseDir, file),
        dir: baseDir,
        source: 'builtin-json',
        allowedTools: granted.tools,
        allowedCommands: [
          ...granted.commands,
          ...(Array.isArray(data.allowedCommands) ? data.allowedCommands.map(String) : []),
        ],
        entry: data.entry ? String(data.entry) : undefined,
        scripts: [],
      });
    } catch { /* 单个损坏不影响其他 */ }
  }
}

export function loadSkills(workspace?: string): SkillEntry[] {
  const key = workspace ? path.resolve(workspace) : '';
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.skills;
  }

  const found = new Map<string, SkillEntry>();

  const appDir = appSkillsDir();
  if (appDir) {
    scanLegacyJson(appDir, found);
    scanSkillDir(appDir, 'user', found);
  }
  if (workspace) {
    scanSkillDir(path.join(workspace, '.xxy', 'skills'), 'workspace', found);
    scanSkillDir(path.join(workspace, '.claude', 'skills'), 'workspace', found);
  }

  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  cache = { key, at: Date.now(), skills };
  return skills;
}

export function findSkill(id: string, workspace?: string): SkillEntry | null {
  const normalized = String(id || '').trim().toLowerCase();
  if (!normalized) return null;
  const skills = loadSkills(workspace);
  return skills.find((s) => s.id === normalized)
    || skills.find((s) => s.name.toLowerCase() === normalized)
    || null;
}

/** 技能声明的授权：命中后这些工具/命令不再逐次弹窗 */
export interface SkillGrant {
  skillId: string;
  skillName: string;
  /** 允许免确认的工具名，支持 `*` 与 `prefix*` */
  tools: string[];
  /** 允许免确认的命令，支持精确匹配与 `prefix*` */
  commands: string[];
}

export function buildSkillGrant(skill: SkillEntry): SkillGrant | null {
  if (skill.allowedTools.length === 0 && skill.allowedCommands.length === 0) return null;
  return {
    skillId: skill.id,
    skillName: skill.name,
    tools: skill.allowedTools,
    commands: skill.allowedCommands,
  };
}

function matchPattern(pattern: string, value: string, ignoreCase = false): boolean {
  const p = String(pattern || '').trim();
  const v = String(value || '').trim();
  if (!p || !v) return false;
  if (p === '*') return true;
  const cmp = ignoreCase ? v.toLowerCase() : v;
  const pat = ignoreCase ? p.toLowerCase() : p;
  if (pat.endsWith('*')) return cmp.startsWith(pat.slice(0, -1).trim());
  return cmp === pat;
}

/** 空白归一，避免 `npm   test` 和 `npm test` 被当成两条命令 */
function normalizeCommand(command: string): string {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

export function skillAllowsTool(grant: SkillGrant | null, tool: string): boolean {
  if (!grant) return false;
  return grant.tools.some((pattern) => matchPattern(pattern, tool, true));
}

/**
 * MCP 工具的授权判定。
 *
 * 严格白名单下，MCP 工具名（如 `github_create_issue`）必须逐个列在 allowed-tools 里，
 * 否则技能一接 MCP 就全废。但也不能因此放开——MCP 工具能改外部系统。
 *
 * 支持四种写法（都不写就得逐个列名）：
 *   mcp:*                     所有 MCP 工具（明确表示「信任已连接的服务器」）
 *   mcp:<server>:*            某个服务器的全部工具
 *   mcp:<server>:<tool>       精确到工具
 *   mcp_call_tool             走懒加载入口时的通用放行（细粒度仍需上面的写法才会通过）
 * 同时兼容早先的裸工具名写法（`github_create_issue`）。
 */
export function skillAllowsMcpTool(
  grant: SkillGrant | null,
  serverName: string,
  toolName: string,
): boolean {
  if (!grant) return false;
  if (grant.tools.includes('*') || grant.tools.includes('mcp:*')) return true;

  const server = String(serverName || '').trim().toLowerCase();
  const tool = String(toolName || '').trim().toLowerCase();

  for (const raw of grant.tools) {
    const pattern = String(raw || '').trim();
    if (!pattern) continue;
    const lower = pattern.toLowerCase();

    // mcp:<server>:<tool> / mcp:<server>:*
    if (lower.startsWith('mcp:')) {
      const rest = lower.slice(4);
      // mcp_call_tool 这种内部工具名不要被当成 server:tool 解析
      if (!rest.includes(':')) continue;
      const sep = rest.indexOf(':');
      const patServer = rest.slice(0, sep);
      const patTool = rest.slice(sep + 1);
      if (patServer !== '*' && patServer !== server) continue;
      if (patTool === '*' || patTool === tool) return true;
      if (patTool.endsWith('*') && tool.startsWith(patTool.slice(0, -1))) return true;
      continue;
    }

    // 裸工具名（历史写法）
    if (lower === tool) return true;
    if (lower.endsWith('*') && tool.startsWith(lower.slice(0, -1))) return true;
  }
  return false;
}

/** grant 里是否声明了任意 MCP 相关授权（决定 mcp_call_tool 入口能否放行） */
export function skillHasMcpGrant(grant: SkillGrant | null): boolean {
  if (!grant) return false;
  return grant.tools.some((t) => {
    const v = String(t || '').trim().toLowerCase();
    return v === '*' || v === 'mcp:*' || v.startsWith('mcp:') || v === 'mcp_call_tool';
  });
}

export function skillAllowsCommand(grant: SkillGrant | null, command: string): boolean {
  if (!grant) return false;
  const target = normalizeCommand(command);
  return grant.commands.some((pattern) => {
    if (pattern === '*') return true;
    const prefix = pattern.endsWith('*');
    const base = normalizeCommand(prefix ? pattern.slice(0, -1) : pattern);
    if (!base) return false;
    return prefix ? target.startsWith(base) : target === base;
  });
}

/** 给模型看的授权摘要 */
export function describeSkillGrant(grant: SkillGrant | null): string {
  if (!grant) {
    return '该技能没有声明 allowed-tools，不限制工具范围；写操作和命令仍按全局权限逐次确认。';
  }
  const parts: string[] = [];
  if (grant.tools.length > 0) parts.push(`免确认工具：${grant.tools.join(', ')}`);
  if (grant.commands.length > 0) parts.push(`免确认命令：${grant.commands.join(' | ')}`);
  return `${parts.join('；')}。范围之外的副作用工具在「严格」模式下会被直接拒绝（可在设置里改为「仅免确认」）。`;
}

export function getSkillBody(id: string, workspace?: string): { ok: boolean; skill?: SkillEntry; body?: string; error?: string } {
  const skill = findSkill(id, workspace);
  if (!skill) {
    const available = loadSkills(workspace).map((s) => s.id).slice(0, 20).join(', ');
    return { ok: false, error: `找不到技能 "${id}"。可用技能：${available || '(无)'}` };
  }
  const body = skill.body.length > MAX_BODY_CHARS
    ? `${skill.body.slice(0, MAX_BODY_CHARS)}\n…(技能正文已截断，原文 ${skill.body.length} 字符；完整内容在 ${skill.filePath})`
    : skill.body;
  return { ok: true, skill, body };
}

/** 给系统提示词用的技能目录（只有 name + description，很省 token） */
export function formatSkillCatalog(workspace?: string, limit = 40): string {
  const skills = loadSkills(workspace);
  if (skills.length === 0) return '';
  const lines = skills.slice(0, limit).map((s) => {
    const trigger = s.whenToUse ? `；适用：${s.whenToUse}` : '';
    return `- ${s.id}: ${s.description}${trigger}`;
  });
  if (skills.length > limit) lines.push(`- …（还有 ${skills.length - limit} 个，用 list_skills 查看）`);
  return [
    '# 可用技能',
    '下面是本机/本项目注册的技能。当任务与某个技能的描述匹配时，先调用 use_skill(id) 取回它的完整说明，再按说明执行；不要凭印象假装用过。',
    ...lines,
  ].join('\n');
}

export function invalidateSkillCache(): void {
  cache = null;
}
