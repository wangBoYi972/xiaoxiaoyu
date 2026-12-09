import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { logger } from '../utils/logger';

let db: SqlJsDatabase | null = null;
let dbPath: string = '';

export async function initDatabase(): Promise<void> {
  const userDataPath = app.getPath('userData');
  dbPath = path.join(userDataPath, 'ai-chat.db');

  logger.info(`初始化数据库: ${dbPath}`);

  const SQL = await initSqlJs();

  // 如果已有数据库文件，加载它
  if (fs.existsSync(dbPath)) {
    const buffer = fs.readFileSync(dbPath);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run('PRAGMA foreign_keys = ON');

  // 创建表
  db.run(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '新对话',
      model_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0
    )
  `);

  try {
    db.run(`ALTER TABLE conversations ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''`);
  } catch { /* 已有该列 */ }

  // 多账号数据隔离列：conv:create / 定时任务插会话都会写它，新库必须存在
  try {
    db.run(`ALTER TABLE conversations ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`);
  } catch { /* 已有该列 */ }

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_count INTEGER,
      files TEXT,
      segments_json TEXT,
      tool_calls_json TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    )
  `);

  // 旧库升级：结构化 Agent 轨迹（思考/文本/工具卡片），content 仍保留纯文本兜底
  try { db.run(`ALTER TABLE messages ADD COLUMN segments_json TEXT`); } catch { /* 已有该列 */ }
  try { db.run(`ALTER TABLE messages ADD COLUMN tool_calls_json TEXT`); } catch { /* 已有该列 */ }

  db.run(`
    CREATE TABLE IF NOT EXISTS provider_configs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key_enc TEXT,
      base_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      models_json TEXT,
      extra_headers_json TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL DEFAULT '',
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      interrupted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0
    )
  `);

  // 创建索引
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_checkpoints (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_checkpoint_files (
      checkpoint_id TEXT NOT NULL,
      path TEXT NOT NULL,
      existed INTEGER NOT NULL,
      content TEXT,
      PRIMARY KEY (checkpoint_id, path)
    )
  `);

  db.run('CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC)');

  // 默认设置
  const defaultSettings: Record<string, string> = {
    language: 'zh-CN',
    theme: 'auto',
    fontSize: '14',
    autoLaunch: 'false',
    sendWithEnter: 'true',
    streamEnabled: 'true',
  };

  for (const [key, value] of Object.entries(defaultSettings)) {
    db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [key, value]);
  }

  // 保存到文件
  saveDatabase();
  logger.info('数据库初始化完成');
}

export function getDatabase(): SqlJsDatabase {
  if (!db) {
    throw new Error('数据库未初始化，请先调用 initDatabase()');
  }
  return db;
}

/** 先写入同目录临时文件，刷盘后替换，保护上次保存的数据。 */
export function saveDatabase(): void {
  const database = getDatabase();
  const tempPath = `${dbPath}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    const buffer = Buffer.from(database.export());
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // 替换失败不能先删除原文件；保留内存数据供重试。
    fs.renameSync(tempPath, dbPath);
  } catch (e) {
    logger.error('保存数据库失败', e as Error);
    throw new Error(`数据库保存失败，请检查磁盘空间和目录权限后重试：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 保留原始错误 */ }
    }
    try { fs.unlinkSync(tempPath); } catch { /* 已替换或清理失败，不掩盖保存结果 */ }
  }
}

export function closeDatabase(): void {
  if (db) {
    saveDatabase();
    db.close();
    db = null;
    logger.info('数据库已关闭');
  }
}
