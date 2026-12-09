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

  /** 分支信息：当前分支、本地分支列表、与上游的 ahead/behind 同步状态 */
  ipcMain.handle('git:branches', async (_event, cwd: string) => {
    const root = assertRepo(cwd);
    const branchRes = await runGit(root, ['branch', '--porcelain', '--format=%(refname:short)%(HEAD)']);
    if (!branchRes.ok && /not a git repository/i.test(branchRes.stderr)) {
      return { success: false, error: '当前目录不是 Git 仓库', current: '', branches: [], ahead: 0, behind: 0, upstream: '' };
    }
    const branches = branchRes.stdout.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => ({
      name: line.replace(/\*$/, ''),
      isCurrent: line.endsWith('*'),
    }));
    const current = branches.find((b) => b.isCurrent)?.name || '';

    // 当前分支的上游与 ahead/behind：无 upstream 时返回 0（如尚未 push 的本地分支）
    let ahead = 0;
    let behind = 0;
    let upstream = '';
    if (current) {
      const upRes = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
      if (upRes.ok) {
        upstream = upRes.stdout.trim();
        const counts = await runGit(root, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
        if (counts.ok) {
          const [behindNum, aheadNum] = counts.stdout.trim().split(/\s+/).map(Number);
          behind = Number.isFinite(behindNum) ? behindNum : 0;
          ahead = Number.isFinite(aheadNum) ? aheadNum : 0;
        }
      }
    }
    return { success: true, current, branches, ahead, behind, upstream };
  });

  /** 切换分支（git checkout <name>），仅允许合法的分支名字符 */
  ipcMain.handle('git:checkout', async (_event, cwd: string, name: string) => {
    const root = assertRepo(cwd);
    const branch = String(name || '').trim();
    // 防注入：分支名只允许字母数字、点、下划线、斜杠、短横线
    if (!branch || !/^[A-Za-z0-9._\/-]+$/.test(branch)) {
      return { success: false, error: '无效的分支名' };
    }
    const result = await runGit(root, ['checkout', branch]);
    return { success: result.ok, error: result.ok ? undefined : (result.stderr || result.stdout) };
  });
}
