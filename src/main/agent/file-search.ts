/**
 * 工作区文件搜索 — 替换原来「逐文件 readFile + toLowerCase().includes」的实现。
 *
 * 关键改进：
 *   1. 遵守 .gitignore（原来只靠硬编码 IGNORED_DIRS，data/logs/datasets 这类会被扫穿）
 *   2. 并发遍历（默认 24 路），大仓库不再线性排队
 *   3. 支持 glob（**\/*.ts）与文件名子串匹配
 *   4. 二进制嗅探用前 8KB 的 NUL 字节，不再靠扩展名白名单漏掉 .env / Dockerfile
 *
 * 不引入 ripgrep 依赖：Electron 主进程必须纯 CJS，且 package.json 不由本模块维护。
 */
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';

const CONCURRENCY = 24;
const DEFAULT_MAX_HITS = 80;
const MAX_FILES = 40_000;
const BINARY_SNIFF_BYTES = 8192;
const MAX_FILE_BYTES = 1024 * 1024;

const ALWAYS_IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'release', 'coverage',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.idea',
  '.vscode-test', 'target', 'vendor', '.gradle', '.turbo',
]);

export interface SearchRequest {
  root: string;
  /** 内容关键字（大小写不敏感，除非 caseSensitive） */
  content?: string;
  /** 文件名/相对路径子串 */
  name?: string;
  /** glob，例如 **\/*.ts */
  glob?: string;
  caseSensitive?: boolean;
  maxHits?: number;
  maxFileBytes?: number;
}

export interface SearchHit {
  file: string;
  line?: number;
  text?: string;
}

export interface SearchResult {
  hits: SearchHit[];
  scannedFiles: number;
  truncated: boolean;
  reason?: string;
}

function globToRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') i++;
        out += '(?:.*/)?';
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$+.|()[]{}'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp('^' + out + '$', 'i');
}

interface IgnoreRule {
  dirOnly: boolean;
  anchored: boolean;
  hasSlash: boolean;
  regex: RegExp;
}

/**
 * 解析 .gitignore。只处理最常见的正规则（目录、通配、锚定），
 * 否定规则 `!xxx` 会被跳过——宁可少忽略，不可误忽略用户要搜的文件。
 */
export function loadIgnoreRules(root: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  const files = ['.gitignore', '.ignore'];
  for (const name of files) {
    const file = path.join(root, name);
    let raw = '';
    try { raw = fsSync.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      let pattern = trimmed;
      const dirOnly = pattern.endsWith('/');
      if (dirOnly) pattern = pattern.slice(0, -1);
      const anchored = pattern.startsWith('/');
      if (anchored) pattern = pattern.slice(1);
      if (!pattern) continue;
      const hasSlash = pattern.includes('/');
      const body = globToRegex(pattern).source
        .replace(/^\^/, '')
        .replace(/\$$/, '');
      // 无斜杠的模式匹配任意层级，有斜杠的才锚定到根
      const source = hasSlash && anchored
        ? `^${body}$`
        : hasSlash
          ? `(?:^|/)${body}$`
          : `(?:^|/)${body}(?:/|$)`;
      rules.push({ dirOnly, anchored, hasSlash, regex: new RegExp(source, 'i') });
    }
  }
  return rules;
}

function isIgnored(relPath: string, name: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  const normalized = relPath.split(path.sep).join('/');
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(normalized) || (!rule.hasSlash && rule.regex.test(name))) return true;
  }
  return false;
}

function looksBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function searchWorkspace(request: SearchRequest): Promise<SearchResult> {
  const root = path.resolve(request.root);
  const maxHits = request.maxHits && request.maxHits > 0 ? request.maxHits : DEFAULT_MAX_HITS;
  const maxFileBytes = request.maxFileBytes || MAX_FILE_BYTES;
  const needle = request.content || '';
  const contentMode = needle.length > 0;
  const compareNeedle = request.caseSensitive ? needle : needle.toLowerCase();
  const nameNeedle = (request.name || '').toLowerCase();
  const globRegex = request.glob ? globToRegex(request.glob) : null;

  const rules = loadIgnoreRules(root);
  const hits: SearchHit[] = [];
  let scannedFiles = 0;
  let truncated = false;
  let stop = false;

  const queue: string[] = [root];
  let active = 0;

  const shouldStop = () => stop || hits.length >= maxHits || scannedFiles >= MAX_FILES;

  await new Promise<void>((resolve) => {
    const finish = () => {
      if ((queue.length === 0 && active === 0) || shouldStop()) resolve();
    };

    const pump = () => {
      if (shouldStop()) { finish(); return; }
      while (active < CONCURRENCY && queue.length > 0) {
        const dir = queue.shift()!;
        active++;
        fs.readdir(dir, { withFileTypes: true })
          .then(async (entries) => {
            for (const entry of entries) {
              if (shouldStop()) break;
              const full = path.join(dir, entry.name);
              const rel = path.relative(root, full);
              const relPosix = rel.split(path.sep).join('/');

              if (entry.isDirectory()) {
                if (ALWAYS_IGNORE_DIRS.has(entry.name)) continue;
                if (isIgnored(relPosix, entry.name, true, rules)) continue;
                queue.push(full);
                continue;
              }
              if (!entry.isFile()) continue;

              scannedFiles++;

              // 文件名 / glob 过滤
              if (!contentMode) {
                const matched = (nameNeedle
                  ? relPosix.toLowerCase().includes(nameNeedle) || entry.name.toLowerCase().includes(nameNeedle)
                  : true) && (globRegex ? globRegex.test(relPosix) || globRegex.test(entry.name) : true);
                if (matched) hits.push({ file: relPosix });
                continue;
              }

              if (globRegex && !globRegex.test(relPosix) && !globRegex.test(entry.name)) continue;
              if (nameNeedle && !relPosix.toLowerCase().includes(nameNeedle)) continue;
              if (isIgnored(relPosix, entry.name, false, rules)) continue;

              try {
                const stat = await fs.stat(full);
                if (stat.size > maxFileBytes) continue;
                const buf = await fs.readFile(full);
                if (looksBinary(buf)) continue;
                let text = buf.toString('utf8');
                if (!request.caseSensitive) text = text.toLowerCase();
                if (!text.includes(compareNeedle)) continue;

                const lines = buf.toString('utf8').split('\n');
                for (let i = 0; i < lines.length; i++) {
                  const line = request.caseSensitive ? lines[i] : lines[i].toLowerCase();
                  if (!line.includes(compareNeedle)) continue;
                  hits.push({
                    file: relPosix,
                    line: i + 1,
                    text: lines[i].trim().slice(0, 200),
                  });
                  if (hits.length >= maxHits) { truncated = true; break; }
                }
              } catch { /* 单个文件失败不影响整体 */ }
            }
          })
          .catch(() => { /* 无权限目录跳过 */ })
          .finally(() => {
            active--;
            pump();
            finish();
          });
      }
      finish();
    };
    pump();
  });

  if (hits.length >= maxHits) truncated = true;
  if (scannedFiles >= MAX_FILES) { truncated = true; stop = true; }

  return {
    hits,
    scannedFiles,
    truncated,
    reason: truncated ? `结果已截断（扫描 ${scannedFiles} 个文件，命中上限 ${maxHits}）` : undefined,
  };
}
