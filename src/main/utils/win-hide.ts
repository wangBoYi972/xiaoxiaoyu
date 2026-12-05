/**
 * Windows 下启动控制台程序且不弹出黑窗口。
 *
 * 不能改 child_process.spawn：Electron 里它是只读 getter，赋值会让主进程直接崩溃。
 * 也不要使用 shell:true：它会打开 windowsVerbatimArguments，windowsHide 随之失效。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';

/** 在 Windows 上经 cmd.exe /c 执行一整行命令，其他平台走 /bin/sh -c。 */
export function spawnHidden(command: string, options: SpawnOptions = {}): ChildProcess {
  const next: SpawnOptions = { ...options, windowsHide: true, shell: false, windowsVerbatimArguments: false };
  if (!next.stdio) next.stdio = ['ignore', 'pipe', 'pipe'];
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', command], next);
  }
  return spawn('/bin/sh', ['-c', command], next);
}
