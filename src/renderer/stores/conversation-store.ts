import { create } from 'zustand';
import api from '../../api';

export interface Conversation {
  id: string;
  title: string;
  modelId: string;
  providerId: string;
  workspacePath?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  isPinned: boolean;
}

interface ConversationStore {
  conversations: Conversation[];
  activeId: string | null;
  loading: boolean;

  loadConversations: () => Promise<void>;
  setActive: (id: string) => void;
  setActiveId: (id: string) => void;
  createConversation: (title: string, modelId: string, providerId: string, workspacePath?: string) => Promise<Conversation>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  togglePin: (id: string, pinned: boolean) => Promise<void>;
}

export const useConversationStore = create<ConversationStore>((set, get) => ({
  conversations: [],
  activeId: null,
  loading: false,

  loadConversations: async () => {
    set({ loading: true });
    try {
      // 数据库里 isPinned 是 0/1，这里统一归一化成 boolean；置顶的排前面，同组按更新时间倒序
      const conversations = (await api.listConversations()).map((c: any) => ({ ...c, isPinned: !!c.isPinned }));
      conversations.sort((a: Conversation, b: Conversation) =>
        (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0)
      );
      set({ conversations, loading: false });
    } catch {
      set({ loading: false });
    }
  },

  setActive: (id) => set({ activeId: id }),
  setActiveId: (id) => set({ activeId: id }),

  createConversation: async (title, modelId, providerId, workspacePath) => {
    const raw = await api.createConversation({ title, modelId, providerId, workspacePath });
    const conv = { ...raw, isPinned: !!raw.isPinned } as Conversation;
    set((state) => ({
      conversations: [conv, ...state.conversations],
      activeId: conv.id,
    }));
    return conv;
  },

  deleteConversation: async (id) => {
    await api.deleteConversation(id);
    set((state) => ({
      conversations: state.conversations.filter((c) => c.id !== id),
      activeId: state.activeId === id ? null : state.activeId,
    }));
  },

  renameConversation: async (id, title) => {
    await api.renameConversation(id, title);
    set((state) => ({
      conversations: state.conversations.map((c) =>
        c.id === id ? { ...c, title } : c
      ),
    }));
  },

  togglePin: async (id, pinned) => {
    await api.pinConversation(id, pinned);
    set((state) => {
      const conversations = state.conversations.map((c) =>
        c.id === id ? { ...c, isPinned: pinned } : c
      );
      conversations.sort((a, b) =>
        (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0)
      );
      return { conversations };
    });
  },
}));
