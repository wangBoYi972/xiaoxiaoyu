import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { CodeBlock } from './CodeBlock';
import MermaidBlock from './MermaidBlock';
import 'katex/dist/katex.min.css';

interface MarkdownRendererProps {
  content: string;
  isStreaming: boolean;
}

export const MarkdownRenderer = React.memo(function MarkdownRenderer({ content, isStreaming }: MarkdownRendererProps) {
  const processedContent = useMemo(() => {
    if (!content) return '';
    return content;
  }, [content]);

  return (
    <div className={isStreaming ? 'streaming-cursor' : ''}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || '');
            const isInline = !match;
            if (isInline) {
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              );
            }
            // mermaid 图表单独渲染；流式输出中的未闭合图表先按普通代码块展示
            if (match[1] === 'mermaid' && !isStreaming) {
              return <MermaidBlock code={String(children).replace(/\n$/, '')} />;
            }
            return <CodeBlock language={match[1]} code={String(children).replace(/\n$/, '')} />;
          },
          pre({ children }) {
            return <>{children}</>;
          },
          a({ href, children }) {
            // 链接点击走系统浏览器（主进程 setWindowOpenHandler 已转 shell.openExternal）；
            // file:// 相对路径/非 http 链接直接忽略，避免渲染进程被导航离开应用
            return (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  if (href && /^https?:\/\//i.test(href)) window.open(href, '_blank');
                }}
              >
                {children}
              </a>
            );
          },
          table({ children }) {
            return (
              <div style={{ overflowX: 'auto' }}>
                <table>{children}</table>
              </div>
            );
          },
          img({ src, alt }) {
            return (
              <img
                src={src}
                alt={alt}
                style={{ maxWidth: '100%', borderRadius: 8, margin: '8px 0' }}
              />
            );
          },
        }}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  );
});
