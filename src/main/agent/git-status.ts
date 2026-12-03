import { execFile } from 'child_process';

export type GitMark = 'modified' | 'added' | 'deleted' | 'untracked';

export function parseGitStatus(porcelain: string): Map<string, GitMark> {
  const marks = new Map<string, GitMark>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const filePath = line.slice(3).trim().replace(/\\/g, '/');
    let mark: GitMark = 'modified';
    if (code.includes('?')) mark = 'untracked';
    else if (code.includes('D')) mark = 'deleted';
    else if (code.includes('A')) mark = 'added';
    marks.set(filePath, mark);
  }
  return marks;
}

export function gitStatus(cwd: string): Promise<Map<string, GitMark>> {
  return new Promise((resolve) => {
    execFile('git', ['status', '--porcelain=v1', '-u'], { cwd, timeout: 8000, windowsHide: true }, (error, stdout) => {
      if (error) {
        resolve(new Map());
        return;
      }
      resolve(parseGitStatus(String(stdout || '')));
    });
  });
}
