/**
 * Windows 下统一藏掉子进程控制台。
 *
 * Electron 里 `shell: true` 会顺带打开 `windowsVerbatimArguments`，
 * 这个组合会让 `windowsHide` 失效，启动时每探测一次 node/java/python
 * 就闪一个黑窗口。这里在任何业务模块加载前换成 cmd.exe /c，并强制隐藏。
 */
import * as cp from 'child_process';

const origSpawn = cp.spawn;

function quoteArg(value: string): string {
  if (!/[\s"&|<>^]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function patchedSpawn(command: string, args?: readonly string[] | cp.SpawnOptions, options?: cp.SpawnOptions): cp.ChildProcess {
  let argv: readonly string[] = [];
  let opts: cp.SpawnOptions | undefined = options;
  if (args && !Array.isArray(args)) {
    opts = args as cp.SpawnOptions;
  } else if (Array.isArray(args)) {
    argv = args;
  }
  const next: cp.SpawnOptions = { ...(opts || {}) };
  if (process.platform === 'win32') {
    next.windowsHide = true;
    if (next.shell) {
      const comspec = typeof next.shell === 'string' ? next.shell : (process.env.ComSpec || 'cmd.exe');
      const line = [String(command), ...argv.map(String)].map(quoteArg).join(' ');
      next.shell = false;
      next.windowsVerbatimArguments = false;
      if (!next.stdio) next.stdio = ['ignore', 'pipe', 'pipe'];
      return origSpawn(comspec, ['/d', '/s', '/c', line], next);
    }
    if (next.windowsVerbatimArguments) next.windowsVerbatimArguments = false;
  }
  return origSpawn(command, argv as string[], next);
}

(cp as { spawn: typeof cp.spawn }).spawn = patchedSpawn as typeof cp.spawn;
