import { app, BrowserWindow, globalShortcut, dialog } from 'electron';
import { createMainWindow, getMainWindow } from './window/main-window';
import { registerIpcHandlers } from './ipc/index';
import { setupTray } from './tray/tray-manager';
import { checkForUpdates, registerUpdateIpc } from './updater/auto-updater';
import { initDatabase } from './store/database';
import { logger } from './utils/logger';
import fs from 'fs';
import path from 'path';
import { initializeOllamaInBackground } from './services/ollama-service';
import { registerAppProtocolScheme, registerAppProtocolHandler } from './window/app-protocol';

const isMac = process.platform === 'darwin';

// 自定义协议 app:// 必须先于 app ready 注册
registerAppProtocolScheme();

// ===== 全局异常兜底 =====
// 主进程崩溃会静默杀掉整个应用，这里至少保证异常落到日志里便于排查
process.on('uncaughtException', (err) => {
  logger.error('主进程未捕获异常', err instanceof Error ? err : new Error(String(err)));
});
process.on('unhandledRejection', (reason) => {
  logger.error('主进程未处理的 Promise 拒绝', reason instanceof Error ? reason : new Error(String(reason)));
});

// ===== 单实例锁 =====
// 优先使用 Electron 原生 singleInstanceLock，备选文件锁
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // 已有实例在运行，直接退出（second-instance 事件不会触发）
  app.quit();
} else {
  // 当用户尝试启动第二个实例时，激活已有窗口
  app.on('second-instance', (_event, _commandLine, _workingDirectory) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
      // 窗口不存在，可能崩溃了 → 重启
      createMainWindow();
      return;
    }
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });

  // ===== 文件锁 (备选) =====
  // 用于在 requestSingleInstanceLock 失效时的额外保护
  const LOCK_FILE = path.join(app.getPath('userData'), 'app.lock');
  let lockFd: number | null = null;

  try {
    lockFd = fs.openSync(LOCK_FILE, 'w');
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  } catch {}

  app.whenReady().then(async () => {
    logger.info('小小榆启动中...');

    // 清理旧版残留锁文件（防止旧版本遗留的幽灵锁阻止启动）
    const userDataPath = app.getPath('userData');
    const oldLockPath = path.join(userDataPath, 'app.lock');
    try {
      if (fs.existsSync(oldLockPath)) {
        const oldPid = parseInt(fs.readFileSync(oldLockPath, 'utf-8').trim());
        try { process.kill(oldPid, 0); } catch { fs.unlinkSync(oldLockPath); }
      }
    } catch {}

    await initDatabase();
    const { bindCheckpointStore } = await import('./store/checkpoint-store');
    bindCheckpointStore();
    registerAppProtocolHandler();
    registerIpcHandlers();
    registerUpdateIpc();

    const mainWindow = createMainWindow();
    setupTray();

    // 后台自动初始化 Ollama（不阻塞启动）
    initializeOllamaInBackground({
      progress: (p) => mainWindow.webContents.send('ollama:progress', p),
      status: (s) => mainWindow.webContents.send('ollama:status', s),
    });

    // 渲染进程崩溃/无响应时留痕，便于排查
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
      logger.error(`渲染进程退出: reason=${details.reason} exitCode=${details.exitCode}`);
    });
    mainWindow.webContents.on('unresponsive', () => {
      logger.warn('渲染进程无响应');
    });

    globalShortcut.register('CommandOrControl+Shift+Space', () => {
      const win = getMainWindow() || BrowserWindow.getAllWindows()[0];
      if (!win) return;
      if (win.isVisible() && win.isFocused()) { win.hide(); }
      else { win.show(); win.focus(); }
    });

    // 延迟检查更新，避免阻塞启动
    setTimeout(() => checkForUpdates(), 2000);
    logger.info('小小榆启动完成');

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  }).catch((error: unknown) => {
    const cause = error instanceof Error ? error : new Error(String(error));
    logger.error('小小榆启动失败', cause);
    try {
      dialog.showErrorBox('小小榆启动失败',
        `应用初始化失败，请检查磁盘空间、目录权限或数据库文件。\n\n${cause.message}\n\n日志目录：${path.join(app.getPath('userData'), 'logs')}\n请保留数据库文件，排查后重新启动。`);
    } finally {
      // 初始化失败后直接退出，避免退出钩子保存部分初始化的数据。
      globalShortcut.unregisterAll();
      try { if (lockFd !== null) { fs.closeSync(lockFd); fs.unlinkSync(LOCK_FILE); } } catch {}
      app.exit(1);
    }
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    try { if (lockFd !== null) { fs.closeSync(lockFd); fs.unlinkSync(LOCK_FILE); } } catch {}
  });
  // 点 × 关闭最后一个窗口后退出应用（用户期望：无论 IDE 还是 Agent，× 就是关闭）
  app.on('window-all-closed', () => {
    app.quit();
  });
  app.on('before-quit', (event) => {
    try {
      // 先停定时任务调度，避免关闭数据库后仍有 tick 触发读写
      try { require('./ipc/task.ipc').stopTaskScheduler(); } catch {}
      require('./store/database').closeDatabase();
    } catch (error) {
      logger.error('退出前保存失败', error as Error);
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title: '数据尚未保存',
        message: '保存失败，直接退出可能丢失本次更改。',
        detail: `${error instanceof Error ? error.message : String(error)}\n修复磁盘空间或权限后，可再次退出以重试保存。`,
        buttons: ['返回应用', '仍然退出'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (choice === 0) {
        event.preventDefault();
        // 取消退出 → 恢复定时任务调度（前面为避免关库后读写已停掉）
        try { require('./ipc/task.ipc').startTaskScheduler(); } catch {}
        const win = getMainWindow();
        if (win) { win.show(); win.focus(); }
      }
    }
  });
}
