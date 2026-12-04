import React, { useCallback, useRef, useState } from 'react';
import { message } from 'antd';
import { SearchOutlined, LoadingOutlined } from '@ant-design/icons';
import { useWorkspaceStore, tabId } from '../../stores/workspace-store';

/**
 * 全局内容搜索（对标 VSCode 的 Ctrl+Shift+F）。
 * 走主进程 file:search 的内容搜索通道（filePattern 限定文本扩展名，二进制自然被排除）。
 * 结果按文件分组；点击命中行直接打开该文件。
 */

/** 只搜文本类扩展名；main 侧 entry.name.match(filePattern)，匹配到才读内容 */
const TEXT_FILE_PATTERN =
  '\\.(ts|tsx|js|jsx|mjs|cjs|cts|mts|py|java|go|rs|rb|php|md|markdown|json|ya?ml|toml|ini|cfg|css|scss|less|html|htm|vue|svelte|txt|sh|bat|ps1|sql|c|h|cpp|hpp|cs|swift|kt|lua|env|gitignore|editorconfig)$';

interface Hit {
  path: string;
  name: string;
  line?: number;
  content?: string;
}

export function SearchPanel() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const tabs = useWorkspaceStore((s) => s.tabs);
  const addTab = useWorkspaceStore((s) => s.addTab);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const [searched, setSearched] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const debounceRef = useRef<number | null>(null);

  const doSearch = useCallback(async (q: string) => {
    const keyword = q.trim();
    if (!workspace || keyword.length < 2) return;
    setSearching(true);
    const start = performance.now();
    try {
      const result = await window.electronAPI.file.search(workspace.path, keyword, TEXT_FILE_PATTERN);
      if (result.success) {
        setHits(result.results || []);
        setSearched(keyword);
        setElapsed(performance.now() - start);
      } else {
        message.error(result.error || '搜索失败');
      }
    } catch (err: any) {
      message.error(err?.message || '搜索失败');
    } finally {
      setSearching(false);
    }
  }, [workspace]);

  const onChange = (value: string) => {
    setQuery(value);
    // 600ms 防抖自动搜，Enter 立即搜
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    if (value.trim().length >= 2) {
      debounceRef.current = window.setTimeout(() => void doSearch(value), 600);
    }
  };

  /** 打开命中文件：已有标签则激活并定位到命中行，否则读内容开新标签 */
  const openHit = useCallback(async (hit: Hit) => {
    const store = useWorkspaceStore.getState();
    const existing = store.tabs.find((t) => t.type === 'file' && t.filePath === hit.path);
    if (existing) {
      // 更新 line 触发 FileEditor 的 reveal effect（重复点击同一行也能重新定位）
      store.updateTab(existing.id, { line: hit.line });
      store.setActiveTab(existing.id);
      return;
    }
    try {
      const result = await window.electronAPI.file.readText(hit.path);
      if (result.success) {
        store.addTab({
          id: tabId(),
          type: 'file',
          title: hit.name,
          filePath: hit.path,
          content: result.content || '',
          line: hit.line,
        });
      }
    } catch { /* 打开失败静默 */ }
  }, []);

  if (!workspace) {
    return <div className="wb-search-empty">打开文件夹后可全局搜索文件内容</div>;
  }

  // 按文件分组（file:search 返回按目录序，同文件命中天然相邻，用 Map 保序聚合）
  const groups = new Map<string, Hit[]>();
  for (const hit of hits) {
    const list = groups.get(hit.path) || [];
    list.push(hit);
    groups.set(hit.path, list);
  }

  return (
    <div className="wb-search">
      <div className="wb-search-input-row">
        <SearchOutlined className="wb-search-icon" />
        <input
          className="wb-search-input"
          value={query}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (debounceRef.current) window.clearTimeout(debounceRef.current);
              void doSearch(query);
            }
          }}
          placeholder="搜索文件内容…"
          spellCheck={false}
          autoFocus
        />
        {searching && <LoadingOutlined className="wb-search-loading" spin />}
      </div>

      <div className="wb-search-meta">
        {searched ? (
          <span>
            「{searched}」{searching ? ' 搜索中…' : ` · ${hits.length} 条结果（${groups.size} 个文件） · ${elapsed < 1 ? '<1' : Math.round(elapsed)}ms`}
          </span>
        ) : (
          <span>输入至少 2 个字符；回车立即搜索。文本类文件内容匹配。</span>
        )}
      </div>

      <div className="wb-search-results g-scroll">
        {[...groups.entries()].map(([filePath, list]) => (
          <div key={filePath} className="wb-search-group">
            <button
              type="button"
              className="wb-search-file"
              title={filePath}
              onClick={() => void openHit(list[0])}
            >
              <span className="wb-search-file-name">{list[0].name}</span>
              <span className="wb-search-file-count">{list.length}</span>
            </button>
            {list.slice(0, 8).map((hit, i) => (
              <button
                key={`${hit.line}-${i}`}
                type="button"
                className="wb-search-hit"
                onClick={() => void openHit(hit)}
                title={filePath}
              >
                <span className="wb-search-line">{hit.line}</span>
                <span className="wb-search-content">{(hit.content || '').slice(0, 160)}</span>
              </button>
            ))}
            {list.length > 8 && (
              <div className="wb-search-more">该文件还有 {list.length - 8} 处命中</div>
            )}
          </div>
        ))}
        {searched && !searching && hits.length === 0 && (
          <div className="wb-search-empty">没有匹配结果</div>
        )}
      </div>
    </div>
  );
}

export default SearchPanel;
