import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

export interface FileSnapshot {
  path: string;
  existed: boolean;
  content: string | null;
}

export interface Checkpoint {
  id: string;
  cwd: string;
  createdAt: number;
  files: Map<string, FileSnapshot>;
}

const checkpoints = new Map<string, Checkpoint>();

type CheckpointHooks = {
  begin?: (checkpoint: Checkpoint) => void;
  file?: (checkpoint: Checkpoint, file: FileSnapshot) => void;
  drop?: (id: string) => void;
};

let hooks: CheckpointHooks = {};

export function setCheckpointHooks(next: CheckpointHooks): void {
  hooks = next;
}

export function adoptCheckpoint(checkpoint: Checkpoint): void {
  checkpoints.set(checkpoint.id, checkpoint);
}

export function beginCheckpoint(cwd: string): string {
  const id = randomUUID();
  const checkpoint = { id, cwd: path.resolve(cwd), createdAt: Date.now(), files: new Map<string, FileSnapshot>() };
  checkpoints.set(id, checkpoint);
  hooks.begin?.(checkpoint);
  return id;
}

/** 同一文件只记录第一次写入前的内容，保证整轮可回退到本轮开始时。 */
export async function rememberBeforeWrite(id: string, absolutePath: string, before: string | null): Promise<void> {
  const checkpoint = checkpoints.get(id);
  if (!checkpoint) return;
  const resolved = path.resolve(absolutePath);
  if (checkpoint.files.has(resolved)) return;
  const snapshot = { path: resolved, existed: before !== null, content: before };
  checkpoint.files.set(resolved, snapshot);
  hooks.file?.(checkpoint, snapshot);
}

export function listCheckpointFiles(id: string): string[] {
  const checkpoint = checkpoints.get(id);
  if (!checkpoint) return [];
  return [...checkpoint.files.values()].map((file) => path.relative(checkpoint.cwd, file.path) || file.path);
}

export async function restoreCheckpoint(id: string): Promise<{ restored: string[] }> {
  const checkpoint = checkpoints.get(id);
  if (!checkpoint) throw new Error('找不到这一轮的检查点');
  const restored: string[] = [];
  for (const file of checkpoint.files.values()) {
    if (!file.existed || file.content === null) {
      await fs.rm(file.path, { force: true });
    } else {
      await fs.mkdir(path.dirname(file.path), { recursive: true });
      await fs.writeFile(file.path, file.content, 'utf8');
    }
    restored.push(path.relative(checkpoint.cwd, file.path) || file.path);
  }
  checkpoints.delete(id);
  hooks.drop?.(id);
  return { restored };
}

export function dropCheckpoint(id: string): void {
  checkpoints.delete(id);
  hooks.drop?.(id);
}

export function latestCheckpoint(cwd: string): { id: string; files: string[] } | null {
  const root = path.resolve(cwd);
  let latest: Checkpoint | null = null;
  for (const checkpoint of checkpoints.values()) {
    if (checkpoint.cwd !== root || checkpoint.files.size === 0) continue;
    if (!latest || checkpoint.createdAt > latest.createdAt) latest = checkpoint;
  }
  if (!latest) return null;
  return { id: latest.id, files: listCheckpointFiles(latest.id) };
}

/**
 * 取某文件在检查点前后的内容（渲染层「查看 Diff」用）。
 * before = 本轮首次写入前的内容（文件不存在时为 null，视为新建）；
 * after  = 当前磁盘内容。检查点不存在/未包含该文件时 found=false（before 退化为空串）。
 */
export async function getCheckpointDiff(
  id: string,
  filePath: string,
): Promise<{ found: boolean; before: string | null; after: string | null }> {
  const checkpoint = checkpoints.get(id);
  const resolved = checkpoint ? path.resolve(checkpoint.cwd, filePath) : path.resolve(filePath);
  const snapshot = checkpoint?.files.get(resolved);
  let after: string | null = null;
  try {
    after = await fs.readFile(resolved, 'utf8');
  } catch { /* 文件已被删/不存在 */ }
  return {
    found: !!snapshot,
    before: snapshot ? snapshot.content : null,
    after,
  };
}
