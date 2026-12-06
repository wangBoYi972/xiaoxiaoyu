import { getDatabase, saveDatabase } from './database';
import { adoptCheckpoint, setCheckpointHooks, type Checkpoint, type FileSnapshot } from '../agent/checkpoints';

function persistBegin(checkpoint: Checkpoint): void {
  const db = getDatabase();
  db.run(
    'INSERT OR REPLACE INTO agent_checkpoints (id, cwd, created_at) VALUES (?, ?, ?)',
    [checkpoint.id, checkpoint.cwd, checkpoint.createdAt],
  );
  saveDatabase();
}

function persistFile(checkpoint: Checkpoint, file: FileSnapshot): void {
  const db = getDatabase();
  db.run(
    `INSERT OR IGNORE INTO agent_checkpoint_files (checkpoint_id, path, existed, content) VALUES (?, ?, ?, ?)`,
    [checkpoint.id, file.path, file.existed ? 1 : 0, file.content],
  );
  saveDatabase();
}

function persistDrop(id: string): void {
  const db = getDatabase();
  db.run('DELETE FROM agent_checkpoint_files WHERE checkpoint_id = ?', [id]);
  db.run('DELETE FROM agent_checkpoints WHERE id = ?', [id]);
  saveDatabase();
}

export function bindCheckpointStore(): void {
  setCheckpointHooks({ begin: persistBegin, file: persistFile, drop: persistDrop });
  const db = getDatabase();
  const stmt = db.prepare('SELECT id, cwd, created_at as createdAt FROM agent_checkpoints');
  const rows: Array<{ id: string; cwd: string; createdAt: number }> = [];
  while (stmt.step()) rows.push(stmt.getAsObject() as any);
  stmt.free();
  for (const row of rows) {
    const files = new Map<string, FileSnapshot>();
    const fileStmt = db.prepare('SELECT path, existed, content FROM agent_checkpoint_files WHERE checkpoint_id = ?');
    fileStmt.bind([row.id]);
    while (fileStmt.step()) {
      const file = fileStmt.getAsObject() as any;
      files.set(String(file.path), {
        path: String(file.path),
        existed: Number(file.existed) === 1,
        content: file.content == null ? null : String(file.content),
      });
    }
    fileStmt.free();
    adoptCheckpoint({ id: String(row.id), cwd: String(row.cwd), createdAt: Number(row.createdAt), files });
  }
}
