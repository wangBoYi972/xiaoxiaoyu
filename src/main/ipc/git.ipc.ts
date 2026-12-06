import { execFile } from 'child_process';
import { ipcMain } from 'electron';
import path from 'path';
import { isWorkspaceApproved } from './file.ipc';
import { parseGitStatus } from '../agent/git-status';

function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        code: error ? Number((error as any).code ?? 1) : 0,
      });
    });
  });
}

function assertRepo(cwd: string): string {
  const resolved = path.resolve(cwd);
  if (!isWorkspaceApproved(resolved)) throw new Error('请先打开项目目录');
  return resolved;
}

export function registerGitHandlers(): void {
  ipcMain.handle('git:status', async (_event, cwd: string) => {
    const root = assertRepo(cwd);
    const result = await runGit(root, ['status', '--porcelain=v1', '-u']);
    if (!result.ok && /not a git repository/i.test(result.stderr)) {
      return { success: false, error: '当前目录不是 Git 仓库', files: [] as any[] };
    }
    const files = [...parseGitStatus(result.stdout).entries()].map(([filePath, status]) => ({ path: filePath, status }));
    return { success: result.ok, error: result.ok ? undefined : result.stderr, files };
  });

  ipcMain.handle('git:diff', async (_event, cwd: string, filePath?: string) => {
    const root = assertRepo(cwd);
    const args = ['diff', '--', ...(filePath ? [filePath] : [])];
    const staged = await runGit(root, ['diff', '--cached', '--', ...(filePath ? [filePath] : [])]);
    const unstaged = await runGit(root, args);
    return { success: true, staged: staged.stdout, unstaged: unstaged.stdout };
  });

  ipcMain.handle('git:stage', async (_event, cwd: string, filePath: string) => {
    const root = assertRepo(cwd);
    if (!filePath || filePath.includes('\0')) throw new Error('无效路径');
    const result = await runGit(root, ['add', '--', filePath]);
    return { success: result.ok, error: result.stderr };
  });

  ipcMain.handle('git:unstage', async (_event, cwd: string, filePath: string) => {
    const root = assertRepo(cwd);
    if (!filePath || filePath.includes('\0')) throw new Error('无效路径');
    const result = await runGit(root, ['restore', '--staged', '--', filePath]);
    return { success: result.ok, error: result.stderr };
  });

  ipcMain.handle('git:discard', async (_event, cwd: string, filePath: string) => {
    const root = assertRepo(cwd);
    if (!filePath || filePath.includes('\0')) throw new Error('无效路径');
    const result = await runGit(root, ['restore', '--', filePath]);
    return { success: result.ok, error: result.stderr };
  });

  ipcMain.handle('git:commit', async (_event, cwd: string, message: string) => {
    const root = assertRepo(cwd);
    const text = String(message || '').trim();
    if (!text) throw new Error('提交说明不能为空');
    if (text.length > 500) throw new Error('提交说明过长');
    const result = await runGit(root, ['commit', '-m', text]);
    return { success: result.ok, error: result.ok ? undefined : (result.stderr || result.stdout), output: result.stdout };
  });
}
