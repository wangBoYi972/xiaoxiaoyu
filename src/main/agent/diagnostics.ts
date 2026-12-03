/**
 * 项目诊断：让 Agent 改完代码后能自己发现「改坏了」。
 *
 * 现状是 Agent 写完就算完，类型错误要等用户肉眼发现——这是产出质量的最大漏点。
 * 这里复用项目已有的 tsconfig / lint 脚本，不引入新依赖，也不改用户配置。
 */
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const TIMEOUT_MS = 180_000;
const MAX_ERRORS = 40;
const CACHE_TTL_MS = 45_000;

export interface DiagnosticError {
  file: string;
  line?: number;
  column?: number;
  message: string;
}

export interface DiagnosticReport {
  ok: boolean;
  /** 实际执行的命令，便于用户核对 */
  command: string;
  total: number;
  errors: DiagnosticError[];
  truncated: boolean;
  note?: string;
}

interface Command {
  command: string;
  label: string;
}

const cache = new Map<string, { at: number; report: DiagnosticReport }>();

function localBin(cwd: string, name: string): string | null {
  const bin = path.join(cwd, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
  return fs.existsSync(bin) ? bin : null;
}

function readJson(file: string): any | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 选出本项目最该跑的诊断命令。
 * 优先级：package.json 的 typecheck/lint 脚本 → 本地 tsc + tsconfig → 无
 */
function detectCommands(cwd: string): Command[] {
  const commands: Command[] = [];
  const pkg = readJson(path.join(cwd, 'package.json'));
  const scripts = pkg?.scripts || {};

  // 项目自己声明的检查脚本优先——作者知道什么才算「通过」
  for (const name of ['typecheck', 'type-check', 'check-types', 'tsc']) {
    if (typeof scripts[name] === 'string') {
      commands.push({ command: `npm run ${name} --silent`, label: name });
      break;
    }
  }
  for (const name of ['lint', 'eslint']) {
    if (typeof scripts[name] === 'string') {
      commands.push({ command: `npm run ${name} --silent`, label: name });
      break;
    }
  }
  if (commands.length > 0) return commands;

  // 没有脚本时退回本地 tsc（只有装了 TypeScript 才可用）
  const hasTsconfig = fs.existsSync(path.join(cwd, 'tsconfig.json'));
  const tsc = localBin(cwd, 'tsc');
  if (hasTsconfig && tsc) {
    commands.push({ command: `"${tsc}" --noEmit --pretty false`, label: 'tsc' });
  }
  return commands;
}

function runOnce(command: string, cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    exec(command, {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    }, (error: any, stdout, stderr) => {
      resolve({
        code: error?.code ?? 0,
        output: `${stdout || ''}${stderr || ''}`,
      });
    });
  });
}

/** TS: path(line,col): error TS1234: msg    ESLint compact: path:line:col  error  msg  rule */
function parseErrors(output: string): DiagnosticError[] {
  const results: DiagnosticError[] = [];
  const seen = new Set<string>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let m = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/.exec(line);
    if (m) {
      const key = `${m[1]}:${m[2]}:${m[5]}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ file: m[1], line: Number(m[2]), column: Number(m[3]), message: `${m[4]} ${m[5]}` });
      }
      continue;
    }

    m = /^(.+?):(\d+):(\d+)\s+(error|warning)\s+(.+)$/.exec(line);
    if (m && !/^\s*at\s/.test(line)) {
      const key = `${m[1]}:${m[2]}:${m[5]}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ file: m[1], line: Number(m[2]), column: Number(m[3]), message: m[5] });
      }
      continue;
    }

    m = /^(?:.*?[/\\])?([^/\\\s]+\.\w+):\s*error\s+(.+)$/.exec(line);
    if (m) {
      const key = `${m[1]}:${m[2]}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ file: m[1], message: m[2] });
      }
    }
  }
  return results;
}

export async function runDiagnostics(cwd: string, options: { file?: string } = {}): Promise<DiagnosticReport> {
  const commands = detectCommands(cwd);
  if (commands.length === 0) {
    return {
      ok: false,
      command: '',
      total: 0,
      errors: [],
      truncated: false,
      note: '项目里没有 typecheck/lint 脚本，也没找到本地 tsc。可手动用 run_command 跑项目自带的检查。',
    };
  }

  const allErrors: DiagnosticError[] = [];
  const executed: string[] = [];
  let truncated = false;

  for (const cmd of commands) {
    const cacheKey = `${path.resolve(cwd)}::${cmd.command}`;
    const hit = cache.get(cacheKey);
    let errors: DiagnosticError[];

    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      errors = hit.report.errors;
    } else {
      const { code, output } = await runOnce(cmd.command, cwd);
      errors = parseErrors(output);
      // 命令非零退出但解析不出错误行（可能是配置问题），把原始输出尾部带上
      if (code !== 0 && errors.length === 0) {
        const tail = output.trim().split(/\r?\n/).slice(-6).join('\n');
        errors = [{ file: '(未知)', message: tail || `命令退出码 ${code}` }];
      }
      cache.set(cacheKey, {
        at: Date.now(),
        report: { ok: code === 0, command: cmd.command, total: errors.length, errors, truncated: false },
      });
    }

    executed.push(`${cmd.label}(${errors.length})`);
    allErrors.push(...errors);
  }

  let filtered = allErrors;
  if (options.file) {
    const needle = options.file.split(path.sep).join('/').toLowerCase();
    const basename = path.basename(needle);
    filtered = allErrors.filter((e) => {
      const f = e.file.split(path.sep).join('/').toLowerCase();
      return f.includes(needle) || f.endsWith(basename);
    });
  }

  if (filtered.length > MAX_ERRORS) {
    filtered = filtered.slice(0, MAX_ERRORS);
    truncated = true;
  }

  return {
    ok: filtered.length === 0,
    command: executed.join(' + '),
    total: filtered.length,
    errors: filtered,
    truncated,
    note: options.file && allErrors.length > 0 && filtered.length === 0
      ? `指定文件没有错误（项目其他文件共 ${allErrors.length} 个问题）`
      : undefined,
  };
}

/** 供工具输出使用的紧凑文本 */
export function formatDiagnostics(report: DiagnosticReport): string {
  if (report.note && report.errors.length === 0) return report.note;
  if (report.errors.length === 0) return `诊断通过（${report.command || '无检查命令'}）`;
  const lines = report.errors.map((e) => {
    const loc = e.line ? `${e.file}:${e.line}${e.column ? `:${e.column}` : ''}` : e.file;
    return `  ${loc}  ${e.message}`;
  });
  return [
    `发现 ${report.total} 个问题（${report.command}）：`,
    ...lines,
    report.truncated ? '  …(已截断，仅显示前 40 条)' : '',
  ].filter(Boolean).join('\n');
}
