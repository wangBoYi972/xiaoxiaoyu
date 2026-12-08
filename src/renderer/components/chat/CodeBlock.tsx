import React from 'react';
import { Button, Tooltip, Typography } from 'antd';
import { CopyOutlined, CheckOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/vs2015.css';

const { Text } = Typography;

interface CodeBlockProps {
  language: string;
  code: string;
}

/** 超过这个行数默认折叠，只显示前 COLLAPSE_LINES 行 + 展开按钮（WorkBuddy 式） */
const COLLAPSE_LINES = 24;
/** 无语言标注时自动检测的行数上限（大段文本 highlightAuto 太慢） */
const AUTO_DETECT_MAX_LINES = 400;

/** 语法高亮：有语言标注用指定语言，无标注在行数限制内自动检测；失败退回纯文本 */
function highlight(code: string, language: string): string {
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    if (code.split('\n').length <= AUTO_DETECT_MAX_LINES) {
      return hljs.highlightAuto(code).value;
    }
  } catch {
    /* 高亮失败退回纯文本 */
  }
  return code;
}

export function CodeBlock({ language, code }: CodeBlockProps) {
  const [copied, setCopied] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);

  const lines = React.useMemo(() => code.split('\n'), [code]);
  const collapsible = lines.length > COLLAPSE_LINES;
  // 折叠时只高亮显示的部分（对截断后的字符串高亮，避免 span 跨截断点错乱）
  const shown = collapsible && !expanded
    ? lines.slice(0, COLLAPSE_LINES).join('\n')
    : code;
  const html = React.useMemo(() => highlight(shown, language), [shown, language]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="code-block">
      {/* 代码头 */}
      <div className="code-block-head">
        <Text type="secondary" style={{ fontSize: 12 }}>
          {language || 'text'}{collapsible ? ` · ${lines.length} 行` : ''}
        </Text>
        <Tooltip title={copied ? '已复制' : '复制代码'}>
          <Button
            type="text"
            size="small"
            icon={copied ? <CheckOutlined style={{ color: '#52c41a' }} /> : <CopyOutlined />}
            onClick={handleCopy}
          />
        </Tooltip>
      </div>

      {/* 代码内容（hljs 输出的 HTML 自带转义，安全） */}
      <pre
        style={{
          background: '#1e1e1e',
          color: '#d4d4d4',
          padding: '16px',
          margin: 0,
          overflowX: 'auto',
          fontSize: 13,
          lineHeight: 1.5,
          fontFamily: "'JetBrains Mono', 'Fira Code', 'Consolas', 'Monaco', monospace",
        }}
      >
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </pre>

      {/* 折叠收尾 */}
      {collapsible && (
        <button
          type="button"
          className="code-block-expand"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <UpOutlined /> : <DownOutlined />}
          {expanded ? '收起' : `展开全部 ${lines.length} 行`}
        </button>
      )}
    </div>
  );
}
