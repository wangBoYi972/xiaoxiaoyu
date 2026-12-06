/**
 * Windows 下启动控制台程序且不弹出黑窗口。
 * 不能改 child_process.spawn：Electron 中可能是只读 getter。
 * cmd.exe 使用自己的引号规则；隐藏窗口由 windowsHide 独立控制。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';

/** 在 Windows 上经 cmd.exe /c 执行一整行命令，其他平台走 /bin/sh -c。 */
export function spawnHidden(command: string, options: SpawnOptions = {}): ChildProcess {
  const next: SpawnOptions = { ...options, windowsHide: true, shell: false, windowsVerbatimArguments: false };
  if (!next.stdio) next.stdio = ['ignore', 'pipe', 'pipe'];
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    // /s /c 去掉最外层引号；原样保留命令内部引号，避免 CRT 转义插入反斜杠。
    return spawn(comspec, ['/d', '/s', '/c', `"${command}"`], {
      ...next,
      windowsVerbatimArguments: true,
    });
  }
  return spawn('/bin/sh', ['-c', command], next);
}
