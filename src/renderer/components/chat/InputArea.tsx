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
  PlusOutlined,
  PaperClipOutlined,
  FileSearchOutlined,
  ScissorOutlined,
  AppstoreOutlined,
  ApiOutlined,
  CrownOutlined,
  SafetyCertificateOutlined,
  PieChartOutlined,
} from '@ant-design/icons';
import { useChatStore, ImageAttachment } from '../../stores/chat-store';
import { useModelStore } from '../../stores/model-store';
import { useConversationStore } from '../../stores/conversation-store';
import { useWorkspaceStore, tabId, type Tab } from '../../stores/workspace-store';
import { useRunnerStore } from '../../stores/runner-store';
import { useSettingsStore } from '../../stores/settings-store';
import { readEditorSelection } from '../../editor/editor-registry';
import type { FileNode } from '../../stores/workspace-store';
import { handleToolCall, handleToolResult, subscribeAgentConfirm, appendTextDelta, appendThinkingDelta } from '../../agent-bridge';
import { buildConversationMarkdown, exportFileName } from './export-conversation';
import GitBranchSelector from './GitBranchSelector';
import ComposerModelPicker from './ComposerModelPicker';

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
  { cmd: '/compact', desc: '压缩历史：早期对话归档成摘要，省上下文' },
  { cmd: '/new', desc: '开启新会话（发送首条消息时自动创建）' },
  { cmd: '/export', desc: '导出当前会话为 Markdown 文件' },
  { cmd: '/help', desc: '查看可用命令' },
];

/* ---- 上下文用量（Agent 每轮迭代回报）---- */
interface ContextUsageInfo {
  usedTokens: number;
  contextWindow: number;
  breakdown: { system: number; tools: number; mcp: number; skills: number; messages: number };
  compacted: boolean;
  /** 主进程广播时带上归属会话，渲染层据此处处隔离，避免切会话串台 */
  conversationId?: string;
}
/** 分类颜色（数据编码用固定色，两种主题下都可读） */
const CTX_COLORS: Record<string, string> = {
  system: '#5b8ff9', tools: '#34c77b', messages: '#f6bd16', mcp: '#9270ca', skills: '#e8684a',
};
const CTX_LABELS: Array<[keyof ContextUsageInfo['breakdown'], string]> = [
  ['system', '系统提示词'],
  ['tools', '工具及子智能体'],
  ['messages', '对话消息'],
  ['mcp', '连接器及MCP'],
  ['skills', '技能'],
];
const fmtK = (n: number) => (n >= 100_000 ? `${Math.round(n / 1000)}K` : `${(n / 1000).toFixed(1)}K`);

export function InputArea({ onFirstSend }: { onFirstSend?: (text: string) => Promise<string | undefined> }) {
  const [input, setInput] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [temperature, setTemperature] = useState(0.7);
  const [showParams, setShowParams] = useState(false);
  const [agentMode, setAgentMode] = useState(true);
  /** 计划模式：先只读调研并提交 plan，用户批准后才解锁写操作 */
  const [planMode, setPlanMode] = useState(false);
  const [skills, setSkills] = useState<SkillItem[]>(FALLBACK_SKILLS);
  const [selectedSkillId, setSelectedSkillId] = useState('');
  const [checkpointId, setCheckpointId] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [mentions, setMentions] = useState<string[]>([]);
  /** 「允许完全访问」：映射主进程权限模式 full（免确认）↔ workspace-write（默认确认） */
  const [fullAccess, setFullAccess] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const workspace = useWorkspaceStore((s) => s.workspace);
  const { messages, isStreaming, conversationId, addMessage, appendToLastMessage, appendThinking, setStreaming, setConversationId, setError } = useChatStore();
  const { activeProviderId, activeModelId } = useModelStore();
  const { createConversation } = useConversationStore();
  const selectedSkill = skills.find((skill) => skill.id === selectedSkillId);

  /* 技能选择持久化：启动时读回上次选择，切换时写入（agent:selected_skill） */
  useEffect(() => {
    void window.electronAPI?.getSetting?.('agent:selected_skill').then((v) => {
      if (v) setSelectedSkillId(v);
    });
  }, []);
  const chooseSkill = (id: string) => {
    setSelectedSkillId(id);
    void window.electronAPI?.setSetting?.('agent:selected_skill', id);
  };

  /* ---- 草稿跟随会话（WorkBuddy 式）：每个会话的未发送输入互不覆盖 ---- */
  const draftMapRef = useRef<Map<string, string>>(new Map());
  const draftKey = conversationId || '__new__';
  // 输入变化时记录当前会话草稿
  useEffect(() => {
    draftMapRef.current.set(draftKey, input);
  }, [input, draftKey]);
  // 切换会话时恢复该会话的草稿（切走再切回，输入框内容还在）
  const lastDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    if (lastDraftKeyRef.current === draftKey) return;
    lastDraftKeyRef.current = draftKey;
    const draft = draftMapRef.current.get(draftKey) ?? '';
    setInput(draft);
    const el = textAreaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
    }
  }, [draftKey]);

  /* 切换会话：清掉上一个会话遗留的「待发送上下文」——图片附件、@ 引用文件、
     检查点、可续标志。避免把 A 会话选的文件/图片误发到 B 会话。
     上下文用量窗口已按会话隔离（见 ctxUsageMap），这里不重复处理。 */
  const lastConvForCleanupRef = useRef(conversationId);
  useEffect(() => {
    if (lastConvForCleanupRef.current === conversationId) return;
    lastConvForCleanupRef.current = conversationId;
    setImages([]);
    setMentions([]);
    setCheckpointId(null);
    setCanResume(false);
  }, [conversationId]);

  useEffect(() => {
    let alive = true;
    api.listSkills().then((items) => {
      if (!alive || !Array.isArray(items) || items.length === 0) return;
      setSkills(items);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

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

  // 权限模式：启动时读一次设置（与设置页 HooksSettings 共用同一个键）
  useEffect(() => {
    window.electronAPI?.getSetting?.('agent:permission_mode')
      .then((v) => setFullAccess(v === 'full'))
      .catch(() => {});
  }, []);

  const toggleFullAccess = (on: boolean) => {
    setFullAccess(on);
    void window.electronAPI?.setSetting?.('agent:permission_mode', on ? 'full' : 'workspace-write');
    void message.success(on
      ? '已允许完全访问：Agent 操作不再弹确认，请注意数据安全'
      : '已恢复标准权限：写文件 / 跑命令前会征求确认');
  };

  /* ---- 上下文用量：订阅 Agent 每轮回报 + 读取/设置上下文窗口大小 ----
     按会话隔离：每轮回报带 conversationId，存进 map；展示时只取当前会话的值。
     这样切到别的会话时，那个会话没发过消息就不会显示上一个会话的用量。 */
  const [ctxUsageMap, setCtxUsageMap] = useState<Record<string, ContextUsageInfo>>({});
  const ctxUsageKey = conversationId || '__new__';
  const ctxUsage = ctxUsageMap[ctxUsageKey] ?? null;
  const [ctxOpen, setCtxOpen] = useState(false);
  const [contextWindow, setContextWindow] = useState(128_000);
  useEffect(() => {
    const off = window.electronAPI?.onContextUsage?.((usage) => {
      const key = usage.conversationId || '__new__';
      setCtxUsageMap((prev) => ({ ...prev, [key]: usage }));
    });
    void window.electronAPI?.getSetting?.('agent:context_window').then((v) => {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 8000) setContextWindow(n);
    });
    return () => off?.();
  }, []);
  const setContextSize = (n: number) => {
    setContextWindow(n);
    void window.electronAPI?.setSetting?.('agent:context_window', String(n));
    void message.success(`上下文窗口已设为 ${Math.round(n / 1000)}K，下一轮对话生效`);
  };

  /* ---- MCP 服务器芯片：显示已启用服务器与工具数（20s 轮询刷新状态）---- */
  const [mcpServers, setMcpServers] = useState<Array<{ id: string; name: string; status: string; toolCount: number; disabled: boolean }>>([]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const list = await window.electronAPI?.mcp?.listServers?.();
        if (alive && list) setMcpServers(list);
      } catch { /* 未连接时忽略 */ }
    };
    void load();
    const timer = setInterval(load, 20_000);
    return () => { alive = false; clearInterval(timer); };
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

  /** 「+ 添加文件」：图片进附件预览，其它文件进 @ 提及（发送时读内容注入） */
  const handleAttachFiles = async () => {
    const files = await api.openFileDialog();
    if (!files?.length) return;
    for (const fp of files) {
      try {
        const fd = await api.readFile(fp);
        if (fd.mimeType.startsWith('image/')) {
          setImages((p) => [...p, { data: fd.data, mimeType: fd.mimeType, name: fd.name }]);
        } else {
          setMentions((prev) => (prev.includes(fp) ? prev : [...prev, fp]));
        }
      } catch { /* 读取失败跳过该文件 */ }
    }
    if (files.length) void message.success('已添加附件');
  };

  /** 「截图提问」：隐藏主窗口后全屏框选，选区进图片附件 */
  const handleScreenshot = async () => {
    const result = await window.electronAPI?.captureScreen?.();
    if ((result as { canceled?: boolean })?.canceled) return; // Esc 取消，不打扰
    if (result?.success && result.data) {
      setImages((p) => [...p, { data: result.data!, mimeType: result.mimeType || 'image/jpeg', name: result.name || '截图.jpg' }]);
      void message.success('已添加屏幕截图');
    } else {
      void message.warning(result?.error || '截屏失败');
    }
  };

  /** 「引用对话中的文件」：从当前会话的工具调用里收集出现过的文件路径 */
  const collectConversationFiles = (): string[] => {
    const paths = new Set<string>();
    for (const m of messages) {
      for (const call of Object.values(m.toolCalls || {})) {
        if (!['read_file', 'write_file', 'edit_file', 'apply_patch'].includes(call.name)) continue;
        try {
          const args = JSON.parse(call.args || '{}');
          const p = args?.path || args?.file_path;
          if (typeof p === 'string' && p) paths.add(p);
        } catch { /* 参数解析失败忽略该调用 */ }
      }
    }
    return [...paths].slice(0, 12);
  };

  /** 拖拽文件到输入框（WorkBuddy 式）：图片转附件，其它文件进 @ 提及（发送时读内容注入） */
  const [dragOver, setDragOver] = useState(false);
  const handleDropFiles = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    for (const file of files.slice(0, 8)) {
      if (file.type.startsWith('image/')) {
        const data = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
          reader.readAsDataURL(file);
        });
        if (data) setImages((p) => [...p, { data, mimeType: file.type, name: file.name }]);
      } else {
        const filePath = (window as any).electronAPI?.filePathForFile?.(file) || '';
        if (filePath) setMentions((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
        else void message.warning(`无法获取文件路径：${file.name}`);
      }
    }
    void message.success('已添加拖拽的文件');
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
      case '/compact': {
        if (!store.conversationId || store.messages.length < 6) {
          void message.info('对话还很短，无需压缩');
          return true;
        }
        const compactables = store.messages.filter((m) => !m.isStreaming);
        if (compactables.length < 6) { void message.info('对话还很短，无需压缩'); return true; }
        void message.loading({ content: '正在压缩历史对话…', key: 'compact', duration: 0 });
        try {
          // 与发送时相同的 wire 映射（图片转 data URL 数组）
          const wire = compactables.map((m) => {
            if (m.images?.length) {
              return { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((img: ImageAttachment) => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } }))] };
            }
            return { role: m.role, content: m.content };
          });
          const result = await api.compactHistory(wire);
          if (!result || result.error) {
            void message.error({ content: result?.error || '压缩失败', key: 'compact' });
            return true;
          }
          if (!result.compacted) {
            void message.info({ content: `上下文还很轻（约 ${result.beforeTokens ?? 0} tokens），无需压缩`, key: 'compact' });
            return true;
          }
          // 重写会话：先落新（摘要 + 保留的最近消息）、后删旧 —— 中途崩溃最多重复、不丢数据
          const now = Math.floor(Date.now() / 1000);
          const digestMsg = { id: uuidv4(), role: 'user' as const, content: result.digest || '【历史对话摘要】', createdAt: now };
          await api.createMessage({ ...digestMsg, conversationId: store.conversationId }).catch(() => {});
          const newMessages: Array<{ id: string; role: 'user' | 'assistant'; content: string; createdAt: number }> = [digestMsg];
          let ts = now + 1;
          for (const kept of result.kept || []) {
            // tool 孤儿与数组内容（压缩产物不会出现 tool；数组取文本部分）
            if (kept.role === 'tool' || kept.role === 'system') continue;
            const text = typeof kept.content === 'string'
              ? kept.content
              : (kept.content as any[]).map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n').trim();
            if (!text) continue;
            const m = { id: uuidv4(), role: kept.role as 'user' | 'assistant', content: text, createdAt: ts++ };
            await api.createMessage({ ...m, conversationId: store.conversationId }).catch(() => {});
            newMessages.push(m);
          }
          await Promise.allSettled(compactables.map((m) => api.deleteMessage(m.id).catch(() => {})));
          store.clearMessages();
          for (const m of newMessages) store.addMessage(m);
          void message.success({
            content: `已压缩：归档 ${result.droppedCount} 条旧消息${result.savedTokens ? `，约省 ${result.savedTokens} tokens` : ''}`,
            key: 'compact',
          });
        } catch {
          void message.error({ content: '压缩失败，请重试', key: 'compact' });
        }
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
    const convCreatedHere = !convId;
    if (!convId && onFirstSend) {
      const newId = await onFirstSend(finalText);
      if (newId) { convId = newId; setConversationId(newId); }
    }
    if (!convId) {
      const c = await createConversation(finalText.slice(0, 50), activeModelId, activeProviderId, useWorkspaceStore.getState().workspace?.path);
      convId = c.id;
      setConversationId(convId);
    }

    // 标签页标题跟随会话：创建会话后立即用首条消息打头，AI 标题生成完成后再覆盖
    if (convCreatedHere && convId) {
      const wsNow = useWorkspaceStore.getState();
      const activeTab = wsNow.tabs.find((t) => t.id === wsNow.activeTabId && t.type === 'chat');
      if (activeTab) {
        wsNow.updateTab(activeTab.id, { title: finalText.slice(0, 16) || '对话', conversationId: convId });
      }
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
          // 窗口在后台时弹系统通知（WorkBuddy 式：切走了也知道回复完成）
          if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
            try {
              new Notification('小小榆', { body: '回复已完成', tag: 'agent-done' });
            } catch { /* 通知失败不影响主流程 */ }
          }
          if (chunk.doneReason === 'error') {
            setCanResume(true);
            if (reuse) restoreRegenerate(assistantMsgId);
          } else if (reuse) {
            const backup = useChatStore.getState().clearRegenerateBackup();
            for (const message of backup || []) {
              api.deleteMessage(message.id).catch(() => {});
            }
          } else if (convCreatedHere && convId) {
            // WorkBuddy 式自动标题：首条回复完成后用当前模型生成 ≤16 字标题（失败静默保留原标题）
            const lastAssistant = [...useChatStore.getState().messages].reverse().find((m) => m.role === 'assistant');
            Promise.resolve(api.autoConversationTitle?.({
              conversationId: convId,
              providerId: activeProviderId,
              modelId: activeModelId,
              userText: finalText,
              assistantText: lastAssistant?.content || undefined,
            })).then((title) => {
              if (!title) return;
              void useConversationStore.getState().renameConversation(convId!, title);
              const w2 = useWorkspaceStore.getState();
              const tab = w2.tabs.find((t) => t.type === 'chat' && t.conversationId === convId);
              if (tab) w2.updateTab(tab.id, { title });
            }).catch(() => {});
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
        systemPrompt: selectedSkill?.systemPrompt || undefined,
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

  /* ---- 上下文用量弹层内容 ---- */
  const ctxContent = (
    <div className="ctx-usage-card">
      {!ctxUsage ? (
        <div className="ctx-usage-empty">发送消息后开始统计本会话的上下文用量</div>
      ) : (
        <>
          <div className="ctx-usage-head">
            <span className="ctx-usage-pct">
              {((ctxUsage.usedTokens / ctxUsage.contextWindow) * 100).toFixed(1)}%
            </span>
            <span className="ctx-usage-sub">
              已使用 {fmtK(ctxUsage.usedTokens)} / {fmtK(ctxUsage.contextWindow)}
            </span>
          </div>
          <div className="ctx-usage-bar">
            {CTX_LABELS.map(([key]) => {
              const v = ctxUsage.breakdown[key];
              if (!v) return null;
              return (
                <div
                  key={key}
                  className="ctx-usage-seg"
                  style={{ width: `${Math.min(100, (v / ctxUsage.contextWindow) * 100)}%`, background: CTX_COLORS[key] }}
                />
              );
            })}
          </div>
          <div className="ctx-usage-list">
            {CTX_LABELS.map(([key, label]) => (
              <div key={key} className="ctx-usage-row">
                <span className="ctx-dot" style={{ background: CTX_COLORS[key] }} />
                <span className="ctx-label">{label}</span>
                <span className="ctx-val">
                  {((ctxUsage.breakdown[key] / ctxUsage.contextWindow) * 100).toFixed(1)}%
                </span>
              </div>
            ))}
          </div>
          {ctxUsage.compacted && (
            <div className="ctx-usage-note">本轮已自动把更早的对话压缩成摘要</div>
          )}
        </>
      )}
      <div className="ctx-usage-divider" />
      <div className="ctx-usage-footer">
        <span className="ctx-usage-footer-title">上下文窗口 · 占用 80% 自动压缩历史</span>
        <div className="ctx-size-row">
          {[64_000, 128_000, 200_000, 300_000].map((n) => (
            <button
              key={n}
              className={`g-chip ctx-size-chip${contextWindow === n ? ' active' : ''}`}
              onClick={() => setContextSize(n)}
            >
              {Math.round(n / 1000)}K
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  const canLaunch = isElectron && !!workspace;

  /* ---- 「+」菜单：附件 / 截图 / 模式 / 插件 / 专家 / 技能 ---- */
  const convFiles = collectConversationFiles();
  const plusItems = [
    { key: 'attach', icon: <PaperClipOutlined />, label: '添加文件' },
    {
      key: 'ref-conv',
      icon: <FileSearchOutlined />,
      label: '引用对话中的文件',
      children: convFiles.length > 0
        ? convFiles.map((p) => ({ key: `ref:${p}`, label: <span style={{ fontSize: 12 }}>{p}</span> }))
        : [{ key: 'ref-none', label: '对话中还没有出现文件', disabled: true }],
    },
    { key: 'screenshot', icon: <ScissorOutlined />, label: '截图提问' },
    { type: 'divider' as const },
    {
      key: 'mode',
      icon: <AppstoreOutlined />,
      label: '模式',
      children: [
        { key: 'mode-chat', label: `${agentMode ? '' : '✓ '}纯对话（不使用工具）` },
        { key: 'mode-agent', label: `${agentMode && !planMode ? '✓ ' : ''}Agent 模式（可操作文件与命令）` },
        { key: 'mode-plan', label: `${agentMode && planMode ? '✓ ' : ''}计划模式（先调研出方案再执行）` },
      ],
    },
    { key: 'plugins', icon: <ApiOutlined />, label: '插件（MCP 服务器）' },
    { key: 'experts', icon: <CrownOutlined />, label: '专家（敬请期待）', disabled: true },
    {
      key: 'skills',
      icon: <CodeOutlined />,
      popupClassName: 'plus-skills-submenu',
      label: (
        <span className="plus-skills-label">
          技能
          <span className="plus-skills-current">{selectedSkill ? selectedSkill.name : '选择…'}</span>
        </span>
      ),
      children: skills.length > 0
        ? skills.map((skill) => ({
            key: `skill:${skill.id}`,
            label: (
              <span className="master-skill-copy" title={skill.description}>
                <span className="master-skill-name">{skill.icon ? `${skill.icon} ` : ''}{skill.name}</span>
                {skill.description ? <span className="master-skill-desc">{skill.description}</span> : null}
              </span>
            ),
          }))
        : [{ key: 'skill-none', label: '暂无可用技能', disabled: true }],
    },
  ];
  const handlePlusMenu = ({ key }: { key: string }) => {
    if (key === 'attach') { void handleAttachFiles(); return; }
    if (key === 'screenshot') { void handleScreenshot(); return; }
    if (key.startsWith('ref:')) {
      const p = key.slice(4);
      setMentions((prev) => (prev.includes(p) ? prev : [...prev, p]));
      void message.success(`已引用 ${p}`);
      return;
    }
    if (key.startsWith('skill:')) {
      const skill = skills.find((item) => item.id === key.slice(6));
      if (skill) {
        chooseSkill(skill.id);
        void message.success(`已切换到「${skill.name}」`);
      }
      return;
    }
    if (key === 'mode-chat') { setAgentMode(false); setPlanMode(false); return; }
    if (key === 'mode-agent') { setAgentMode(true); setPlanMode(false); return; }
    if (key === 'mode-plan') { setAgentMode(true); setPlanMode(true); return; }
    if (key === 'plugins') { useSettingsStore.getState().openSettingsTab('mcp'); return; }
  };

  /* ---- IDE 风格快捷键（仅桌面端生效）----
   * Ctrl+I  打开「+」菜单（技能 / 模式切换都在这里）
   * Ctrl+O  选择项目目录（开启代码大师）
   * Ctrl+`  打开/聚焦 运行面板
   * Esc     停止生成（输入框为空时） */
  useEffect(() => {
    if (!isElectron) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'i' || e.key === 'I')) {
        e.preventDefault();
        setPlusOpen(true);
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

  // 系统通知授权：启动时静默申请一次（后台完成回复时用）
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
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
      <div
        className={`composer${dragOver ? ' is-dragover' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => void handleDropFiles(e)}
      >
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
        {/* 已选技能 + MCP 服务器芯片行：技能默认不选，选了才显示 */}
        <div className="composer-tags" style={(!selectedSkill && mcpServers.every((s) => s.disabled)) ? { display: 'none' } : undefined}>
          {selectedSkill && (
            <span
              className="composer-tag clickable composer-tag-skill"
              title={`当前技能：${selectedSkill.name} · 点击更换，× 移除`}
              onClick={() => setPlusOpen(true)}
            >
              <span>{selectedSkill.icon}</span>
              <span>{selectedSkill.name}</span>
              <span
                className="composer-tag-x"
                title="移除技能"
                onClick={(e) => {
                  e.stopPropagation();
                  chooseSkill('');
                  void message.success('已移除技能，回到纯 Agent 模式');
                }}
              >
                ×
              </span>
            </span>
          )}
          {mcpServers.filter((s) => !s.disabled).map((s) => (
            <span
              key={s.id}
              className="composer-tag"
              title={`MCP 服务器 ${s.name} · ${s.toolCount} 个工具 · ${s.status === 'running' ? '运行中' : s.status === 'error' ? '异常' : '已停止'}`}
            >
              <span className={`composer-tag-dot ${s.status}`} />
              <span>{s.name}</span>
              {s.toolCount > 0 && <span className="composer-tag-count">{s.toolCount}</span>}
            </span>
          ))}
        </div>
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
            images.length > 0
              ? '描述图片…（Enter 发送，Shift+Enter 换行）'
              : '今天帮你做些什么? @ 添加上下文，/ 调用技能与指令'
          }
          rows={1}
          disabled={isStreaming}
        />

        {/* 底部工具条 */}
        <div className="composer-bar">
          {/* 「+」功能菜单 */}
          <Dropdown
            trigger={['click']}
            open={plusOpen}
            onOpenChange={setPlusOpen}
            overlayClassName="plus-menu-dropdown"
            overlayStyle={{ minWidth: 240 }}
            menu={{ items: plusItems, onClick: handlePlusMenu, triggerSubMenuAction: 'click' }}
          >
            <button className="g-icon-btn" title="更多：添加文件 / 截图提问 / 模式 / 技能">
              <PlusOutlined />
            </button>
          </Dropdown>

          {/* Git 分支（参考 WorkBuddy/ZCode 输入框）：当前分支 / 分支列表 / 远程同步状态 */}
          <GitBranchSelector />

          {/* 权限模式：允许完全访问（full）↔ 标准权限（workspace-write） */}
          <Popover
            trigger="click"
            placement="topRight"
            overlayClassName="temperature-popover"
            content={
              <div className="temperature-card" style={{ maxWidth: 260 }}>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7, marginBottom: 12 }}>
                  {fullAccess
                    ? '当前权限为允许完全访问，Agent 写文件、执行命令不再弹确认。请注意数据安全，建议只执行可信任的任务。'
                    : '当前为标准权限：Agent 写文件、执行命令前会先征求你的确认。'}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                  <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>允许完全访问</span>
                  <Switch checked={fullAccess} onChange={toggleFullAccess} />
                </div>
              </div>
            }
          >
            <button className={`g-chip composer-mode-chip${fullAccess ? ' active' : ''}`} title="权限模式">
              <SafetyCertificateOutlined style={fullAccess ? { color: 'var(--danger)' } : undefined} />
              <span>{fullAccess ? '允许完全访问' : '标准权限'}</span>
              <DownOutlined className="chip-caret" />
            </button>
          </Popover>

          {/* 上下文用量 */}
          <Popover
            trigger="click"
            open={ctxOpen}
            onOpenChange={setCtxOpen}
            placement="topRight"
            overlayClassName="ctx-usage-popover"
            content={ctxContent}
          >
            <button className="g-icon-btn" title="上下文用量与自动压缩">
              <PieChartOutlined />
            </button>
          </Popover>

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

          {/* 模型选择器（参考图右下角：供应商图标 + 模型名） */}
          <ComposerModelPicker />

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
