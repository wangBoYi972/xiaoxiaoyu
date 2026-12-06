import React, { useState } from 'react';
import { CaretRightOutlined, CheckCircleFilled, CloseCircleFilled, ToolOutlined } from '@ant-design/icons';
import ToolCallBlock, { type ToolCallInfo } from './ToolCallBlock';

/**
 * 后台操作归并块 — 把连续的只读/元信息类工具调用（Read、List、git_status、
 * todo_write 等）收成一行可展开的摘要，避免工具卡片把自然语言冲没。
 * 有副作用的工具（Write/Edit/Bash/task）和出错、执行中的调用不归并，单独展示。
 */

interface Props {
  calls: ToolCallInfo[];
}

const ToolGroupBlock: React.FC<Props> = ({ calls }) => {
  const [open, setOpen] = useState(false);
  if (calls.length === 0) return null;

  // 按工具名汇总：Read ×4 · List ×2
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.name, (counts.get(c.name) || 0) + 1);
  const summary = [...counts.entries()].map(([n, k]) => `${n}${k > 1 ? ` ×${k}` : ''}`).join(' · ');

  const totalMs = calls.reduce((s, c) => s + (c.durationMs ?? 0), 0);
  const hasError = calls.some((c) => c.status === 'error');
  const allDone = calls.every((c) => c.status === 'success' || c.status === 'error');

  return (
    <div className={`tool-group ${open ? 'is-open' : ''}`} data-status={hasError ? 'error' : 'success'}>
      <div className="tool-group-head" onClick={() => setOpen((v) => !v)}>
        <CaretRightOutlined
          style={{
            fontSize: 9,
            color: 'var(--text-quaternary)',
            transform: open ? 'rotate(90deg)' : 'none',
            transition: 'transform var(--dur) var(--ease)',
          }}
        />
        <ToolOutlined style={{ fontSize: 12, color: 'var(--text-tertiary)' }} />
        <span className="tool-group-label">{calls.length} 项后台操作</span>
        <span className="tool-group-summary" title={summary}>{summary}</span>
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {totalMs > 0 && allDone && (
            <span style={{ fontSize: 10.5, color: 'var(--text-quaternary)', fontFamily: 'monospace' }}>
              {totalMs}ms
            </span>
          )}
          {hasError
            ? <CloseCircleFilled style={{ color: 'var(--danger)', fontSize: 13 }} />
            : allDone
              ? <CheckCircleFilled style={{ color: 'var(--success)', fontSize: 13 }} />
              : <span className="tool-spin" />}
        </span>
      </div>
      {open && (
        <div className="tool-group-body">
          {calls.map((c) => <ToolCallBlock key={c.id} call={c} />)}
        </div>
      )}
    </div>
  );
};

export default ToolGroupBlock;
