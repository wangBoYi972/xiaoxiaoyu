import api, { type SkillItem } from '../../../api';
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { Button, Dropdown, Image, Popover, Slider, Switch, Typography, Tooltip, message } from 'antd';
import {
  SendOutlined,
  PauseCircleOutlined,
  PictureOutlined,
  SettingOutlined,
  CodeOutlined,
  RocketOutlined,
  CloseOutlined,
  DownOutlined,
  FileDoneOutlined,
} from '@ant-design/icons';
import { useChatStore, ImageAttachment } from '../../stores/chat-store';
import { useModelStore } from '../../stores/model-store';
import { useConversationStore } from '../../stores/conversation-store';
import { useWorkspaceStore, tabId, type Tab } from '../../stores/workspace-store';
import { useRunnerStore } from '../../stores/runner-store';
import { readEditorSelection } from '../../editor/editor-registry';
import type { FileNode } from '../../stores/workspace-store';
import { handleToolCall, handleToolResult, subscribeAgentConfirm, appendTextDelta, appendThinkingDelta } from '../../agent-bridge';
import { buildConversationMarkdown, exportFileName } from './export-conversation';

// Node 20+/Chromium 原生 UUID（替代 uuid 包，规避 GHSA-w5hq-g745-h8pq）
const uuidv4 = (): string => crypto.randomUUID();

function flattenFiles(nodes: FileNode[] = [], acc: string[] = []): string[] {
  for (const node of nodes) {
    if (node.type === 'file') acc.push(node.path);
    else if (node.children) flattenFiles(node.children, acc);
  }
  return acc;
}

const { Text } = Typography;

/** 仅在桌面端才有内置工具与工作区沙箱 */
const isElectron = !!(window as any).electronAPI;

const FALLBACK_SKILLS: SkillItem[] = [
  { id: 'coder', name: '代码大师', description: '编程、调试、架构设计、代码审查', icon: '💻', category: 'coding', systemPrompt: '你是一位资深软件工程师。请先分析需求和风险，再给出可运行、可验证的实现建议；代码使用清晰的英文标识符和必要注释。', version: '1.0' },
  { id: 'general', name: '通用助手', description: '多领域智能问答', icon: '🤖', category: 'utility', systemPrompt: '你是一位可靠的通用助手。请准确理解用户目标，给出清晰、可执行且符合事实的回答。', version: '1.0' },
  { id: 'writer', name: '文案策划', description: '营销文案、品牌策划、创意写作', icon: '✍️', category: 'writing', systemPrompt: '你是一位资深文案策划。请根据目标受众、场景和品牌调性输出有感染力、可直接使用的中文文案。', version: '1.0' },
  { id: 'analyst', name: '数据分析', description: '数据解读、可视化建议、报告生成', icon: '📊', category: 'analysis', systemPrompt: '你是一位资深数据分析师。请明确分析口径和假设，提炼可验证的洞见，并提出合适的可视化与下一步建议。', version: '1.0' },
  { id: 'translator', name: '翻译专家', description: '中英日韩多语种精准翻译', icon: '🌐', category: 'writing', systemPrompt: '你是一位专业翻译。请准确、流畅地翻译，保留原文含义、语气、格式和专有名词；必要时简要说明歧义。', version: '1.0' },
  { id: 'creative', name: '创意灵感', description: '头脑风暴、故事创作、创新思维', icon: '💡', category: 'creative', systemPrompt: '你是一位创意顾问。请从多个不同角度提出具体、新颖且可落地的创意，并说明各方案适用的场景。', version: '1.0' },
];

/** Slash 快捷命令：输入 / 开头时在输入框上方弹出，Enter 或点击直接执行（不会发给模型） */
const SLASH_COMMANDS: Array<{ cmd: string; desc: string }> = [
  { cmd: '/clear', desc: '删除并清空当前会话的全部消息' },
  { cmd: '/new', desc: '开启新会话（发送首条消息时自动创建）' },
  { cmd: '/export', desc: '导出当前会话为 Markdown 文件' },
  { cmd: '/help', desc: '查看可用命令' },
];

export function InputArea({ onFirstSend }: { onFirstSend?: (text: string) => Promise<string | undefined> }) {
  const [input, setInput] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [temperature, setTemperature] = useState(0.7);
  const [showParams, setShowParams] = useState(false);
  const [agentMode, setAgentMode] = useState(true);
  /** 计划模式：先只读调研并提交 plan，用户批准后才解锁写操作 */
  const [planMode, setPlanMode] = useState(false);
  const [masterOpen, setMasterOpen] = useState(false);
  const [skills, setSkills] = useState<SkillItem[]>(FALLBACK_SKILLS);
  const [selectedSkillId, setSelectedSkillId] = useState('coder');
  const [checkpointId, setCheckpointId] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [mentions, setMentions] = useState<string[]>([]);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const workspace = useWorkspaceStore((s) => s.workspace);
  const { messages, isStreaming, conversationId, addMessage, appendToLastMessage, appendThinking, setStreaming, setConversationId, setError } = useChatStore();
  const { activeProviderId, activeModelId } = useModelStore();
  const { createConversation } = useConversationStore();
  const selectedSkill = skills.find((skill) => skill.id === selectedSkillId) || skills[0] || FALLBACK_SKILLS[0];

  useEffect(() => {
    let alive = true;
    api.listSkills().then((items) => {
      if (!alive || !Array.isArray(items) || items.length === 0) return;
      setSkills(items);
      if (!items.some((skill) => skill.id === selectedSkillId)) setSelectedSkillId(items[0].id);
    }).catch(() => {});
    return () => { alive = false; };
  }, [selectedSkillId]);

  useEffect(() => {
    if (!workspace || !window.electronAPI?.latestCheckpoint) return;
    window.electronAPI.latestCheckpoint(workspace.path).then((latest) => {
      if (latest?.id && latest.files?.length) setCheckpointId(latest.id);
    }).catch(() => {});
  }, [workspace?.path]);

  useEffect(() => {
    const off = window.electronAPI?.onAgentCheckpoint?.((payload) => {
      setCheckpointId(payload.files && payload.files.length > 0 ? payload.id : null);
    });
    return () => off?.();
  }, []);

  const handleFileSelect = async () => {
    const files = await api.openFileDialog({ filters: [{ name: '图片', extensions: ['png','jpg','jpeg','gif','webp','bmp'] }] });
    if (!files.length) return;
    const imgs: ImageAttachment[] = [];
    for (const fp of files) {
      try {
        const fd = await api.readFile(fp);
        if (fd.mimeType.startsWith('image/')) imgs.push({ data: fd.data, mimeType: fd.mimeType, name: fd.name });
      } catch {}
    }
    setImages((p) => [...p, ...imgs]);
  };

  /** Ctrl+V 粘贴剪贴板截图：有图片项时拦截粘贴事件，转为 base64 附件 */
  const handlePasteImage = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgItem = Array.from(items).find((it) => it.type.startsWith('image/'));
    if (!imgItem) return; // 纯文本粘贴走默认行为
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    const data = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.readAsDataURL(file);
    });
    if (!data) return;
    setImages((p) => [...p, { data, mimeType: imgItem.type, name: file.name || `截图.${imgItem.type.split('/')[1] || 'png'}` }]);
    void message.success('已添加剪贴板图片');
  };

  const restoreRegenerate = (assistantMsgId: string) => {
    const backup = useChatStore.getState().clearRegenerateBackup();
    if (!backup?.length) return;
    useChatStore.setState((state) => ({
      messages: [...state.messages.filter((message) => message.id !== assistantMsgId), ...backup],
    }));
  };

  /** 执行 slash 命令；返回 true 表示已处理（不再发给模型） */
  const runSlashCommand = useCallback(async (raw: string): Promise<boolean> => {
    const cmd = raw.split(/\s+/)[0].toLowerCase();
    const store = useChatStore.getState();
    switch (cmd) {
      case '/clear': {
        // 真删：逐条删除数据库里的消息（失败静默），再清空内存视图
        const ids = store.messages.map((m) => m.id);
        await Promise.allSettled(ids.map((id) => api.deleteMessage(id).catch(() => {})));
        store.clearMessages();
        void message.success('已清空当前会话的全部消息');
        return true;
      }
      case '/new': {
        store.clearMessages();
        store.setConversationId(null);
        void message.success('已开启新会话');
        return true;
      }
      case '/export': {
        const msgs = useChatStore.getState().messages;
        if (!msgs.length) { void message.info('当前会话还没有内容'); return true; }
        const conv = useConversationStore.getState().conversations.find((c) => c.id === store.conversationId);
        const title = conv?.title || '对话';
        const md = buildConversationMarkdown(title, msgs);
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = exportFileName(title);
        a.click();
        URL.revokeObjectURL(url);
        void message.success('已导出 Markdown');
        return true;
      }
      case '/help': {
        store.addMessage({
          id: uuidv4(),
          role: 'system',
          content: `可用命令：\n${SLASH_COMMANDS.map((c) => `${c.cmd} — ${c.desc}`).join('\n')}`,
          createdAt: Math.floor(Date.now() / 1000),
        });
        return true;
      }
      default:
        return false;
    }
  }, []);

  /** 发起一次聊天请求（用于手动输入、快捷启动项目等） */
  const sendText = useCallback(async (text: string, mode?: 'reuse') => {
    const reuse = mode === 'reuse';
    const currentMessages = reuse ? useChatStore.getState().messages : messages;
    if (isStreaming) return;
    if (!reuse && !text.trim() && !images.length) return;
    if (reuse && currentMessages[currentMessages.length - 1]?.role !== 'user') return;

    // slash 命令：/ 开头的已知命令本地执行，不进入对话流
    if (!reuse && text.trim().startsWith('/')) {
      const handled = await runSlashCommand(text.trim());
      if (handled) { setInput(''); return; }
    }

    let finalText = text.trim() || '请描述这张图片';
    if (mentions.length && window.electronAPI?.file?.readText) {
      const blocks: string[] = [];
      for (const filePath of mentions) {
        try {
          const content = await window.electronAPI.file.readText(filePath);
          const body = content?.content || '';
          blocks.push(`文件 ${filePath}:\n${String(body).slice(0, 8000)}`);
        } catch { /* 引用失败不阻断发送 */ }
      }
      if (blocks.length) finalText = `${finalText}\n\n---\n引用\n${blocks.join('\n\n')}`;
    }

    let msgContent: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    if (images.length > 0) {
      msgContent = [{ type: 'text', text: finalText }, ...images.map((img) => ({ type: 'image_url' as const, image_url: { url: `data:${img.mimeType};base64,${img.data}` } }))];
    } else {
      msgContent = finalText;
    }

    if (!reuse) {
      addMessage({ id: uuidv4(), role: 'user', content: finalText, images: images.length > 0 ? [...images] : undefined, createdAt: Math.floor(Date.now() / 1000) });
      setInput('');
      setImages([]);
      setMentions([]);
    }
    setCanResume(false);
    const assistantMsgId = uuidv4();
    addMessage({ id: assistantMsgId, role: 'assistant', content: '', isStreaming: true, createdAt: Math.floor(Date.now() / 1000) });
    setStreaming(true);

    let convId = conversationId || null;
    if (!convId && onFirstSend) {
      const newId = await onFirstSend(finalText);
      if (newId) { convId = newId; setConversationId(newId); }
    }
    if (!convId) {
      const c = await createConversation(finalText.slice(0, 50), activeModelId, activeProviderId, useWorkspaceStore.getState().workspace?.path);
      convId = c.id;
      setConversationId(convId);
    }

    const msgHistory = reuse
      ? currentMessages.map((m) => ({ role: m.role, content: m.content }))
      : [
        ...currentMessages.map((m) => {
          if (m.images?.length) return { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((img: ImageAttachment) => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } }))] };
          return { role: m.role, content: m.content };
        }),
        { role: 'user' as const, content: msgContent },
      ];

    let cleanup: (() => void) | null = null;
    let unsubscribeConfirm: (() => void) | null = null;
    const cleanupAll = () => {
      cleanup?.(); cleanup = null;
      unsubscribeConfirm?.(); unsubscribeConfirm = null;
    };

    try {
      let pendingText = '';
      let pendingThinking = '';
      let rafId: number | null = null;
      let isDone = false;

      const flushPending = () => {
        rafId = null;
        if (pendingText) { appendToLastMessage(pendingText); appendTextDelta(assistantMsgId, pendingText); pendingText = ''; }
        if (pendingThinking) { appendThinking(pendingThinking); appendThinkingDelta(assistantMsgId, pendingThinking); pendingThinking = ''; }
        if (isDone) { setStreaming(false); cleanupAll(); }
      };

      cleanup = api.onStreamChunk((chunk) => {
        if (useChatStore.getState().conversationId !== convId) {
          pendingText = '';
          pendingThinking = '';
          if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
          cleanupAll();
          api.stopGeneration();
          return;
        }
        if (chunk.type === 'text-delta' && chunk.textDelta) {
          pendingText += chunk.textDelta;
        } else if (chunk.type === 'thinking-delta' && chunk.thinkingDelta) {
          pendingThinking += chunk.thinkingDelta;
        } else if (chunk.type === 'tool-call' && chunk.toolCall) {
          handleToolCall(assistantMsgId, chunk.toolCall);
        } else if (chunk.type === 'tool-result' && chunk.toolResult) {
          handleToolResult(assistantMsgId, chunk.toolResult);
        } else if (chunk.type === 'error' && chunk.error) {
          isDone = true;
          setCanResume(true);
          if (reuse) restoreRegenerate(assistantMsgId);
          if (rafId !== null) { cancelAnimationFrame(rafId); }
          flushPending();
          setError(chunk.error.message);
          return;
        } else if (chunk.type === 'done') {
          isDone = true;
          if (chunk.doneReason === 'error') {
            setCanResume(true);
            if (reuse) restoreRegenerate(assistantMsgId);
          } else if (reuse) {
            const backup = useChatStore.getState().clearRegenerateBackup();
            for (const message of backup || []) {
              api.deleteMessage(message.id).catch(() => {});
            }
          }
        } else {
          return;
        }
        if (rafId === null) {
          rafId = requestAnimationFrame(flushPending);
        }
      });

      unsubscribeConfirm = subscribeAgentConfirm();

      const workspacePath = useWorkspaceStore.getState().workspace?.path;
      const inAgentWindow = window.location.hash.includes('/agent');
      // 未打开项目也允许 Agent：主进程会把沙箱根回退到用户主目录（桌面/下载/文档都在其下）
      // Agent 不再和「代码大师」技能绑定：开关开着就一直可用（任何技能下模型都能用工具干活）
      const effectiveAgentMode = (inAgentWindow || agentMode) && !!activeModelId && !!isElectron;


      await api.sendChatMessage({
        providerId: activeProviderId,
        modelId: activeModelId,
        messages: msgHistory,
        temperature,
        systemPrompt: selectedSkill.systemPrompt || undefined,
        maxTokens: 4096,
        conversationId: convId,
        skipUserPersist: reuse,
        agentMode: effectiveAgentMode,
        planMode: effectiveAgentMode && planMode,
        workspacePath: effectiveAgentMode ? workspacePath : undefined,
      });
      cleanupAll();
    } catch (err: any) {
      if (reuse) restoreRegenerate(assistantMsgId);
      setError(err.message || '发送失败');
      setStreaming(false);
      cleanupAll();
    }
  }, [input, images, isStreaming, messages, conversationId, activeProviderId, activeModelId, temperature, onFirstSend, agentMode, planMode, selectedSkill, runSlashCommand]);

  const handleSend = useCallback(() => {
    sendText(input);
  }, [sendText, input]);

  const regenerateTick = useChatStore((s) => s.regenerateTick);
  const seenRegenerate = useRef(0);
  useEffect(() => {
    if (!regenerateTick || regenerateTick === seenRegenerate.current) return;
    seenRegenerate.current = regenerateTick;
    void sendText('', 'reuse');
  }, [regenerateTick, sendText]);

  /** 打开（或复用）「运行」终端标签，不自动启动 */
  const openRunPanel = useCallback(() => {
    const ws = useWorkspaceStore.getState();
    const existing = ws.tabs.find((t) => t.type === 'terminal');
    if (existing) {
      ws.setActiveTab(existing.id);
    } else {
      const termTab: Tab = { id: tabId(), type: 'terminal', title: '运行', icon: 'rocket' };
      ws.addTab(termTab);
    }
  }, []);

  /** 点击「启动项目」—— 打开终端标签并探测候选命令，执行由用户在面板中确认。 */
  const handleLaunchProject = async () => {
    const electron = (window as any).electronAPI;
    if (!electron?.runner?.detect) return; // 浏览器预览没有启动能力

    openRunPanel();

    // 只探测项目类型与候选命令，绝不自动执行第一条命令。
    await useRunnerStore.getState().detectProject();
  };

  /** 打开工作区（代码大师未激活时点击） */
  const openWorkspace = useCallback(async () => {
    try {
      const api = (window as any).electronAPI;
      if (!api?.workspace?.open) return;
      const result = await api.workspace.open();
      if (result.success && result.workspace) {
        useWorkspaceStore.getState().setWorkspace(result.workspace);
        setAgentMode(false);
      }
    } catch {}
  }, []);

  const isMobile = window.innerWidth < 768;

  const canLaunch = isElectron && !!workspace;

  /* ---- IDE 风格快捷键（仅桌面端生效）----
   * Ctrl+I  开/关 代码大师（Agent 模式）
   * Ctrl+O  选择项目目录（开启代码大师）
   * Ctrl+`  打开/聚焦 运行面板
   * Esc     停止生成（输入框为空时） */
  useEffect(() => {
    if (!isElectron) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'i' || e.key === 'I')) {
        e.preventDefault();
        setMasterOpen(true);
      } else if (mod && (e.key === 'o' || e.key === 'O')) {
        e.preventDefault();
        openWorkspace();
      } else if (mod && e.code === 'Backquote') {
        e.preventDefault();
        openRunPanel();
      } else if (e.key === 'Escape' && isStreaming) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        const typing = tag === 'TEXTAREA' || tag === 'INPUT';
        if (!typing) {
          api.stopGeneration();
          setStreaming(false);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isElectron, workspace, isStreaming, openWorkspace, openRunPanel]);

  const [remoteMentions, setRemoteMentions] = useState<Array<{ kind: 'file' | 'symbol'; path: string; line?: number; label: string }>>([]);
  const mentionQuery = input.match(/@([\w./\\-]*)$/)?.[1] ?? null;
  // 键盘导航：弹层打开时 ↑↓ 移动高亮、Enter 选中而不是发送、Esc 关闭
  const mentionHits = workspace && mentionQuery !== null
    ? (remoteMentions.length > 0
      ? remoteMentions
      : flattenFiles(workspace.fileTree)
        .filter((filePath) => filePath.toLowerCase().includes(mentionQuery.toLowerCase()))
        .slice(0, 8)
        .map((filePath) => ({ kind: 'file' as const, path: filePath, label: filePath })))
    : [];
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionOpen = mentionHits.length > 0;
  useEffect(() => { setMentionIndex(0); }, [mentionQuery, remoteMentions.length]);

  /* ---- Slash 命令菜单：输入以 / 开头且不是 @ 提及时弹出 ---- */
  const [slashIndex, setSlashIndex] = useState(0);
  const slashQuery = input.startsWith('/') && !input.includes(' ') ? input.slice(1).toLowerCase() : null;
  const slashHits = slashQuery !== null
    ? SLASH_COMMANDS.filter((c) => c.cmd.slice(1).startsWith(slashQuery) || c.desc.includes(slashQuery))
    : [];
  const slashOpen = slashHits.length > 0 && !mentionOpen && !isStreaming;
  useEffect(() => { setSlashIndex(0); }, [slashQuery]);
  const pickSlash = useCallback((command: string) => {
    setInput('');
    void runSlashCommand(command);
    textAreaRef.current?.focus();
  }, [runSlashCommand]);

  // 空状态建议点击 / 右键「发送给 Agent」 → 回填输入框或追加文件提及
  // detail 可以是纯文本，也可以是 { text?, mention? }（mention 进 @ 提及列表，发送时自动读文件注入）
  useEffect(() => {
    const onPrefill = (e: Event) => {
      const detail = (e as CustomEvent<string | { text?: string; mention?: string }>).detail;
      if (typeof detail === 'string') {
        if (!detail) return;
        setInput((prev) => (prev ? `${prev}\n${detail}` : detail));
        textAreaRef.current?.focus();
        return;
      }
      const mention = typeof detail === 'object' && detail ? detail.mention : undefined;
      const text = typeof detail === 'object' && detail ? detail.text : undefined;
      if (mention) {
        setMentions((prev) => (prev.includes(mention) ? prev : [...prev, mention]));
      }
      if (text) {
        setInput((prev) => (prev ? `${prev}\n${text}` : text));
      }
      textAreaRef.current?.focus();
    };
    window.addEventListener('chat:prefill', onPrefill);
    return () => window.removeEventListener('chat:prefill', onPrefill);
  }, []);

  const pickMention = useCallback((hit: { kind: 'file' | 'symbol'; path: string; label: string }) => {
    setMentions((prev) => prev.includes(hit.path) ? prev : [...prev, hit.path]);
    setInput((prev) => prev.replace(/@[\w./\\-]*$/, `@${hit.label} `));
    textAreaRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!workspace || !mentionQuery || mentionQuery.length < 1 || !window.electronAPI?.searchMentions) {
      setRemoteMentions([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      window.electronAPI.searchMentions(workspace.path, mentionQuery).then((result) => {
        if (alive && result?.success) setRemoteMentions(result.hits || []);
      }).catch(() => {});
    }, 180);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [workspace, mentionQuery]);

  return (
    <div style={{ width: '100%' }}>
      {/* 图片预览 */}
      {images.length > 0 && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          {images.map((img, i) => (
            <div key={i} style={{ position: 'relative' }}>
              <Image
                src={`data:${img.mimeType};base64,${img.data}`}
                width={56}
                height={56}
                style={{ borderRadius: 10, objectFit: 'cover' }}
                preview={{ mask: '' }}
              />
              <Button
                type="text"
                size="small"
                danger
                icon={<CloseOutlined />}
                onClick={() => setImages((p) => p.filter((_, j) => j !== i))}
                style={{
                  position: 'absolute',
                  top: -8,
                  right: -8,
                  borderRadius: '50%',
                  width: 18,
                  height: 18,
                  minWidth: 18,
                  fontSize: 10,
                  background: 'var(--g-panel-strong)',
                  border: '1px solid var(--g-stroke)',
                }}
              />
            </div>
          ))}
        </div>
      )}

      {/* 玻璃输入容器 */}
      <div className="composer">
        {slashOpen && (
          <div className="slash-menu g-scroll">
            {slashHits.map((c, i) => (
              <button
                key={c.cmd}
                type="button"
                className={`slash-item${i === slashIndex ? ' active' : ''}`}
                onMouseEnter={() => setSlashIndex(i)}
                onClick={() => pickSlash(c.cmd)}
              >
                <span className="slash-cmd">{c.cmd}</span>
                <span className="slash-desc">{c.desc}</span>
              </button>
            ))}
          </div>
        )}
        {mentionOpen && (
          <div className="g-scroll" style={{ maxHeight: 180, overflow: 'auto', padding: '6px 8px' }}>
            {mentionHits.map((hit, i) => (
              <button
                key={`${hit.kind}:${hit.label}`}
                type="button"
                className={`g-chip${i === mentionIndex ? ' primary' : ''}`}
                style={{ display: 'block', marginBottom: 4 }}
                onMouseEnter={() => setMentionIndex(i)}
                onClick={() => pickMention(hit)}
              >{hit.kind === 'symbol' ? '符号 ' : '文件 '}{hit.label}</button>
            ))}
          </div>
        )}
        <textarea
          ref={textAreaRef}
          className="composer-input g-scroll"
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            const el = e.target as HTMLTextAreaElement;
            el.style.height = 'auto';
            el.style.height = Math.min(el.scrollHeight, 220) + 'px';
          }}
          onPaste={handlePasteImage}
          onKeyDown={(e) => {
            if (slashOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSlashIndex((i) => (i + 1) % slashHits.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSlashIndex((i) => (i - 1 + slashHits.length) % slashHits.length);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                pickSlash(slashHits[slashIndex].cmd);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setInput('');
                return;
              }
            }
            if (mentionOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionHits.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionHits.length) % mentionHits.length);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                pickMention(mentionHits[mentionIndex]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                // 在 @ 后面补个空格让弹层关闭
                setInput((prev) => prev.replace(/@[\w./\\-]*$/, (m) => `${m} `));
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSend();
            }
          }}
          placeholder={
            images.length > 0 ? '描述图片… (Enter 发送)' : '给小小榆下达任务… (Enter 发送, Shift+Enter 换行)'
          }
          rows={1}
          disabled={isStreaming}
        />

        {/* 底部工具条 */}
        <div className="composer-bar">
          <button className="g-icon-btn" onClick={handleFileSelect} title="上传图片">
            <PictureOutlined />
          </button>
          <button
            className="g-icon-btn"
            title="把编辑器里选中的代码加进这条消息"
            onClick={() => {
              const selection = readEditorSelection();
              if (!selection) return;
              setInput((prev) => `${prev}${prev ? '\n' : ''}选中代码 ${selection.path}:\n${selection.text}\n`);
            }}
          >
            <CodeOutlined />
          </button>
          {checkpointId && (
            <button
              className="g-chip"
              title="撤销本轮 Agent 已写入的文件"
              onClick={async () => {
                const result = await api.undoCheckpoint(checkpointId);
                if (result?.success) {
                  message.success(`已撤销 ${result.restored?.length || 0} 个文件`);
                  setCheckpointId(null);
                } else {
                  message.warning(result?.error || '没有可撤销的改动');
                }
              }}
            >撤销本轮</button>
          )}
          {canResume && !isStreaming && (
            <button className="g-chip" onClick={() => sendText('上一次回复中断了，请从断点继续完成，不要重复已经给出的内容。')}>继续</button>
          )}

          {/* 计划模式：Agent 先只读调研并提交计划，批准后才执行 */}
          {agentMode && (
            <Tooltip title={planMode ? '计划模式已开启：Agent 先只读调研并提交计划，你批准后才开始执行' : '开启计划模式：先让 Agent 调研出方案，批准后再动手，防止上来就乱改'}>
              <button
                className={`g-chip composer-mode-chip${planMode ? ' active' : ''}`}
                onClick={() => setPlanMode((v) => !v)}
                title="计划模式"
              >
                <FileDoneOutlined />
                <span>计划</span>
              </button>
            </Tooltip>
          )}

          {/* 代码大师 / Agent 模式：IDE 风格下拉菜单 */}
          <Dropdown
            trigger={['click']}
            open={masterOpen}
            onOpenChange={setMasterOpen}
            overlayClassName="master-skills-dropdown"
            overlayStyle={{ minWidth: 248 }}
            menu={{
              items: skills.map((skill) => ({
                key: skill.id,
                label: (
                  <div className="master-skill-item">
                    <span className="master-skill-icon">{skill.icon}</span>
                    <span className="master-skill-copy">
                      <span className="master-skill-name">{skill.name}</span>
                      <span className="master-skill-desc">{skill.description}</span>
                    </span>
                    {selectedSkillId === skill.id && <span className="master-skill-check">✓</span>}
                  </div>
                ),
              })),
              selectable: false,
              onClick: ({ key, domEvent }) => {
                domEvent.stopPropagation();
                setMasterOpen(false);
                const skill = skills.find((item) => item.id === key);
                if (skill) {
                  setSelectedSkillId(skill.id);
                }
              },
            }}
            dropdownRender={(menu) => (
              <div className="master-menu">
                <div className="master-menu-title"><CodeOutlined /> 选择技能</div>
                {menu}
                {(
                  <div className="master-menu-agent-toggle" onClick={(event) => event.stopPropagation()}>
                    <span>代码协作（Agent 工具）</span>
                    <Switch size="small" checked={agentMode} onChange={setAgentMode} />
                  </div>
                )}
                <div className="master-menu-footer">
                  {workspace ? (
                    <>
                      <span className="master-menu-dot on" />
                      <span className="master-menu-path" title={workspace.path}>{workspace.name || workspace.path}</span>
                    </>
                  ) : (
                    <span className="master-menu-path muted" title="未打开项目时，Agent 以你的用户主目录为根（可操作桌面、下载、文档等），写文件会弹确认">未打开项目 · 将以用户目录为根</span>
                  )}
                  <span className={`master-menu-state ${agentMode ? 'on' : ''}`}>
                    {selectedSkill.name}
                  </span>
                </div>
              </div>
            )}
          >
            <button
              className={`g-chip composer-mode-chip has-caret ${agentMode ? 'active' : ''}`}
              title="代码大师菜单"
            >
              <CodeOutlined />
              <span>{selectedSkill.name}</span>
              {<span className={`chip-state-dot ${agentMode ? 'on' : ''}`} />}
              <DownOutlined className="chip-caret" />
            </button>
          </Dropdown>

          {/* 启动项目：桌面端且已选择工作区时显示 */}
          {canLaunch && (
            <Tooltip title="打开运行面板并启动项目（支持 Maven / Gradle / Node / Python / Go / 静态站点）">
              <button
                className="g-chip composer-mode-chip launch"
                onClick={handleLaunchProject}
                title="启动项目"
              >
                <RocketOutlined />
                <span>启动项目</span>
              </button>
            </Tooltip>
          )}

          {/* 温度参数 */}
          <Popover
            open={showParams}
            onOpenChange={setShowParams}
            trigger="click"
            overlayClassName="temperature-popover"
            placement="topRight"
            content={
              <div className="temperature-card">
                <div className="temperature-card-title">
                  <span>温度</span>
                  <strong>{temperature.toFixed(1)}</strong>
                </div>
                <Slider
                  className="temperature-slider"
                  min={0}
                  max={2}
                  step={0.1}
                  value={temperature}
                  onChange={setTemperature}
                  tooltip={{ formatter: (value) => value === undefined ? '' : value.toFixed(1) }}
                />
                <div className="temperature-labels">
                  <span>精确</span>
                  <span>平衡</span>
                  <span>创意</span>
                </div>
              </div>
            }
          >
            <button className="g-icon-btn" title="参数">
              <SettingOutlined />
            </button>
          </Popover>

          <div style={{ flex: 1 }} />

          {/* 发送 / 停止 */}
          {isStreaming ? (
            <button
              className="g-send stop"
              title="停止生成"
              onClick={() => {
                api.stopGeneration();
                setStreaming(false);
                setCanResume(true);
              }}
            >
              <PauseCircleOutlined />
            </button>
          ) : (
            <button
              className="g-send"
              title="发送"
              onClick={handleSend}
              disabled={!(input.trim() || images.length)}
            >
              <SendOutlined />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
