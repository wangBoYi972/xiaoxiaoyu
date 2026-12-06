import { ipcMain, BrowserWindow, app, desktopCapturer, screen } from 'electron';
import { createMainWindow, getMainWindow } from '../window/main-window';
import { getAgentWindow, openAgentWindow } from '../window/agent-window';
import path from 'path';

/** 选区截图覆盖窗页面：透明全屏、拖动框选、Esc 取消，选完把 DIP 矩形回传主进程 */
function buildSnipPage(): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><style>',
    'html,body{margin:0;height:100%;overflow:hidden;background:transparent;cursor:crosshair;user-select:none}',
    '#mask{position:fixed;inset:0;background:rgba(0,0,0,.18)}',
    '#box{position:absolute;border:1px solid #4d9cff;background:rgba(77,156,255,.10);display:none;box-shadow:0 0 0 100000px rgba(0,0,0,.25)}',
    '#tip{position:fixed;top:14px;left:50%;transform:translateX(-50%);background:rgba(20,24,32,.88);color:#e8eaf0;font:13px/1.6 "Segoe UI",sans-serif;padding:6px 16px;border-radius:8px;pointer-events:none}',
    '#size{position:absolute;display:none;color:#fff;font:12px "Segoe UI",sans-serif;background:rgba(20,24,32,.88);padding:2px 8px;border-radius:6px;pointer-events:none}',
    '</style></head><body><div id="mask"></div><div id="box"></div><div id="tip">拖动框选截图区域 · 双击选择全屏 · Esc 取消</div><div id="size"></div>',
    '<script>',
    'const box=document.getElementById("box"),size=document.getElementById("size"),tip=document.getElementById("tip"),mask=document.getElementById("mask");',
    'let sx=0,sy=0,drag=false;',
    'const cur=e=>({x:Math.min(sx,e.clientX),y:Math.min(sy,e.clientY),width:Math.abs(e.clientX-sx),height:Math.abs(e.clientY-sy)});',
    'const draw=e=>{const r=cur(e);box.style.display="block";box.style.left=r.x+"px";box.style.top=r.y+"px";box.style.width=r.width+"px";box.style.height=r.height+"px";size.style.display="block";size.style.left=r.x+"px";size.style.top=Math.max(2,r.y-24)+"px";size.textContent=r.width+" \\u00d7 "+r.height;};',
    'const reset=()=>{box.style.display="none";size.style.display="none";tip.style.display="block";mask.style.display="block";};',
    'document.addEventListener("mousedown",e=>{if(e.button!==0)return;drag=true;sx=e.clientX;sy=e.clientY;tip.style.display="none";mask.style.display="none";draw(e);});',
    'document.addEventListener("mousemove",e=>{if(drag)draw(e);});',
    'document.addEventListener("mouseup",e=>{if(!drag)return;drag=false;const r=cur(e);if(r.width<8||r.height<8){reset();return;}window.electronAPI&&window.electronAPI.screenshotSelectRect(r);});',
    'document.addEventListener("dblclick",()=>{window.electronAPI&&window.electronAPI.screenshotSelectRect({x:0,y:0,width:innerWidth,height:innerHeight});});',
    'window.addEventListener("keydown",e=>{if(e.key==="Escape"){window.electronAPI&&window.electronAPI.screenshotCancel();}});',
    '</script></body></html>',
  ].join('');
}

export function registerWindowHandlers(): void {
  // 截图提问：隐藏主窗口 → 全屏透明覆盖窗框选 → 隐藏覆盖窗后抓屏裁剪 → 恢复主窗口
  ipcMain.handle('screen:capture', async () => {
    const win = getMainWindow();
    if (!win) return { success: false, error: '主窗口不存在' };
    const winBounds = win.getBounds();
    const display = screen.getDisplayNearestPoint({
      x: winBounds.x + Math.round(winBounds.width / 2),
      y: winBounds.y + Math.round(winBounds.height / 2),
    });

    // 隐藏主窗口，避免拍到自己；等合成器把窗口从画面里撤掉
    win.hide();
    await new Promise((r) => setTimeout(r, 280));

    // 框选：透明覆盖窗上拖出一个矩形（DIP 坐标）
    const rect = await new Promise<{ x: number; y: number; width: number; height: number } | null>((resolve) => {
      const overlay = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        fullscreenable: false,
        minimizable: false,
        maximizable: false,
        hasShadow: false,
        skipTaskbar: true,
        show: false,
        webPreferences: {
          preload: path.join(__dirname, '..', '..', 'preload', 'index.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      overlay.setAlwaysOnTop(true, 'screen-saver');
      let settled = false;
      const finish = (value: { x: number; y: number; width: number; height: number } | null) => {
        if (settled) return;
        settled = true;
        ipcMain.removeListener('screenshot:select', onSelect);
        ipcMain.removeListener('screenshot:cancel', onCancel);
        try { overlay.destroy(); } catch { /* 已关闭 */ }
        resolve(value);
      };
      const onSelect = (_e: unknown, r: { x: number; y: number; width: number; height: number }) => finish(r);
      const onCancel = () => finish(null);
      ipcMain.on('screenshot:select', onSelect);
      ipcMain.on('screenshot:cancel', onCancel);
      overlay.once('closed', () => finish(null));
      overlay.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildSnipPage()));
      overlay.show();
    });

    if (!rect) {
      win.show();
      win.focus();
      return { success: false, canceled: true, error: '已取消截图' };
    }

    try {
      const factor = display.scaleFactor;
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.floor(display.size.width * factor),
          height: Math.floor(display.size.height * factor),
        },
      });
      const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
      if (!source || source.thumbnail.isEmpty()) {
        return { success: false, error: '没有可用的屏幕' };
      }
      // 缩放比按实际抓到的图算（thumbnail 可能被按比例缩放）
      const imgSize = source.thumbnail.getSize();
      const sx = imgSize.width / display.bounds.width;
      const sy = imgSize.height / display.bounds.height;
      const crop = source.thumbnail.crop({
        x: Math.round(rect.x * sx),
        y: Math.round(rect.y * sy),
        width: Math.max(1, Math.round(rect.width * sx)),
        height: Math.max(1, Math.round(rect.height * sy)),
      });
      return {
        success: true,
        data: crop.toPNG().toString('base64'),
        mimeType: 'image/png',
        name: `截图_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.png`,
      };
    } catch (error: any) {
      return { success: false, error: error?.message || '截屏失败' };
    } finally {
      win.show();
      win.focus();
    }
  });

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
    const folder = typeof workspacePath === 'string' ? workspacePath : undefined;
    openAgentWindow(folder);
    const main = getMainWindow();
    if (main && !main.isDestroyed()) {
      setImmediate(() => { if (!main.isDestroyed()) main.hide(); });
    }
    return true;
  });

  ipcMain.handle('window:open-ide', (_event, workspacePath?: string) => {
    let main = getMainWindow();
    if (!main || main.isDestroyed()) main = createMainWindow();
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    const folder = typeof workspacePath === 'string' ? workspacePath : '';
    const target = main;
    const send = () => {
      if (!target.isDestroyed()) target.webContents.send('ide-window:workspace', folder);
    };
    // 等渲染层挂上监听再送，避免 did-finish-load 早于 React effect。
    if (target.webContents.isLoading()) target.webContents.once('did-finish-load', () => setTimeout(send, 600));
    else setTimeout(send, 50);
    const agent = getAgentWindow();
    if (agent && !agent.isDestroyed()) {
      setImmediate(() => { if (!agent.isDestroyed()) agent.hide(); });
    }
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
