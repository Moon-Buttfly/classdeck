import { contextBridge, ipcRenderer } from 'electron';

const api = {
  // Launcher
  launchMode: (mode: 'teacher' | 'student') => ipcRenderer.invoke('app:launch-mode', mode),
  getAppInfo: () => ipcRenderer.invoke('app:info'),

  // Teacher API
  teacher: {
    getState: () => ipcRenderer.invoke('teacher:get-state'),
    updateSettings: (patch: Record<string, unknown>) =>
      ipcRenderer.invoke('teacher:update-settings', patch),
    setLock: (locked: boolean, message?: string, targetStudentIds?: string[]) =>
      ipcRenderer.invoke('teacher:set-lock', { locked, message, targetStudentIds }),
    setInternetControl: (args: {
      blocked: boolean;
      blockBrowsers?: boolean;
      allowedDomains?: string[];
      targetStudentIds?: string[];
    }) => ipcRenderer.invoke('teacher:set-internet-control', args),
    getCaptureSources: () => ipcRenderer.invoke('teacher:get-capture-sources'),
    startBroadcast: (options: Record<string, unknown>) =>
      ipcRenderer.invoke('teacher:start-broadcast', options),
    stopBroadcast: () => ipcRenderer.invoke('teacher:stop-broadcast'),
    pushBroadcastFrame: (jpegArrayBuffer: ArrayBuffer, width: number, height: number) =>
      ipcRenderer.send('teacher:broadcast-frame', jpegArrayBuffer, width, height),
    setStudentFocus: (studentId: string, focused: boolean) =>
      ipcRenderer.invoke('teacher:set-student-focus', { studentId, focused }),
    sendChat: (text: string, options?: { targetStudentId?: string; urgent?: boolean }) =>
      ipcRenderer.invoke('teacher:send-chat', { text, ...options }),
    ackHand: (studentId: string, reply?: string) =>
      ipcRenderer.invoke('teacher:ack-hand', { studentId, reply }),
    pushUrl: (url: string, title?: string, targetStudentIds?: string[]) =>
      ipcRenderer.invoke('teacher:push-url', { url, title, targetStudentIds }),
    pickAndDistributeFile: (autoOpen: boolean, targetStudentIds?: string[]) =>
      ipcRenderer.invoke('teacher:pick-distribute-file', { autoOpen, targetStudentIds }),
    pickSubmissionsDir: () => ipcRenderer.invoke('teacher:pick-submissions-dir'),
    openPath: (targetPath: string) => ipcRenderer.invoke('app:open-path', targetPath),
    startQuiz: (quiz: Record<string, unknown>) => ipcRenderer.invoke('teacher:start-quiz', quiz),
    stopQuiz: () => ipcRenderer.invoke('teacher:stop-quiz'),
    rollCall: () => ipcRenderer.invoke('teacher:roll-call'),
    spawnDemoStudent: () => ipcRenderer.invoke('teacher:spawn-demo-student'),
    updateProcessPolicy: (policy: Record<string, unknown>) =>
      ipcRenderer.invoke('teacher:update-process-policy', policy),
    clearPolicyAlerts: () => ipcRenderer.invoke('teacher:clear-policy-alerts'),
    sendPowerAction: (args: {
      action: 'shutdown' | 'restart' | 'cancel_shutdown';
      delaySeconds?: number;
      targetStudentIds?: string[];
      reason?: string;
    }) => ipcRenderer.invoke('teacher:power-action', args),
    registerMachineManual: (input: { seatNo: string; name?: string; hostname?: string; macAddress: string }) =>
      ipcRenderer.invoke('teacher:register-machine', input),
    removeSavedMachine: (macAddress: string) =>
      ipcRenderer.invoke('teacher:remove-machine', macAddress),
    wakeMachines: (macAddresses?: string[]) =>
      ipcRenderer.invoke('teacher:wake-machines', macAddresses),
    pickClientInstaller: () => ipcRenderer.invoke('teacher:pick-client-installer'),
    exportDeployScript: () => ipcRenderer.invoke('teacher:export-deploy-script'),
    exportReportCsv: () => ipcRenderer.invoke('teacher:export-report-csv'),
    getLicenseStatus: () => ipcRenderer.invoke('teacher:license-status'),
    activateLicense: (code: string) => ipcRenderer.invoke('teacher:license-activate', code),
    deactivateLicense: () => ipcRenderer.invoke('teacher:license-deactivate'),
    importRosterText: (rawText: string) => ipcRenderer.invoke('teacher:import-roster', rawText),
    remindMissingHomework: (customText?: string) =>
      ipcRenderer.invoke('teacher:remind-missing-homework', customText),
    startExamMode: (config: Record<string, unknown>) =>
      ipcRenderer.invoke('teacher:exam-start', config),
    triggerExamCollect: () => ipcRenderer.invoke('teacher:exam-collect'),
    stopExamMode: (restoreInternet?: boolean) =>
      ipcRenderer.invoke('teacher:exam-stop', restoreInternet),
    onState: (cb: (state: unknown) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, state: unknown) => cb(state);
      ipcRenderer.on('teacher:state', listener);
      return () => ipcRenderer.removeListener('teacher:state', listener);
    },
    onStudentThumb: (
      cb: (data: { studentId: string; dataUrl: string; ts: number }) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        data: { studentId: string; dataUrl: string; ts: number },
      ) => cb(data);
      ipcRenderer.on('teacher:student-thumb', listener);
      return () => ipcRenderer.removeListener('teacher:student-thumb', listener);
    },
  },

  // Student API
  student: {
    getState: () => ipcRenderer.invoke('student:get-state'),
    updateProfile: (patch: { name?: string; seatNo?: string; className?: string }) =>
      ipcRenderer.invoke('student:update-profile', patch),
    connect: (host: string, port: number) =>
      ipcRenderer.invoke('student:connect', { host, port }),
    disconnect: () => ipcRenderer.invoke('student:disconnect'),
    setHandRaised: (raised: boolean, note?: string) =>
      ipcRenderer.invoke('student:raise-hand', { raised, note }),
    sendChat: (text: string) => ipcRenderer.invoke('student:send-chat', text),
    submitQuizAnswer: (quizId: string, answers: string[]) =>
      ipcRenderer.invoke('student:submit-quiz', { quizId, answers }),
    pickAndUploadHomework: () => ipcRenderer.invoke('student:pick-upload-homework'),
    uploadHomeworkByPath: (filePath: string) =>
      ipcRenderer.invoke('student:upload-homework-path', filePath),
    manualCollectExamNow: () => ipcRenderer.invoke('student:exam-collect-now'),
    setCompactMode: (compact: boolean) =>
      ipcRenderer.invoke('student:set-compact', compact),
    setAutoLaunch: (enabled: boolean) =>
      ipcRenderer.invoke('student:set-auto-launch', enabled),
    getAutoLaunch: () => ipcRenderer.invoke('student:get-auto-launch'),
    getPrimaryScreenSourceId: () => ipcRenderer.invoke('student:get-screen-source'),
    sendThumbFrame: (jpegArrayBuffer: ArrayBuffer, width: number, height: number) =>
      ipcRenderer.send('student:thumb-frame', jpegArrayBuffer, width, height),
    openPath: (targetPath: string) => ipcRenderer.invoke('app:open-path', targetPath),
    verifyEmergencyUnlock: (passcode: string) =>
      ipcRenderer.invoke('student:emergency-unlock', passcode),
    onState: (cb: (state: unknown) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, state: unknown) => cb(state);
      ipcRenderer.on('student:state', listener);
      return () => ipcRenderer.removeListener('student:state', listener);
    },
    onLockData: (cb: (data: { message: string }) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, data: { message: string }) => cb(data);
      ipcRenderer.on('student:lock-data', listener);
      return () => ipcRenderer.removeListener('student:lock-data', listener);
    },
    onBroadcastFrame: (cb: (data: { dataUrl: string; ts: number }) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        data: { dataUrl: string; ts: number },
      ) => cb(data);
      ipcRenderer.on('student:broadcast-frame', listener);
      return () => ipcRenderer.removeListener('student:broadcast-frame', listener);
    },
    onBroadcastMeta: (cb: (data: { sourceLabel: string; mode: string }) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        data: { sourceLabel: string; mode: string },
      ) => cb(data);
      ipcRenderer.on('student:broadcast-meta', listener);
      return () => ipcRenderer.removeListener('student:broadcast-meta', listener);
    },
  },
};

contextBridge.exposeInMainWorld('classdeck', api);
