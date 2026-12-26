import path from 'node:path';
import { BrowserWindow, app, ipcMain, shell } from 'electron';
import { createStudentApp } from './student-window';
import { createTeacherApp } from './teacher-window';

function parseArg(prefix: string): string | undefined {
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

let launcherWin: BrowserWindow | null = null;

async function openLauncher(): Promise<void> {
  launcherWin = new BrowserWindow({
    width: 760,
    height: 490,
    resizable: false,
    title: '智课通 ClassDeck · 启动选择',
    backgroundColor: '#F3F5F8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await launcherWin.loadFile(path.join(__dirname, '..', 'renderer', 'launcher.html'));
  launcherWin.on('closed', () => {
    launcherWin = null;
  });
}

async function bootMode(mode: 'teacher' | 'student'): Promise<void> {
  if (mode === 'teacher') {
    const portArg = parseArg('--port=');
    await createTeacherApp({ port: portArg ? Number(portArg) : undefined });
  } else {
    const connectArg = parseArg('--connect=');
    let connectHost: string | undefined;
    let connectPort: number | undefined;
    if (connectArg && connectArg.includes(':')) {
      const [h, p] = connectArg.split(':');
      connectHost = h;
      connectPort = Number(p);
    }
    await createStudentApp({
      connectHost,
      connectPort,
      seatNo: parseArg('--seat='),
      name: parseArg('--name='),
      className: parseArg('--class='),
    });
  }
}

app.whenReady().then(async () => {
  ipcMain.handle('app:open-path', async (_e, targetPath: string) => {
    if (!targetPath) return '';
    return shell.openPath(targetPath);
  });

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
  }));

  ipcMain.handle('app:launch-mode', async (_e, mode: 'teacher' | 'student') => {
    await bootMode(mode);
    if (launcherWin && !launcherWin.isDestroyed()) {
      launcherWin.close();
    }
    return true;
  });

  const modeArg = parseArg('--mode=');
  if (modeArg === 'teacher' || modeArg === 'student') {
    await bootMode(modeArg);
  } else {
    await openLauncher();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
