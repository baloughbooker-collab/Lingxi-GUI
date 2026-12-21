import { app, ipcMain, type BrowserWindow } from 'electron';
import { autoUpdater } from 'electron-updater';
import type { UpdaterState } from '../../src/shared/types';

const AUTO_CHECK_DELAY_MS = 15_000;

function toFriendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '未知错误');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|net::/i.test(raw)) {
    return '网络不可用，暂无法检查更新';
  }
  if (/404|Cannot find latest\.yml|No published versions/i.test(raw)) {
    return '暂无已发布的更新版本';
  }
  return raw.slice(0, 140);
}

export interface AppUpdaterController {
  getState(): UpdaterState;
  scheduleAutoCheck(): void;
  checkForUpdates(): Promise<UpdaterState>;
  downloadUpdate(): Promise<UpdaterState>;
  installUpdate(): void;
  dispose(): void;
}

export function createAppUpdater(getWindows: () => Array<BrowserWindow | null | undefined>): AppUpdaterController {
  let state: UpdaterState = {
    status: 'idle',
    currentVersion: app.getVersion(),
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const setState = (next: UpdaterState) => {
    if (disposed) return;
    state = next;
    for (const win of getWindows()) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('updater:state', state);
      }
    }
  };

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;
  if (app.getVersion().includes('-beta')) {
    autoUpdater.channel = 'beta';
    autoUpdater.allowPrerelease = true;
  }

  autoUpdater.on('checking-for-update', () => {
    setState({ status: 'checking', currentVersion: app.getVersion() });
  });

  autoUpdater.on('update-available', (info) => {
    setState({
      status: 'available',
      currentVersion: app.getVersion(),
      version: info.version,
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    setState({
      status: 'up_to_date',
      currentVersion: app.getVersion(),
      version: info.version,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    setState({
      status: 'downloading',
      currentVersion: app.getVersion(),
      version: state.version,
      percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    setState({
      status: 'downloaded',
      currentVersion: app.getVersion(),
      version: info.version,
      percent: 100,
    });
  });

  autoUpdater.on('error', (err) => {
    setState({
      status: 'error',
      currentVersion: app.getVersion(),
      version: state.version,
      error: toFriendlyError(err),
    });
  });

  const checkForUpdates = async (): Promise<UpdaterState> => {
    if (!app.isPackaged) {
      return state;
    }
    if (state.status === 'checking' || state.status === 'downloading') {
      return state;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      setState({
        status: 'error',
        currentVersion: app.getVersion(),
        error: toFriendlyError(err),
      });
    }
    return state;
  };

  const downloadUpdate = async (): Promise<UpdaterState> => {
    if (!app.isPackaged || state.status !== 'available') {
      return state;
    }
    setState({
      status: 'downloading',
      currentVersion: app.getVersion(),
      version: state.version,
      percent: 0,
    });
    try {
      await autoUpdater.downloadUpdate();
    } catch (err) {
      setState({
        status: 'error',
        currentVersion: app.getVersion(),
        version: state.version,
        error: toFriendlyError(err),
      });
    }
    return state;
  };

  const installUpdate = () => {
    if (!app.isPackaged || state.status !== 'downloaded') return;
    autoUpdater.quitAndInstall(false, true);
  };

  ipcMain.handle('updater:get-state', () => state);
  ipcMain.handle('updater:check', () => checkForUpdates());
  ipcMain.handle('updater:download', () => downloadUpdate());
  ipcMain.handle('updater:install', () => {
    installUpdate();
    return { ok: state.status === 'downloaded' };
  });

  return {
    getState: () => state,
    scheduleAutoCheck: () => {
      if (!app.isPackaged || timer || disposed) return;
      timer = setTimeout(() => {
        timer = null;
        void checkForUpdates();
      }, AUTO_CHECK_DELAY_MS);
    },
    checkForUpdates,
    downloadUpdate,
    installUpdate,
    dispose: () => {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      autoUpdater.removeAllListeners();
      ipcMain.removeHandler('updater:get-state');
      ipcMain.removeHandler('updater:check');
      ipcMain.removeHandler('updater:download');
      ipcMain.removeHandler('updater:install');
    },
  };
}
