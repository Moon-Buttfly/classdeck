import path from 'node:path';
import {
  BrowserWindow,
  Notification,
  app,
  desktopCapturer,
  dialog,
  ipcMain,
  screen,
  shell,
} from 'electron';
import { StudentClassroomClient } from '../core/student-client';
import {
  COMMON_BROWSER_PROCESSES,
  evaluateProcessPolicy,
  executeWindowsPowerAction,
  inspectWindowsProcesses,
  killWindowsProcess,
  setWindowsInternetBlocked,
} from '../core/win-control';
import { BroadcastMode, PowerActionType, ProcessPolicy } from '../shared/protocol';

export interface StudentWindowOptions {
  connectHost?: string;
  connectPort?: number;
  seatNo?: string;
  name?: string;
  className?: string;
}

export async function createStudentApp(options: StudentWindowOptions = {}) {
  const client = new StudentClassroomClient({
    profile: {
      name: options.name,
      seatNo: options.seatNo,
      className: options.className,
    },
    enableDiscovery: true,
  });

  await client.startDiscovery();

  const display = screen.getPrimaryDisplay().workArea;
  const fullWidth = 390;
  const fullHeight = 620;

  const mainWin = new BrowserWindow({
    width: fullWidth,
    height: fullHeight,
    x: Math.max(20, display.x + display.width - fullWidth - 18),
    y: display.y + 18,
    minWidth: 260,
    minHeight: 54,
    alwaysOnTop: true,
    resizable: true,
    title: '智课通 ClassDeck · 学生端',
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let lockWin: BrowserWindow | null = null;
  let broadcastWin: BrowserWindow | null = null;
  let allowLockClose = false;
  let policyPollTimer: NodeJS.Timeout | null = null;
  let internetBlockedActive = false;
  let internetBlockBrowsersActive = false;
  const lastAlertSentAt = new Map<string, number>();

  const runPolicyCheckOnce = async (policy: ProcessPolicy) => {
    const needBrowserBlock = internetBlockedActive && internetBlockBrowsersActive;
    if (!policy.enabled && !needBrowserBlock) return;
    const running = await inspectWindowsProcesses();

    if (needBrowserBlock) {
      const browserPolicy: ProcessPolicy = {
        enabled: true,
        mode: 'kill',
        blockedProcesses: COMMON_BROWSER_PROCESSES,
        blockedWindowKeywords: [],
      };
      const browserHits = evaluateProcessPolicy(browserPolicy, running);
      for (const hit of browserHits) {
        await killWindowsProcess(hit.processName);
      }
    }

    if (!policy.enabled) return;
    const violations = evaluateProcessPolicy(policy, running);
    const now = Date.now();

    for (const v of violations) {
      const key = `${v.processName}|${v.matchedWindow || ''}`;
      const prev = lastAlertSentAt.get(key) ?? 0;
      if (now - prev < 15000 && policy.mode === 'warn') continue;
      lastAlertSentAt.set(key, now);

      let actionTaken: 'warned' | 'killed' = 'warned';
      if (policy.mode === 'kill') {
        const killed = await killWindowsProcess(v.processName);
        if (killed) actionTaken = 'killed';
      }

      client.reportPolicyAlert({
        matchedProcess: v.matchedProcess,
        matchedWindow: v.matchedWindow,
        actionTaken,
      });

      if (Notification.isSupported()) {
        new Notification({
          title: actionTaken === 'killed' ? '课堂纪律管控：已关闭违规程序' : '课堂纪律提醒',
          body: `检测到 ${v.matchedWindow || v.processName}，请专心听讲完成课堂任务`,
        }).show();
      }
    }
  };

  const syncPolicyPoller = (policy: ProcessPolicy) => {
    if (policyPollTimer) {
      clearInterval(policyPollTimer);
      policyPollTimer = null;
    }
    if (policy.enabled || (internetBlockedActive && internetBlockBrowsersActive)) {
      void runPolicyCheckOnce(policy);
      policyPollTimer = setInterval(() => {
        void runPolicyCheckOnce(client.getSnapshot().processPolicy);
      }, 4000);
    }
  };

  const openOrUpdateLockWindow = (locked: boolean, message: string) => {
    if (!locked) {
      if (lockWin && !lockWin.isDestroyed()) {
        allowLockClose = true;
        lockWin.setKiosk(false);
        lockWin.close();
      }
      lockWin = null;
      return;
    }

    if (!lockWin || lockWin.isDestroyed()) {
      allowLockClose = false;
      lockWin = new BrowserWindow({
        fullscreen: true,
        kiosk: true,
        alwaysOnTop: true,
        frame: false,
        skipTaskbar: true,
        movable: false,
        minimizable: false,
        closable: true,
        backgroundColor: '#0F1722',
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      lockWin.setAlwaysOnTop(true, 'screen-saver');
      lockWin.on('close', (e) => {
        if (!allowLockClose) {
          e.preventDefault();
        }
      });
      void lockWin.loadFile(path.join(__dirname, '..', 'renderer', 'lock.html')).then(() => {
        if (lockWin && !lockWin.isDestroyed()) {
          lockWin.webContents.send('student:lock-data', { message });
        }
      });
    } else {
      lockWin.webContents.send('student:lock-data', { message });
      lockWin.focus();
    }
  };

  const openOrUpdateBroadcastWindow = (
    active: boolean,
    mode: BroadcastMode,
    sourceLabel: string,
  ) => {
    if (!active) {
      if (broadcastWin && !broadcastWin.isDestroyed()) {
        broadcastWin.setKiosk(false);
        broadcastWin.destroy();
      }
      broadcastWin = null;
      return;
    }

    const isFullscreen = mode === 'fullscreen';
    if (!broadcastWin || broadcastWin.isDestroyed()) {
      broadcastWin = new BrowserWindow({
        width: isFullscreen ? display.width : Math.min(1120, Math.round(display.width * 0.78)),
        height: isFullscreen ? display.height : Math.min(680, Math.round(display.height * 0.78)),
        fullscreen: isFullscreen,
        kiosk: isFullscreen,
        alwaysOnTop: true,
        frame: !isFullscreen,
        autoHideMenuBar: true,
        title: `课堂屏幕广播 · ${sourceLabel}`,
        backgroundColor: '#0B111A',
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      if (isFullscreen) {
        broadcastWin.setAlwaysOnTop(true, 'screen-saver');
      }
      void broadcastWin
        .loadFile(path.join(__dirname, '..', 'renderer', 'broadcast.html'))
        .then(() => {
          if (broadcastWin && !broadcastWin.isDestroyed()) {
            broadcastWin.webContents.send('student:broadcast-meta', {
              sourceLabel,
              mode,
            });
          }
        });
      broadcastWin.on('closed', () => {
        broadcastWin = null;
      });
    } else {
      broadcastWin.setFullScreen(isFullscreen);
      broadcastWin.webContents.send('student:broadcast-meta', { sourceLabel, mode });
    }
  };

  client.on('state-changed', (snapshot) => {
    if (!mainWin.isDestroyed()) {
      mainWin.webContents.send('student:state', snapshot);
    }
  });

  client.on('lock-changed', ({ locked, message }: { locked: boolean; message: string }) => {
    openOrUpdateLockWindow(locked, message);
  });

  client.on(
    'broadcast-changed',
    ({ active, mode, sourceLabel }: { active: boolean; mode: BroadcastMode; sourceLabel: string }) => {
      openOrUpdateBroadcastWindow(active, mode, sourceLabel);
    },
  );

  client.on('broadcast-frame', ({ jpegBuffer, ts }: { jpegBuffer: Buffer; ts: number }) => {
    if (broadcastWin && !broadcastWin.isDestroyed()) {
      const dataUrl = `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`;
      broadcastWin.webContents.send('student:broadcast-frame', { dataUrl, ts });
    }
  });

  client.on('open-url', ({ url }: { url: string }) => {
    void shell.openExternal(url);
  });

  client.on(
    'material-saved',
    ({ item, savedPath }: { item: { fileName: string; autoOpen: boolean }; savedPath: string }) => {
      if (Notification.isSupported()) {
        new Notification({
          title: '收到老师下发的课件',
          body: `${item.fileName} 已保存至桌面“课堂资料”`,
        }).show();
      }
      if (item.autoOpen) {
        void shell.openPath(savedPath);
      }
    },
  );

  client.on('teacher-chat', (msg: { from: string; text: string; urgent?: boolean }) => {
    if (Notification.isSupported()) {
      new Notification({
        title: msg.urgent ? `【课堂通知】${msg.from}` : `来自 ${msg.from} 的消息`,
        body: msg.text,
      }).show();
    }
    if (msg.urgent && !mainWin.isDestroyed()) {
      mainWin.show();
      mainWin.focus();
    }
  });

  client.on('exam-changed', (exam) => {
    if (exam?.active && !mainWin.isDestroyed()) {
      mainWin.setSize(fullWidth, fullHeight);
      mainWin.show();
      mainWin.focus();
    }
    if (Notification.isSupported()) {
      new Notification({
        title: exam?.active ? `上机考试开始：${exam.title}` : '上机考试已结束',
        body: exam?.active
          ? `时长 ${exam.durationMinutes} 分钟，请将答卷保存至桌面“${exam.folderName}”目录`
          : '本场考试已结束',
      }).show();
    }
  });

  client.on('quiz-started', (quiz: { question: string }) => {
    if (!mainWin.isDestroyed()) {
      mainWin.setSize(fullWidth, fullHeight);
      mainWin.show();
      mainWin.focus();
    }
    if (Notification.isSupported()) {
      new Notification({
        title: '老师发起了随堂快测',
        body: quiz.question,
      }).show();
    }
  });

  client.on('policy-updated', (policy: ProcessPolicy) => {
    syncPolicyPoller(policy);
  });

  client.on(
    'internet-control-changed',
    async ({
      blocked,
      blockBrowsers,
      allowedDomains,
    }: {
      blocked: boolean;
      blockBrowsers: boolean;
      allowedDomains: string[];
    }) => {
      internetBlockedActive = blocked;
      internetBlockBrowsersActive = blockBrowsers;
      syncPolicyPoller(client.getSnapshot().processPolicy);

      const res = await setWindowsInternetBlocked(blocked, allowedDomains);
      client.reportInternetStatus(blocked && res.ok, res.method);

      if (Notification.isSupported()) {
        new Notification({
          title: blocked ? '教师已开启禁止访问外网' : '教师已恢复正常上网',
          body: blocked
            ? '外网访问已暂时关闭，局域网课堂教学与交作业正常可用'
            : '当前已恢复正常网络连接',
        }).show();
      }
    },
  );

  client.on(
    'power-action',
    ({
      action,
      delaySeconds,
      reason,
    }: {
      action: PowerActionType;
      delaySeconds: number;
      reason?: string;
    }) => {
      if (Notification.isSupported()) {
        new Notification({
          title:
            action === 'cancel_shutdown'
              ? '已取消关机/重启'
              : `老师下发远程${action === 'restart' ? '重启' : '关机'}（${delaySeconds}秒后）`,
          body: reason || '请立即保存当前作业文件',
        }).show();
      }
      void executeWindowsPowerAction(action, delaySeconds, reason);
    },
  );

  client.on(
    'roll-call',
    (data: { studentId: string; studentName: string; seatNo: string }) => {
      const me = client.getSnapshot().profile.studentId === data.studentId;
      if (me && !mainWin.isDestroyed()) {
        mainWin.show();
        mainWin.focus();
      }
      if (Notification.isSupported()) {
        new Notification({
          title: me ? '你被老师点名了！' : '课堂随机点名',
          body: me ? '请准备回答老师的问题' : `抽中同学：${data.seatNo}号 ${data.studentName}`,
        }).show();
      }
    },
  );

  ipcMain.handle('student:get-state', () => client.getSnapshot());
  ipcMain.handle('student:update-profile', (_e, patch) => {
    client.updateProfile(patch || {});
    return client.getSnapshot();
  });
  ipcMain.handle('student:connect', (_e, args: { host: string; port: number }) => {
    client.connect(args.host, Number(args.port) || 29100);
    return true;
  });
  ipcMain.handle('student:disconnect', () => {
    client.disconnect();
    return true;
  });
  ipcMain.handle('student:raise-hand', (_e, args: { raised: boolean; note?: string }) => {
    client.setHandRaised(args.raised, args.note);
    return true;
  });
  ipcMain.handle('student:send-chat', (_e, text: string) => {
    client.sendChat(text);
    return true;
  });
  ipcMain.handle(
    'student:submit-quiz',
    (_e, args: { quizId: string; answers: string[] }) => {
      client.submitQuizAnswer(args.quizId, args.answers);
      return true;
    },
  );
  ipcMain.handle('student:pick-upload-homework', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: '选择要提交的作业文件',
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return client.uploadHomeworkFile(res.filePaths[0]);
  });
  ipcMain.handle('student:upload-homework-path', async (_e, filePath: string) => {
    return client.uploadHomeworkFile(filePath);
  });
  ipcMain.handle('student:exam-collect-now', async () => {
    const exam = client.getSnapshot().activeExam;
    if (!exam) return { uploaded: [], status: 'empty' };
    return client.collectAndUploadExamFiles({
      examId: exam.examId,
      title: exam.title,
      folderName: exam.folderName,
      extensions: exam.extensions,
    });
  });
  ipcMain.handle('student:set-compact', (_e, compact: boolean) => {
    if (mainWin.isDestroyed()) return false;
    const area = screen.getPrimaryDisplay().workArea;
    if (compact) {
      mainWin.setSize(286, 62);
      mainWin.setPosition(Math.max(20, area.x + area.width - 304), area.y + 14);
    } else {
      mainWin.setSize(fullWidth, fullHeight);
      mainWin.setPosition(Math.max(20, area.x + area.width - fullWidth - 18), area.y + 18);
    }
    return true;
  });
  ipcMain.handle('student:set-auto-launch', (_e, enabled: boolean) => {
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        args: ['--mode=student'],
      });
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle('student:get-auto-launch', () => {
    try {
      return Boolean(app.getLoginItemSettings().openAtLogin);
    } catch {
      return false;
    }
  });
  ipcMain.handle('student:get-screen-source', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 16, height: 16 },
    });
    return sources[0]?.id ?? null;
  });
  ipcMain.on(
    'student:thumb-frame',
    (_e, arrBuf: ArrayBuffer, width: number, height: number) => {
      if (!arrBuf) return;
      client.sendThumbnailFrame(Buffer.from(arrBuf), width, height);
    },
  );
  ipcMain.handle('student:emergency-unlock', (_e, passcode: string) => {
    return client.verifyEmergencyUnlock(passcode);
  });

  await mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'student.html'));

  if (options.connectHost && options.connectPort) {
    client.connect(options.connectHost, options.connectPort);
  }

  mainWin.on('closed', () => {
    if (policyPollTimer) {
      clearInterval(policyPollTimer);
      policyPollTimer = null;
    }
    if (internetBlockedActive) {
      internetBlockedActive = false;
      void setWindowsInternetBlocked(false);
    }
    openOrUpdateLockWindow(false, '');
    openOrUpdateBroadcastWindow(false, 'fullscreen', '');
    void client.stop();
  });

  return { window: mainWin, client };
}
