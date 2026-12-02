import { ipcMain, BrowserWindow, app } from 'electron';
import { createMainWindow, getMainWindow } from '../window/main-window';
import { getAgentWindow, openAgentWindow } from '../window/agent-window';

export function registerWindowHandlers(): void {
  ipcMain.on('window:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
  });

  ipcMain.on('window:maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
    }
  });

  ipcMain.on('window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    // 主窗口收进托盘；Agent 等独立窗口直接关掉。
    if (win === getMainWindow()) win.hide();
    else win.close();
  });

  ipcMain.handle('window:open-agent', (_event, workspacePath?: string) => {
    openAgentWindow(typeof workspacePath === 'string' ? workspacePath : undefined);
    const main = getMainWindow();
    if (main && !main.isDestroyed()) setImmediate(() => main.close());
    return true;
  });

  ipcMain.handle('window:open-ide', () => {
    let main = getMainWindow();
    if (!main || main.isDestroyed()) main = createMainWindow();
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    const agent = getAgentWindow();
    if (agent) setImmediate(() => agent.close());
    return true;
  });

  ipcMain.handle('window:isMaximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win?.isMaximized() || false;
  });

  ipcMain.handle('app:version', () => {
    return app.getVersion();
  });
}
