import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspaceStore, type FileNode, type Tab } from '../stores/workspace-store';
import { tabId } from '../stores/workspace-store';

/**
 * 快速打开 / 命令面板（对标 VSCode 的 Ctrl+P 与 Ctrl+Shift+P）。
 * 同一个浮层两种模式：
 *   files    — 递归展平文件树做子序列模糊匹配，Enter 打开为编辑器标签
 *   commands — 命令列表前缀/子串过滤，Enter 执行
 * 键盘优先：↑↓ 循环选择、Enter 执行、Esc 关闭。
 */

export interface QuickCommand {
  id: string;
  title: string;
  hint?: string;
  run: () => void;
}

interface QuickOpenProps {
  open: boolean;
  mode: 'files' | 'commands';
  commands: QuickCommand[];
  onClose: () => void;
}

interface FileEntry {
  path: string;
  name: string;
}

/** 递归展平文件树（目录仅用于下钻，不进结果） */
function flattenTree(nodes: FileNode[], acc: FileEntry[] = []): FileEntry[] {
  for (const node of nodes) {
    if (node.type === 'file') {
      acc.push({ path: node.path, name: node.name });
    } else if (node.children?.length) {
      flattenTree(node.children, acc);
    }
  }
  return acc;
}

/** 子序列模糊匹配：query 的字符按顺序出现在 target 中即命中；返回首个命中下标用于排序 */
function fuzzyMatch(target: string, query: string): number | null {
  if (!query) return 0;
  let idx = 0;
  const last = target.indexOf(query[query.length - 1]);
  if (last === -1) return null;
  for (const ch of query) {
    idx = target.indexOf(ch, idx);
    if (idx === -1) return null;
    idx += 1;
  }
  return idx;
}

export function QuickOpen({ open, mode, commands, onClose }: QuickOpenProps) {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const addTab = useWorkspaceStore((s) => s.addTab);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
      // 等浮层上屏后再聚焦，避免被 Workbench 的全局快捷键抢先
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, mode]);

  /* ---------- 候选集 ---------- */
  const fileEntries = useMemo(() => (workspace ? flattenTree(workspace.fileTree) : []), [workspace]);

  const fileHits = useMemo(() => {
    if (mode !== 'files') return [];
    const q = query.trim().toLowerCase();
    // 无输入：直接列前 50 个文件，提供「打开就能跳」的开箱体验
    if (!q) return fileEntries.slice(0, 50);
    const scored: Array<{ entry: FileEntry; score: number }> = [];
    for (const entry of fileEntries) {
      const pathLower = entry.path.toLowerCase().replace(/\\/g, '/');
      const pos = fuzzyMatch(pathLower, q);
      if (pos === null) continue;
      // 文件名直接命中 > 路径命中；越靠前越好
      const namePos = entry.name.toLowerCase().indexOf(q);
      const score = (namePos >= 0 ? 0 : 100) + pos;
      scored.push({ entry, score });
    }
    scored.sort((a, b) => a.score - b.score);
    return scored.slice(0, 50).map((s) => s.entry);
  }, [mode, query, fileEntries]);

  const commandHits = useMemo(() => {
    if (mode !== 'commands') return [];
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) => c.title.toLowerCase().includes(q) || c.id.includes(q) || (c.hint || '').toLowerCase().includes(q),
    );
  }, [mode, query, commands]);

  const hits = mode === 'files' ? fileHits.length : commandHits.length;

  /* ---------- 执行 ---------- */
  const openFile = useCallback(async (entry: FileEntry) => {
    const store = useWorkspaceStore.getState();
    // 已打开同路径的标签就直接激活，避免堆叠重复标签
    const existing = store.tabs.find((t: Tab) => t.type === 'file' && t.filePath === entry.path);
    if (existing) {
      store.setActiveTab(existing.id);
      onClose();
      return;
    }
    try {
      const result = await window.electronAPI.file.readText(entry.path);
      if (result.success) {
        store.addTab({
          id: tabId(),
          type: 'file',
          title: entry.name,
          filePath: entry.path,
          content: result.content || '',
        });
        onClose();
      }
    } catch { /* 读失败静默，保持面板打开 */ }
  }, [onClose]);

  const pick = useCallback((i: number) => {
    if (mode === 'files') {
      const entry = fileHits[i];
      if (entry) void openFile(entry);
    } else {
      const cmd = commandHits[i];
      if (cmd) {
        onClose();
        cmd.run();
      }
    }
  }, [mode, fileHits, commandHits, openFile, onClose]);

  /* ---------- 键盘 ---------- */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => (hits > 0 ? (i + 1) % hits : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => (hits > 0 ? (i - 1 + hits) % hits : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(index);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  // 选择项滚进可视区
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`.qo-item.active`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  if (!open) return null;

  return (
    <div className="qo-overlay" onMouseDown={onClose}>
      <div className="qo-panel g-panel-strong g-sheen" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="qo-input"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={onKeyDown}
          placeholder={mode === 'files' ? '输入文件名跳转…' : '输入命令…'}
          spellCheck={false}
        />
        <div className="qo-list g-scroll" ref={listRef}>
          {mode === 'files' && fileHits.map((entry, i) => (
            <button
              key={entry.path}
              type="button"
              className={`qo-item${i === index ? ' active' : ''}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => pick(i)}
            >
              <span className="qo-item-title">{entry.name}</span>
              <span className="qo-item-hint">{entry.path}</span>
            </button>
          ))}
          {mode === 'commands' && commandHits.map((cmd, i) => (
            <button
              key={cmd.id}
              type="button"
              className={`qo-item${i === index ? ' active' : ''}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => pick(i)}
            >
              <span className="qo-item-title">{cmd.title}</span>
              {cmd.hint && <span className="qo-item-hint">{cmd.hint}</span>}
            </button>
          ))}
          {hits === 0 && <div className="qo-empty">没有匹配结果</div>}
        </div>
        <div className="qo-footer">
          <span>↑↓ 选择</span><span>Enter 执行</span><span>Esc 关闭</span>
          <span className="qo-footer-spacer" />
          <span>{mode === 'files' ? 'Ctrl+P 快速打开' : 'Ctrl+Shift+P 命令面板'}</span>
        </div>
      </div>
    </div>
  );
}

export default QuickOpen;
