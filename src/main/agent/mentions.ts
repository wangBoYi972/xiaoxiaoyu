import fs from 'fs/promises';
import path from 'path';

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'release', 'coverage', '.venv', '__pycache__']);
const TEXT_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.vue', '.py', '.go', '.rs', '.java', '.cs', '.c', '.h', '.cpp', '.json', '.md']);
const SYMBOL = /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|fn)\s+([A-Za-z_][\w]*)/;

export interface MentionHit {
  kind: 'file' | 'symbol';
  path: string;
  line?: number;
  label: string;
}

export async function searchMentions(cwd: string, query: string, limit = 12): Promise<MentionHit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const root = path.resolve(cwd);
  const hits: MentionHit[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || hits.length >= limit) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (hits.length >= limit) return;
      if (IGNORE.has(entry.name) || (entry.name.startsWith('.') && entry.name !== '.gitignore')) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (entry.name.toLowerCase().includes(q) || rel.toLowerCase().includes(q)) {
        hits.push({ kind: 'file', path: full, label: rel });
      }
      if (!TEXT_EXT.has(path.extname(entry.name).toLowerCase()) || q.length < 2) continue;
      try {
        const stat = await fs.stat(full);
        if (stat.size > 256 * 1024) continue;
        const lines = (await fs.readFile(full, 'utf8')).split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
          const match = lines[i].match(SYMBOL);
          if (match && match[1].toLowerCase().includes(q)) {
            hits.push({ kind: 'symbol', path: full, line: i + 1, label: `${match[1]} · ${rel}:${i + 1}` });
          }
        }
      } catch { /* 跳过不可读文件 */ }
    }
  }

  await walk(root, 0);
  return hits;
}
