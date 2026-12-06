import { message } from 'antd';
import { useWorkspaceStore } from '../stores/workspace-store';

/** 打开文件夹。所有入口都走 workspace store，避免各处各记一份路径。 */
export async function openWorkspaceFolder() {
  const { setWorkspace, setLoadingWorkspace } = useWorkspaceStore.getState();
  try {
    setLoadingWorkspace(true);
    const api = window.electronAPI;
    if (!api?.workspace?.open) {
      message.info('请在桌面端使用「打开文件夹」');
      return;
    }
    const result = await api.workspace.open();
    if (result.success && result.workspace) {
      setWorkspace(result.workspace);
    } else {
      message.error(result?.error || '打开工作区失败');
    }
  } catch (error) {
    console.error('打开工作区失败:', error);
    message.error('打开工作区失败');
  } finally {
    useWorkspaceStore.getState().setLoadingWorkspace(false);
  }
}

export async function closeWorkspaceFolder() {
  const { workspace, setWorkspace } = useWorkspaceStore.getState();
  if (!workspace) return;
  try {
    await window.electronAPI?.workspace?.close?.(workspace.path);
  } catch { /* 关闭监听失败不阻断界面 */ }
  setWorkspace(null);
  try { window.localStorage.removeItem('codex_active_project'); } catch { /* ignore */ }
}
