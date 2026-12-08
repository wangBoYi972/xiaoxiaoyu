import React, { useState } from 'react';
import { CheckOutlined, CopyOutlined, EditOutlined, AlignLeftOutlined, ReloadOutlined } from '@ant-design/icons';
import { MarkdownRenderer } from './MarkdownRenderer';
import ThinkingBlock from './ThinkingBlock';
import ToolCallBlock, { type ToolCallInfo } from './ToolCallBlock';
import ToolGroupBlock from './ToolGroupBlock';
import PermissionCard, { type PermissionRequest } from './PermissionCard';
import { useChatStore } from '../../stores/chat-store';

/**
 * 消息气泡 — 玻璃质感
 * 一条 assistant 消息内可能有：思考块 → 文本 → 工具调用块（交错）
 * 所以这里按「内容片段」顺序渲染，而不是把工具调用当纯文本。
 */

export interface MessageSegment {
  kind: 'text' | 'thinking' | 'tool';
  text?: string;
  toolCallId?: string;
}

export interface ChatMessageView {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  /** 有序内容片段（有则优先按它渲染） */
  segments?: MessageSegment[];
  toolCalls?: Record<string, ToolCallInfo>;
  permission?: PermissionRequest;
  /** 用户随消息发送的图片（base64，无 mimeType 时默认 png） */
  images?: Array<{ data: string; mimeType?: string; name?: string }>;
  /** 请求失败（与 errorMessage 一起，渲染成错误占位而不是空气泡） */
  isError?: boolean;
  errorMessage?: string;
  /** 该消息消耗的 token（助手消息落库时写 usage 汇总） */
  tokenCount?: number;
  createdAt?: number;
  streaming?: boolean;
  /** 是否是消息流最后一条（耗时/速率只显示在它上面） */
  isLast?: boolean;
  /** 会话内搜索当前命中（高亮整条消息） */
  isSearchHit?: boolean;
}

interface Props {
  message: ChatMessageView;
  onCopy?: (text: string) => void;
  onRegenerate?: () => void;
  /** 编辑这条用户消息并重发（上层负责截断与回填输入框） */
  onEdit?: (text: string) => void;
  onPermissionRespond?: (id: string, d: 'allow' | 'deny', always?: boolean) => void;
}

const fmtTime = (ts?: number) => {
  if (!ts) return '';
  // chat-store 与 chat.ipc 存的都是秒级时间戳（Math.floor(Date.now()/1000)）
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  // 跨天的历史消息带上日期，长会话里能看出时间线
  if (sameDay) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
};

/* ---------- 工具卡片降噪 ----------
   有副作用的工具（写文件 / 跑命令 / 子代理）单独展示卡片；
   其余只读、元信息类调用（Read / List / git_status / todo_write…）
   连续出现时收进一行「后台操作」摘要，让自然语言回复当主角。 */
const NOTABLE_TOOLS = new Set([
  'write_file', 'edit_file', 'apply_patch',
  'run_command', 'start_process', 'kill_process',
  'task', 'install_skill',
]);

const isQuietCall = (call: ToolCallInfo) =>
  !NOTABLE_TOOLS.has(call.name)
  && call.status !== 'error'
  && call.status !== 'running'
  && call.status !== 'pending';

/** 渲染一段连续的工具调用：安静的归并成组，重要的单独成卡（保持原顺序） */
function renderToolRun(calls: ToolCallInfo[]): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let quiet: ToolCallInfo[] = [];
  const flush = (key: string) => {
    if (quiet.length > 0) {
      out.push(<ToolGroupBlock key={key} calls={quiet} />);
      quiet = [];
    }
  };
  calls.forEach((c, i) => {
    if (isQuietCall(c)) {
      quiet.push(c);
      return;
    }
    flush(`g${i}`);
    out.push(<ToolCallBlock key={c.id} call={c} />);
  });
  flush('gend');
  return out;
}

const MessageBubble: React.FC<Props> = ({ message, onCopy, onRegenerate, onEdit, onPermissionRespond }) => {
  const [copied, setCopied] = useState(false);
  const isUser = message.role === 'user';
  // 超长回复折叠：正文超过 LONG_LIMIT 字默认收起（流式中不折叠，完成后才生效）
  const LONG_LIMIT = 12000;
  const [longCollapsed, setLongCollapsed] = useState(
    () => !isUser && !message.streaming && (message.content?.length || 0) > LONG_LIMIT
  );
  // 流式结束瞬间内容超限但之前没折叠（如刚完成的回复）→ 保持展开不打断阅读
  // 本轮流式耗时/速率：只挂在最后一条助手消息上，结束后结算（runMs 有值才显示）
  const lastRunMs = useChatStore((s) => s.lastRunMs);
  const runMs = (!isUser && message.isLast && !message.streaming && lastRunMs) ? lastRunMs : null;
  // 速率：本条助手消息的 tokenCount / 耗时
  const tps = runMs && message.tokenCount
    ? (message.tokenCount / (runMs / 1000)).toFixed(1)
    : null;

  /** 引用回复：把消息折叠成 Markdown 引用块追加进输入框 */
  const handleQuote = () => {
    const lines = (message.content || '').split('\n');
    const body = lines.length > 6
      ? [...lines.slice(0, 6).map((l) => `> ${l}`), '> …'].join('\n')
      : lines.map((l) => `> ${l}`).join('\n');
    window.dispatchEvent(new CustomEvent('chat:prefill', { detail: { text: `${body}\n\n` } }));
  };

  const handleCopy = async () => {
    const t = message.content || '';
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(t);
      } else {
        // file:// 下 navigator.clipboard 可能不存在，退回 execCommand
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 复制失败不打断阅读，但也不显示"已复制"
    }
    onCopy?.(t);
  };

  /* ---------- 渲染一组内容片段 ---------- */
  const renderBody = () => {
    const segs = message.segments;
    if (segs && segs.length > 0) {
      const out: React.ReactNode[] = [];
      let toolRun: ToolCallInfo[] = [];
      const flushTools = (i: number) => {
        if (toolRun.length > 0) {
          out.push(...renderToolRun(toolRun).map((node, k) =>
            // 套一层带外层序号的 key，避免与相邻片段 key 冲突
            React.cloneElement(node as React.ReactElement, { key: `s${i}-${k}` })
          ));
          toolRun = [];
        }
      };
      segs.forEach((s, i) => {
        if (s.kind === 'thinking') {
          flushTools(i);
          // 该思考片段是最后一个片段且仍在流式 → 还在思考中（计时/展开/脉冲）
          out.push(
            <ThinkingBlock
              key={i}
              content={s.text || ''}
              active={!!message.streaming && i === segs.length - 1}
            />
          );
          return;
        }
        if (s.kind === 'tool') {
          const call = s.toolCallId ? message.toolCalls?.[s.toolCallId] : undefined;
          if (call) toolRun.push(call);
          return;
        }
        flushTools(i);
        // 流式光标只挂在最后一个文本片段上，否则每个片段都带一个光标
        const isLastText = i === segs.length - 1;
        out.push(
          <div key={i} className="markdown-content">
            <MarkdownRenderer
              content={s.text || ''}
              isStreaming={!!message.streaming && isLastText}
            />
          </div>
        );
      });
      flushTools(segs.length);
      return out;
    }

    /* 无片段信息时回退到简单渲染 */
    const calls = Object.values(message.toolCalls ?? {});
    return (
      <>
        {message.thinking && (
          <ThinkingBlock content={message.thinking} active={!!message.streaming && !message.content} />
        )}
        {calls.length > 0 && renderToolRun(calls)}
        {!!message.content && (
          <div className="markdown-content">
            <MarkdownRenderer
              content={message.content}
              isStreaming={!!message.streaming}
            />
          </div>
        )}
      </>
    );
  };

  /* ---------- 空消息占位 ----------
     模型没返回文本、或请求失败只留下 errorMessage 时，
     不能渲染成空气泡（看起来像"内容被清空了"）。 */
  const isEmptyAssistant = !isUser
    && !message.content?.trim()
    && !message.thinking?.trim()
    && (!message.segments || message.segments.length === 0)
    && (!message.toolCalls || Object.keys(message.toolCalls).length === 0)
    && !message.permission;

  const renderEmptyHint = () => {
    if (message.streaming) {
      return (
        <div className="msg-empty-hint">
          <span className="tool-spin" /> 正在思考…
        </div>
      );
    }
    if (message.isError || message.errorMessage) {
      return <div className="msg-empty-hint is-error">请求失败：{message.errorMessage || '未知错误'}</div>;
    }
    return <div className="msg-empty-hint">（模型没有返回文本内容，可能是上游响应为空，可重试）</div>;
  };

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg-row ${isUser ? 'user' : 'assistant'} ${message.isSearchHit ? 'is-search-hit' : ''}`}
    >
      {/* 头像 */}
      <div className={`msg-avatar ${isUser ? 'user' : 'agent'}`}>
        {isUser ? '我' : <span className="dot" />}
      </div>

      {/* 正文 */}
      <div className="msg-col">
        <div className="msg-meta">
          <span>{isUser ? '我' : 'Agent'}</span>
          {!!message.createdAt && <span>{fmtTime(message.createdAt)}</span>}
          {runMs && <span title="本轮流式总耗时">· {(runMs / 1000).toFixed(1)}s</span>}
          {tps && <span title={`本条回复约 ${message.tokenCount} tokens`}>· {tps} tok/s</span>}
        </div>

        {!isUser ? (
          <div className={`msg-bubble agent ${isEmptyAssistant ? 'is-empty' : ''} ${longCollapsed ? 'is-long-collapsed' : ''}`}>
            {isEmptyAssistant ? renderEmptyHint() : renderBody()}
          </div>
        ) : (
          <div
            className="msg-bubble user"
            onDoubleClick={() => { if (onEdit && !message.streaming) onEdit(message.content); }}
            title={onEdit && !message.streaming ? '双击编辑并重发' : undefined}
          >
            {!!message.images?.length && (
              <div className="msg-img-grid" style={message.content ? { marginBottom: 8 } : undefined}>
                {message.images.map((img, i) => (
                  <img
                    key={i}
                    className="msg-img"
                    src={`data:${img.mimeType || 'image/png'};base64,${img.data}`}
                    alt={img.name || '图片'}
                    onClick={() => {
                      // 点击放大：新窗口预览（file:// 下 window.open 可用）
                      const w = window.open('', '_blank');
                      if (w) {
                        w.document.write(
                          `<img src="data:${img.mimeType || 'image/png'};base64,${img.data}" style="max-width:100vw;max-height:100vh;object-fit:contain;background:#111">`
                        );
                        w.document.title = img.name || '图片预览';
                      }
                    }}
                  />
                ))}
              </div>
            )}
            {!!message.content && <span style={{ whiteSpace: 'pre-wrap' }}>{message.content}</span>}
          </div>
        )}

        {/* 权限确认（附在 agent 消息末尾） */}
        {!isUser && message.permission && onPermissionRespond && (
          <PermissionCard request={message.permission} onRespond={onPermissionRespond} />
        )}

        {/* 超长回复展开/收起 */}
        {!isUser && (message.content?.length || 0) > LONG_LIMIT && !message.streaming && (
          <button className="msg-long-toggle" onClick={() => setLongCollapsed((v) => !v)}>
            {longCollapsed
              ? `展开长回复（共 ${(message.content.length / 1000).toFixed(1)}k 字）`
              : '收起长回复'}
          </button>
        )}

        {/* 操作条 */}
        <div className="msg-actions">
          <button className="msg-act" onClick={handleCopy} title="复制">
            {copied ? <CheckOutlined /> : <CopyOutlined />} {copied ? '已复制' : '复制'}
          </button>
          {!message.streaming && !!message.content && (
            <button className="msg-act" onClick={handleQuote} title="引用这条消息回复">
              <AlignLeftOutlined /> 引用
            </button>
          )}
          {isUser && onEdit && !message.streaming && (
            <button className="msg-act" onClick={() => onEdit(message.content)} title="编辑并重发（之后的消息会被撤回）">
              <EditOutlined /> 编辑
            </button>
          )}
          {!isUser && onRegenerate && (
            <button className="msg-act" onClick={onRegenerate} title="重新生成">
              <ReloadOutlined /> 重试
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default MessageBubble;
