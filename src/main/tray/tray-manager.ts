import { Tray, Menu, BrowserWindow, app, nativeImage } from 'electron';
import path from 'path';
import { getMainWindow, createMainWindow } from '../window/main-window';
import { getAgentWindow } from '../window/agent-window';

let tray: Tray | null = null;
const isMac = process.platform === 'darwin';

function focusAppWindow(): BrowserWindow {
  const ide = getMainWindow();
  const agent = getAgentWindow();
  const visible = [ide, agent].find((win) => win && !win.isDestroyed() && win.isVisible());
  const existing = visible || [ide, agent].find((win) => win && !win.isDestroyed());
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }
  return createMainWindow();
}

export function setupTray(): void {
  // macOS 托盘用 png，Windows 用 ico
  let iconPath: string;
  if (app.isPackaged) {
    iconPath = isMac
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(process.resourcesPath, 'icon.ico');
  } else {
    iconPath = isMac
      ? path.join(__dirname, '..', '..', '..', 'resources', 'icon.png')
      : path.join(__dirname, '..', '..', '..', 'resources', 'icon.ico');
  }

  let icon: Electron.NativeImage;
  try {
    icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) icon = nativeImage.createEmpty();
  } catch {
    icon = nativeImage.createEmpty();
  }

  // macOS: 16x16, Windows: 16x16（如果 png 源大一点会自动缩放）
  const traySize = isMac ? 18 : 16;
  tray = new Tray(icon.resize({ width: traySize, height: traySize }));

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => { focusAppWindow(); },
    },
    {
      label: '新建对话',
      click: () => {
        const win = focusAppWindow();
        win.webContents.send('app:new-chat');
      },
    },
    { type: 'separator' },
    {
      label: '设置',
      click: () => {
        const win = focusAppWindow();
        win.webContents.send('app:open-settings');
      },
    },
    { type: 'separator' },
    {
      label: isMac ? '退出小小榆' : '退出',
      click: () => { app.quit(); },
    },
  ]);

  tray.setToolTip('小小榆');
  tray.setContextMenu(contextMenu);

  tray.on('double-click', () => {
    focusAppWindow();
  });
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}
