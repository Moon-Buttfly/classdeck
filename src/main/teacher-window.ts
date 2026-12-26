import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, app, desktopCapturer, dialog, ipcMain } from 'electron';
import { TeacherClassroomServer } from '../core/teacher-server';
import { BroadcastMode } from '../shared/protocol';
import { formatDateFolder } from '../shared/utils';

export interface TeacherController {
  window: BrowserWindow;
  server: TeacherClassroomServer;
  dispose: () => Promise<void>;
}

export async function createTeacherApp(options: { port?: number } = {}): Promise<TeacherController> {
  const server = new TeacherClassroomServer({
    port: options.port,
    enableDiscovery: true,
  });
  await server.start();

  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1080,
    minHeight: 680,
    title: '智课通 ClassDeck · 教师端',
    backgroundColor: '#F3F5F8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const sendState = (snapshot: unknown) => {
    if (!win.isDestroyed()) {
      win.webContents.send('teacher:state', snapshot);
    }
  };

  const onState = (snapshot: unknown) => sendState(snapshot);
  const onThumb = (payload: { studentId: string; jpegBuffer: Buffer; ts: number }) => {
    if (win.isDestroyed()) return;
    const dataUrl = `data:image/jpeg;base64,${payload.jpegBuffer.toString('base64')}`;
    win.webContents.send('teacher:student-thumb', {
      studentId: payload.studentId,
      dataUrl,
      ts: payload.ts,
    });
  };

  server.on('state-changed', onState);
  server.on('student-thumbnail', onThumb);

  const registerHandlers = () => {
    ipcMain.handle('teacher:get-state', () => server.getSnapshot());
    ipcMain.handle('teacher:update-settings', (_e, patch) => {
      server.updateSettings(patch || {});
      return server.getSnapshot();
    });
    ipcMain.handle(
      'teacher:set-lock',
      (_e, args: { locked: boolean; message?: string; targetStudentIds?: string[] }) => {
        server.setLockState(args.locked, args.message, args.targetStudentIds);
        return true;
      },
    );
    ipcMain.handle(
      'teacher:set-internet-control',
      (
        _e,
        args: {
          blocked: boolean;
          blockBrowsers?: boolean;
          allowedDomains?: string[];
          targetStudentIds?: string[];
        },
      ) => {
        server.setInternetControl(args);
        return true;
      },
    );
    ipcMain.handle('teacher:get-capture-sources', async () => {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
      });
      return sources.map((s) => ({
        id: s.id,
        name: s.name,
        isScreen: s.id.startsWith('screen:'),
        thumbnail: s.thumbnail.toDataURL(),
      }));
    });
    ipcMain.handle(
      'teacher:start-broadcast',
      (
        _e,
        args: {
          mode?: BroadcastMode;
          sourceLabel?: string;
          targetStudentIds?: string[];
          presenterStudentId?: string;
        },
      ) => {
        server.startBroadcast(args || {});
        return true;
      },
    );
    ipcMain.handle('teacher:stop-broadcast', () => {
      server.stopBroadcast();
      return true;
    });
    ipcMain.on(
      'teacher:broadcast-frame',
      (_e, arrBuf: ArrayBuffer, width: number, height: number) => {
        if (!arrBuf) return;
        const buf = Buffer.from(arrBuf);
        server.pushTeacherBroadcastFrame(buf, width, height);
      },
    );
    ipcMain.handle(
      'teacher:set-student-focus',
      (_e, args: { studentId: string; focused: boolean }) => {
        server.setStudentFocusMonitor(args.studentId, args.focused);
        return true;
      },
    );
    ipcMain.handle(
      'teacher:send-chat',
      (_e, args: { text: string; targetStudentId?: string; urgent?: boolean }) => {
        server.sendTeacherChat(args.text, {
          targetStudentId: args.targetStudentId,
          urgent: args.urgent,
        });
        return true;
      },
    );
    ipcMain.handle(
      'teacher:ack-hand',
      (_e, args: { studentId: string; reply?: string }) => {
        server.acknowledgeHand(args.studentId, args.reply);
        return true;
      },
    );
    ipcMain.handle(
      'teacher:push-url',
      (_e, args: { url: string; title?: string; targetStudentIds?: string[] }) => {
        return server.pushUrlToStudents(args.url, args.title, args.targetStudentIds);
      },
    );
    ipcMain.handle(
      'teacher:pick-distribute-file',
      async (_e, args: { autoOpen?: boolean; targetStudentIds?: string[] }) => {
        const res = await dialog.showOpenDialog(win, {
          title: '选择要下发给学生的课件或素材',
          properties: ['openFile', 'multiSelections'],
        });
        if (res.canceled || res.filePaths.length === 0) return [];
        return res.filePaths.map((fp) =>
          server.distributeFile(fp, {
            autoOpen: Boolean(args.autoOpen),
            targetStudentIds: args.targetStudentIds,
          }),
        );
      },
    );
    ipcMain.handle('teacher:pick-submissions-dir', async () => {
      const res = await dialog.showOpenDialog(win, {
        title: '选择作业自动归档目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      server.updateSettings({ submissionsDir: res.filePaths[0] });
      return res.filePaths[0];
    });
    ipcMain.handle('teacher:start-quiz', (_e, quiz) => server.startQuiz(quiz));
    ipcMain.handle('teacher:stop-quiz', () => {
      server.stopQuiz();
      return true;
    });
    ipcMain.handle('teacher:roll-call', () => server.triggerRandomRollCall());
    ipcMain.handle('teacher:update-process-policy', (_e, policy) =>
      server.updateProcessPolicy(policy || {}),
    );
    ipcMain.handle('teacher:clear-policy-alerts', () => {
      server.clearPolicyAlerts();
      return true;
    });
    ipcMain.handle(
      'teacher:power-action',
      (
        _e,
        args: {
          action: 'shutdown' | 'restart' | 'cancel_shutdown';
          delaySeconds?: number;
          targetStudentIds?: string[];
          reason?: string;
        },
      ) => {
        return server.sendPowerAction(
          args.action,
          args.delaySeconds ?? 15,
          args.targetStudentIds,
          args.reason,
        );
      },
    );
    ipcMain.handle('teacher:register-machine', (_e, input) =>
      server.registerMachineManual(input),
    );
    ipcMain.handle('teacher:remove-machine', (_e, macAddress: string) => {
      server.removeSavedMachine(macAddress);
      return true;
    });
    ipcMain.handle('teacher:wake-machines', (_e, macAddresses?: string[]) =>
      server.wakeMachines(macAddresses),
    );
    ipcMain.handle('teacher:pick-client-installer', async () => {
      const res = await dialog.showOpenDialog(win, {
        title: '选择供局域网分发的学生端程序 (.exe)',
        filters: [{ name: 'Windows 可执行程序', extensions: ['exe'] }],
        properties: ['openFile'],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      server.updateSettings({ clientInstallerPath: res.filePaths[0] });
      return res.filePaths[0];
    });
    ipcMain.handle('teacher:export-deploy-script', async () => {
      const res = await dialog.showSaveDialog(win, {
        title: '导出学生端全自动一键部署脚本',
        defaultPath: 'deploy-student.bat',
        filters: [{ name: 'Windows 批处理脚本', extensions: ['bat'] }],
      });
      if (res.canceled || !res.filePath) return null;
      fs.writeFileSync(res.filePath, server.buildDeployStudentScript(), 'utf8');
      return res.filePath;
    });
    ipcMain.handle('teacher:export-report-csv', async () => {
      const res = await dialog.showSaveDialog(win, {
        title: '导出本节课考勤、作业与快测报表 (Excel CSV)',
        defaultPath: `课堂统计_${formatDateFolder()}.csv`,
        filters: [{ name: 'CSV 表格 (Excel)', extensions: ['csv'] }],
      });
      if (res.canceled || !res.filePath) return null;
      fs.writeFileSync(res.filePath, server.exportClassroomReportCsv(), 'utf8');
      return res.filePath;
    });
    ipcMain.handle('teacher:license-status', () => server.getLicenseStatus());
    ipcMain.handle('teacher:license-activate', (_e, code: string) =>
      server.activateLicense(code),
    );
    ipcMain.handle('teacher:license-deactivate', () => server.deactivateLicense());
    ipcMain.handle('teacher:import-roster', (_e, rawText: string) =>
      server.importRosterText(rawText),
    );
    ipcMain.handle('teacher:remind-missing-homework', (_e, customText?: string) =>
      server.remindMissingHomework(customText),
    );
    ipcMain.handle('teacher:exam-start', (_e, config) => server.startExamMode(config || {}));
    ipcMain.handle('teacher:exam-collect', () => server.triggerExamCollect());
    ipcMain.handle('teacher:exam-stop', (_e, restoreInternet?: boolean) => {
      server.stopExamMode(restoreInternet ?? true);
      return true;
    });
    ipcMain.handle('teacher:spawn-demo-student', () => {
      const info = server.getAddressInfo();
      const seat = String(Math.floor(Math.random() * 45) + 1).padStart(2, '0');
      const names = ['林知行', '陈思远', '周子墨', '吴雨桐', '赵明轩', '孙嘉怡'];
      const pickedName = names[Math.floor(Math.random() * names.length)];
      const flags = [
        '--mode=student',
        `--connect=127.0.0.1:${info.port}`,
        `--seat=${seat}`,
        `--name=${pickedName}`,
      ];
      const args = app.isPackaged ? flags : [app.getAppPath(), ...flags];
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return true;
    });
  };

  registerHandlers();
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'teacher.html'));

  const dispose = async () => {
    server.off('state-changed', onState);
    server.off('student-thumbnail', onThumb);
    await server.stop();
  };

  win.on('closed', () => {
    void dispose();
  });

  return { window: win, server, dispose };
}
