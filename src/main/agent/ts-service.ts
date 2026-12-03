/**
 * TypeScript Language Service —— 单文件毫秒级诊断。
 *
 * 原来只有「跑一遍 tsc」这一条路：本仓库 2225 个文件要 5 秒多，
 * 改一行等 5 秒，实际体验就是没有诊断。
 *
 * Language Service 创建 Program 后只增量重算受影响文件，单文件诊断通常在几十毫秒。
 * 优先用**工作区自己的** typescript（版本与项目一致），找不到再退回应用自带的；
 * 都没有就返回 available:false，由调用方回落到 tsc 命令行。
 */
import * as fs from 'fs';
import * as path from 'path';

interface TsModule {
  [key: string]: any;
}

interface WorkspaceService {
  ts: TsModule;
  service: any;
  options: any;
  fileNames: string[];
  /** 文件 → 内容版本，bump 后 LS 会重新读盘 */
  versions: Map<string, number>;
  /** 反向依赖索引（首次做跨文件检查时构建）：被引用文件 key → 引用它的文件绝对路径 */
  importers?: Map<string, string[]>;
  /** 正向依赖：文件 key → 它引用的文件 key（用于增量更新反向索引） */
  outgoing?: Map<string, string[]>;
  createdAt: number;
}

const services = new Map<string, WorkspaceService>();
const SERVICE_TTL_MS = 90_000;

/**
 * TypeScript 内部统一用正斜杠路径，且 Windows 大小写不敏感。
 * 版本号必须按同样的规则归一化，否则 getScriptVersion 永远拿不到新版本，
 * 语言服务会一直返回缓存的诊断（表现为「改完文件不报错」）。
 */
function pathKey(file: string): string {
  const normalized = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function loadTypeScript(workspace: string): TsModule | null {
  const candidates: string[] = [];
  try {
    candidates.push(require.resolve('typescript', { paths: [workspace] }));
  } catch { /* 工作区没装 */ }
  try {
    candidates.push(require.resolve('typescript'));
  } catch { /* 应用也没打包 */ }

  for (const file of candidates) {
    try {
      return require(file);
    } catch { /* 继续下一个 */ }
  }
  return null;
}

function createService(workspace: string, ts: TsModule): WorkspaceService | null {
  const configPath = ts.findConfigFile(workspace, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) return null;

  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) return null;

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    path.dirname(configPath),
  );
  const options = { ...parsed.options, noEmit: true, skipLibCheck: true };

  const versions = new Map<string, number>();
  const host: any = {
    getScriptFileNames: () => parsed.fileNames,
    getScriptVersion: (file: string) => String(versions.get(pathKey(file)) ?? 0),
    getScriptSnapshot: (file: string) => {
      try {
        const content = fs.readFileSync(file, 'utf8');
        return ts.ScriptSnapshot.fromString(content);
      } catch {
        return undefined;
      }
    },
    getCurrentDirectory: () => workspace,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o: any) => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };

  try {
    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    return {
      ts,
      service,
      options,
      fileNames: parsed.fileNames,
      versions,
      createdAt: Date.now(),
    };
  } catch {
    return null;
  }
}

function getService(workspace: string): WorkspaceService | null {
  const root = path.resolve(workspace);
  const cached = services.get(root);
  if (cached && Date.now() - cached.createdAt < SERVICE_TTL_MS) return cached;
  if (cached) {
    try { cached.service.dispose(); } catch { /* 忽略 */ }
    services.delete(root);
  }

  const ts = loadTypeScript(root);
  if (!ts) return null;
  const created = createService(root, ts);
  if (created) services.set(root, created);
  return created;
}

export interface PreciseDiagnostic {
  file: string;
  line: number;
  column: number;
  code: number;
  message: string;
  /** 跨文件诊断时：与改动文件相距几层（1 = 直接引用方） */
  distance?: number;
}

export interface PreciseResult {
  available: boolean;
  diagnostics: PreciseDiagnostic[];
  durationMs: number;
  reason?: string;
}

/** 判断某个路径是否在本次 Program 内（新文件需要重建） */
function inProgram(state: WorkspaceService, absFile: string): boolean {
  const target = pathKey(absFile);
  return state.fileNames.some((f) => pathKey(f) === target);
}

export function getFileDiagnostics(workspace: string, relFile: string): PreciseResult {
  const started = Date.now();
  const root = path.resolve(workspace);
  const absFile = path.resolve(root, relFile);

  if (!/\.(ts|tsx|js|jsx|mts|cts)$/i.test(absFile)) {
    return { available: false, diagnostics: [], durationMs: 0, reason: '该文件类型不走 TypeScript 诊断' };
  }
  if (!fs.existsSync(absFile)) {
    return { available: false, diagnostics: [], durationMs: 0, reason: `文件不存在：${relFile}` };
  }

  let state = getService(root);
  if (!state) {
    return {
      available: false, diagnostics: [], durationMs: Date.now() - started,
      reason: '工作区没有可用的 typescript（没装或没有 tsconfig.json）',
    };
  }

  // 新建的文件不在初始 Program 里，重建一次
  if (!inProgram(state, absFile)) {
    try { state.service.dispose(); } catch { /* 忽略 */ }
    services.delete(root);
    const rebuilt = (() => {
      const ts = loadTypeScript(root);
      return ts ? createService(root, ts) : null;
    })();
    if (!rebuilt) {
      return { available: false, diagnostics: [], durationMs: Date.now() - started, reason: '重建语言服务失败' };
    }
    services.set(root, rebuilt);
    state = rebuilt;
  }

  state.versions.set(pathKey(absFile), (state.versions.get(pathKey(absFile)) ?? 0) + 1);
  // 内容变了 → 它 import 的东西可能也变了，反向索引要跟着走
  try { refreshImportsOf(state, absFile); } catch { /* 索引更新失败不影响诊断 */ }

  let diagnostics: PreciseDiagnostic[] = [];
  try {
    diagnostics = collectDiagnostics(state, root, absFile);
  } catch (error: any) {
    return {
      available: false, diagnostics: [], durationMs: Date.now() - started,
      reason: `语言服务报错：${error?.message || String(error)}`,
    };
  }

  return { available: true, diagnostics, durationMs: Date.now() - started };
}

/** 取某个文件的语法 + 语义诊断，并把位置换算成行列 */
function collectDiagnostics(state: WorkspaceService, root: string, absFile: string): PreciseDiagnostic[] {
  const ts = state.ts;
  const raw: any[] = [
    ...state.service.getSyntacticDiagnostics(absFile),
    ...state.service.getSemanticDiagnostics(absFile),
  ];

  const program = state.service.getProgram();
  const sourceFor = (file: string) => program?.getSourceFile(file);

  return raw.map((d) => {
    const abs = d.file?.fileName || absFile;
    const sourceFile = sourceFor(abs);
    let line = 1;
    let column = 1;
    if (sourceFile && typeof d.start === 'number') {
      const pos = sourceFile.getLineAndCharacterOfPosition(d.start);
      line = pos.line + 1;
      column = pos.character + 1;
    }
    return {
      file: path.relative(root, abs).split(path.sep).join('/'),
      line,
      column,
      code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  });
}

/**
 * 反向依赖索引：谁 import 了这个文件。
 *
 * 用 ts.preProcessFile 扫已加载的 Program（文本在内存里，不用再读盘），
 * 再用 resolveModuleName 把 `./foo` 解析成真实路径。
 * 首次构建在 2000 文件的仓库上约 0.3~1s，之后全程缓存，只随 Program 重建失效。
 */
function getImporters(state: WorkspaceService): Map<string, string[]> {
  if (state.importers) return state.importers;

  const map = new Map<string, string[]>();
  const forward = new Map<string, string[]>();
  let files: any[] = [];
  try {
    files = state.service.getProgram()?.getSourceFiles() || [];
  } catch {
    files = [];
  }

  for (const sf of files) {
    const fileName: string = sf.fileName;
    if (sf.isDeclarationFile) continue;
    if (!/\.(ts|tsx|js|jsx|mts|cts)$/i.test(fileName)) continue;
    const text: string = typeof sf.text === 'string' ? sf.text : '';
    if (!text || (!text.includes('import') && !text.includes('require'))) continue;

    const deps = collectImports(state, fileName, text);
    if (deps.length === 0) continue;
    forward.set(pathKey(fileName), deps);
    for (const dep of deps) {
      const list = map.get(dep);
      if (list) list.push(fileName);
      else map.set(dep, [fileName]);
    }
  }

  state.importers = map;
  state.outgoing = forward;
  return map;
}

/** 解析单个文件的 import 目标（绝对路径归一化后的 key） */
function collectImports(state: WorkspaceService, fileName: string, text: string): string[] {
  const ts = state.ts;
  if (!text || (!text.includes('import') && !text.includes('require'))) return [];

  let info: any;
  try {
    info = ts.preProcessFile(text, true, true);
  } catch {
    return [];
  }
  const deps = new Set<string>();
  const specs: string[] = [
    ...(info.importedFiles || []).map((f: any) => f.fileName),
    ...(info.referredFiles || []).map((f: any) => f.fileName),
  ];
  for (const spec of specs) {
    if (!spec) continue;
    try {
      const resolved = ts.resolveModuleName(spec, fileName, state.options, ts.sys);
      const target = resolved?.resolvedModule?.resolvedFileName;
      if (target) deps.add(pathKey(target));
    } catch { /* 解析不了就跳过，不影响其他依赖 */ }
  }
  return [...deps];
}

/**
 * 单个文件的 import 变了（Agent 刚加了 import），反向索引必须跟着更新。
 * 不更新的话，「改了 A 的签名、B 新加了调用」这种改动查不到 B。
 * 只重扫一个文件，代价约 1ms，比重建整张索引（约 0.5s）划算得多。
 */
function refreshImportsOf(state: WorkspaceService, absFile: string): void {
  if (!state.importers || !state.outgoing) return;
  const fileKey = pathKey(absFile);
  const sourceFile = state.service.getProgram()?.getSourceFile(absFile);
  const text = typeof sourceFile?.text === 'string' ? sourceFile.text : '';

  // 先摘掉旧边
  for (const dep of state.outgoing.get(fileKey) || []) {
    const list = state.importers.get(dep);
    if (!list) continue;
    const idx = list.findIndex((f) => pathKey(f) === fileKey);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) state.importers.delete(dep);
  }

  const deps = collectImports(state, absFile, text);
  if (deps.length === 0) {
    state.outgoing.delete(fileKey);
    return;
  }
  state.outgoing.set(fileKey, deps);
  for (const dep of deps) {
    const list = state.importers.get(dep);
    if (list) {
      if (!list.some((f) => pathKey(f) === fileKey)) list.push(absFile);
    } else {
      state.importers.set(dep, [absFile]);
    }
  }
}

export interface AffectedResult {
  available: boolean;
  /** 实际检查的受影响文件（相对路径） */
  checkedFiles: string[];
  /** 因预算没检查的受影响文件数 */
  skipped: number;
  diagnostics: PreciseDiagnostic[];
  durationMs: number;
  /** 直接引用方（distance=1）的错误数 */
  nearCount: number;
  /** 间接引用方（distance≥2）的错误数——最可能是无关的存量错误 */
  farCount: number;
  reason?: string;
}

/**
 * 跨文件诊断：改了 A 的签名，B 里还在用旧签名 —— 这类错误不在 A 里，单文件诊断永远看不到。
 *
 * 做法：沿反向依赖做 BFS 找引用者，默认 2 层（a → b → c）。
 * 只看 1 层会把「b 把 a 的值传给了 c」这种链式改动漏掉；层数再多收益递减、噪音上升。
 * 用「文件数上限 + 时间预算」双重约束，避免一个大仓库改一个公共工具函数就卡 10 秒。
 * BFS 保证近层优先，预算耗尽时被跳过的总是最外层。
 *
 * 关于层数：3 层以上在 2000 文件级仓库里基本只是把远处的存量错误捞回来，
 * 既慢又误导（模型会去修跟自己改动无关的文件）。所以上限锁在 3，默认 2。
 */
export function getAffectedDiagnostics(
  workspace: string,
  relFile: string,
  opts: { maxFiles?: number; depth?: number; budgetMs?: number } = {},
): AffectedResult {
  const started = Date.now();
  const root = path.resolve(workspace);
  const absFile = path.resolve(root, relFile);
  const maxFiles = Math.max(1, Math.min(40, opts.maxFiles ?? 10));
  const depth = Math.max(1, Math.min(3, opts.depth ?? 2));
  const budgetMs = Math.max(100, opts.budgetMs ?? 2_000);

  const state = getService(root);
  if (!state) {
    return {
      available: false, checkedFiles: [], skipped: 0, diagnostics: [],
      nearCount: 0, farCount: 0,
      durationMs: Date.now() - started,
      reason: '工作区没有可用的 typescript',
    };
  }

  let importers: Map<string, string[]>;
  try {
    importers = getImporters(state);
  } catch (error: any) {
    return {
      available: false, checkedFiles: [], skipped: 0, diagnostics: [],
      nearCount: 0, farCount: 0,
      durationMs: Date.now() - started,
      reason: `构建依赖索引失败：${error?.message || String(error)}`,
    };
  }

  // 逐层展开反向依赖，同时记下每个文件与改动文件的距离
  const visited = new Set<string>([pathKey(absFile)]);
  const distance = new Map<string, number>();
  let frontier = [absFile];
  const dependents: string[] = [];
  for (let d = 0; d < depth; d++) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const importer of importers.get(pathKey(file)) || []) {
        const key = pathKey(importer);
        if (visited.has(key)) continue;
        visited.add(key);
        next.push(importer);
        dependents.push(importer);
        distance.set(key, d + 1);
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  if (dependents.length === 0) {
    return {
      available: true, checkedFiles: [], skipped: 0, diagnostics: [],
      nearCount: 0, farCount: 0, durationMs: Date.now() - started,
    };
  }

  const diagnostics: PreciseDiagnostic[] = [];
  const checkedFiles: string[] = [];
  let skipped = 0;
  let nearCount = 0;
  let farCount = 0;

  for (const file of dependents) {
    const dist = distance.get(pathKey(file)) ?? 1;
    if (checkedFiles.length >= maxFiles) { skipped++; continue; }
    if (Date.now() - started > budgetMs) { skipped++; continue; }
    // 依赖文件自身刚被改过的话，bump 版本让它重新读盘
    const key = pathKey(file);
    if (state.versions.has(key)) {
      state.versions.set(key, (state.versions.get(key) ?? 0) + 1);
    }
    try {
      const found = collectDiagnostics(state, root, file);
      checkedFiles.push(path.relative(root, file).split(path.sep).join('/'));
      if (dist === 1) {
        nearCount += found.length;
      } else {
        farCount += found.length;
      }
      for (const d of found) diagnostics.push({ ...d, distance: dist });
    } catch {
      skipped++;
    }
  }

  return {
    available: true,
    checkedFiles,
    skipped,
    diagnostics,
    nearCount,
    farCount,
    durationMs: Date.now() - started,
  };
}

/** 文件改动后调用，让下次诊断重新读盘 */
export function invalidateFile(workspace: string, relFile: string): void {
  const state = services.get(path.resolve(workspace));
  if (!state) return;
  const key = pathKey(path.resolve(workspace, relFile));
  state.versions.set(key, (state.versions.get(key) ?? 0) + 1);
}

/**
 * 预热：Agent 一开始跑就在后台把 Program 建好。
 * 否则第一次改完文件要等 3 秒才能出诊断，体验上等于没有。
 */
export function warmUp(workspace: string): void {
  const root = path.resolve(workspace);
  if (services.has(root)) return;
  setImmediate(() => {
    try {
      getService(root);
    } catch { /* 预热失败不影响主流程 */ }
  });
}

export function isWarm(workspace: string): boolean {
  return services.has(path.resolve(workspace));
}

export function disposeServices(): void {
  for (const state of services.values()) {
    try { state.service.dispose(); } catch { /* 忽略 */ }
  }
  services.clear();
}
