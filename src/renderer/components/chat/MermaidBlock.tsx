import React, { useEffect, useId, useRef, useState } from 'react';
import { WarningOutlined } from '@ant-design/icons';

/**
 * Mermaid 图表块 — MarkdownRenderer 检测到 ```mermaid 代码块时交给它渲染。
 * mermaid 包体较大（~1MB），这里用动态 import 让它单独分包，不进首屏 chunk。
 * 渲染失败时把原始代码当普通代码块展示，不让消息内容丢失。
 */

interface Props {
  code: string;
}

const MermaidBlock: React.FC<Props> = ({ code }) => {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string>('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          // 跟随消息流宽度，超宽时横向滚动
          flowchart: { useMaxWidth: true },
          theme: 'neutral',
        });
        const { svg: out } = await mermaid.render(`mmd-${reactId}`, code);
        if (!cancelled) { setSvg(out); setError(''); }
      } catch (e: any) {
        if (!cancelled) { setError(e?.message || String(e)); setSvg(''); }
      }
    })();
    return () => { cancelled = true; };
  }, [code, reactId]);

  if (error) {
    return (
      <div className="mermaid-block is-error">
        <div className="mermaid-error"><WarningOutlined /> 图表语法有误：{error}</div>
        <pre><code>{code}</code></pre>
      </div>
    );
  }

  return (
    <div className="mermaid-block" ref={containerRef}>
      {svg
        ? <div className="mermaid-svg" dangerouslySetInnerHTML={{ __html: svg }} />
        : <div className="mermaid-loading">图表渲染中…</div>}
    </div>
  );
};

export default MermaidBlock;
