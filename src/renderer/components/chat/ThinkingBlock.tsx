import React, { useEffect, useRef, useState } from 'react';
import { BulbOutlined, DownOutlined, LoadingOutlined } from '@ant-design/icons';

interface ThinkingBlockProps {
  content: string;
  /** 是否仍在思考（流式中），显示脉冲动画并默认展开 */
  active?: boolean;
}

/**
 * 思考块 — 玻璃质感
 * 折叠展示模型的思考过程，流式时自动展开并显示实时计时（WorkBuddy 式「思考 8.2s」）。
 * 计时从本组件首次进入 active 状态开始，active 结束时定格。
 */
export function ThinkingBlock({ content, active = false }: ThinkingBlockProps) {
  const [open, setOpen] = useState(active);
  const bodyRef = useRef<HTMLDivElement>(null);
  const wasActive = useRef(active);

  /* ---------- 思考计时 ----------
     只对亲历过流式的实例显示：挂载即 active → 开始计时；
     active 结束 → 定格时长并保留显示。历史消息挂载即非 active，不显示。 */
  const startRef = useRef<number | null>(active ? Date.now() : null);
  const [elapsed, setElapsed] = useState(0);
  const [finalMs, setFinalMs] = useState<number | null>(null);
  const seenActive = useRef(active);

  useEffect(() => {
    if (active) seenActive.current = true;
    if (active && startRef.current === null) startRef.current = Date.now();
    if (!active && startRef.current !== null && finalMs === null) {
      setFinalMs(Date.now() - startRef.current);
    }
  }, [active, finalMs]);

  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => {
      if (startRef.current !== null) setElapsed(Date.now() - startRef.current);
    }, 300);
    return () => clearInterval(t);
  }, [active]);

  const showSecs = seenActive.current && (finalMs !== null || active)
    ? ((finalMs ?? elapsed) / 1000).toFixed(1)
    : null;

  // 思考开始时自动展开；结束后自动收起（保留用户手动展开的意图）
  useEffect(() => {
    if (active && !wasActive.current) setOpen(true);
    wasActive.current = active;
  }, [active]);

  // 展开状态下跟随内容滚动
  useEffect(() => {
    if (open && active && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [content, open, active]);

  if (!content) return null;

  return (
    <div className={`think-block ${active ? 'active' : ''}`}>
      <div className="think-head" onClick={() => setOpen((v) => !v)}>
        <span className="think-icon">
          {active ? <LoadingOutlined spin /> : <BulbOutlined />}
        </span>
        <span className="think-title">
          {active ? `思考中…${showSecs ? ` ${showSecs}s` : ''}` : '思考过程'}
        </span>
        {!active && showSecs && <span className="think-lines">思考 {showSecs}s</span>}
        {!active && !(showSecs) && <span className="think-lines">{content.length} 字</span>}
        <DownOutlined className={`think-arrow ${open ? 'open' : ''}`} />
      </div>
      {open && (
        <div ref={bodyRef} className="think-body g-scroll">
          {content}
        </div>
      )}
    </div>
  );
}

export default ThinkingBlock;
