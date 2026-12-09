import { BrowserWindow, app } from 'electron';
import path from 'path';
import { getAppRendererURL } from './app-protocol';
import { getMainWindow } from './main-window';

let agentWindow: BrowserWindow | null = null;

function isDev(): boolean {
  return !app.isPackaged && (process.argv.includes('--dev') || process.env.NODE_ENV === 'development');
}

/** 打开或聚焦独立的 Agent 窗口，不嵌在 IDE 里。 */
export function openAgentWindow(workspacePath?: string): BrowserWindow {
  const hash = `/agent${workspacePath ? `?path=${encodeURIComponent(workspacePath)}` : ''}`;

  if (agentWindow && !agentWindow.isDestroyed()) {
    if (agentWindow.isMinimized()) agentWindow.restore();
    agentWindow.show();
    agentWindow.focus();
    agentWindow.webContents.send('agent-window:workspace', workspacePath || '');
    return agentWindow;
  }

  const isMac = process.platform === 'darwin';
  const preloadPath = path.join(__dirname, '..', '..', 'preload', 'index.js');
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, isMac ? 'icon.png' : 'icon.ico')
    : path.join(__dirname, '..', '..', '..', 'resources', isMac ? 'icon.png' : 'icon.ico');
  agentWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 760,
    minHeight: 520,
    title: '小小榆 Agent',
    icon: iconPath,
    frame: !isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    backgroundColor: isMac ? undefined : '#f5f5f5',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isDev()) {
    agentWindow.loadURL(`http://localhost:5173#${hash}`);
  } else {
    agentWindow.loadURL(`${getAppRendererURL()}#${hash}`);
  }

  agentWindow.on('closed', () => {
    agentWindow = null;
    // 点 × 关闭 Agent 时不再弹出 IDE。
    // 两个窗口是互斥显示的：若此刻 IDE 处于隐藏态（用户从 IDE 切到了 Agent），
    // 一并关闭它，避免出现「窗口都没了但进程还在后台」的幽灵状态。
    const main = getMainWindow();
    if (main && !main.isDestroyed() && !main.isVisible()) {
      main.close();
    }
  });

  return agentWindow;
}

export function getAgentWindow(): BrowserWindow | null {
  return agentWindow && !agentWindow.isDestroyed() ? agentWindow : null;
}
