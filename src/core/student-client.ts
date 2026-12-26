import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  BinaryFrameType,
  BroadcastMode,
  DEFAULT_DISCOVERY_PORT,
  DiscoveryBeacon,
  ExamConfig,
  MaterialItem,
  PowerActionType,
  ProcessPolicy,
  QuizDefinition,
  StudentProfile,
  StudentToTeacherMessage,
  TeacherToStudentMessage,
  decodeBinaryFrame,
  encodeBinaryFrame,
  safeParseJsonMessage,
} from '../shared/protocol';
import {
  detectSeatNoFromHostOrIp,
  formatDateFolder,
  generateId,
  getDefaultDesktopSubdir,
  getPrimaryMacAddress,
  hashUnlockCode,
  resolveUniqueFilePath,
  sanitizeFileName,
} from '../shared/utils';
import { StudentDiscoveryListener } from './discovery';
import { DEFAULT_PROCESS_POLICY } from './win-control';

export interface StudentClientOptions {
  profile: Partial<StudentProfile>;
  downloadDir?: string;
  examBaseDir?: string;
  profileStorePath?: string;
  discoveryPort?: number;
  enableDiscovery?: boolean;
}

export interface ReceivedMaterialRecord extends MaterialItem {
  status: 'downloading' | 'saved' | 'error';
  savedPath?: string;
  error?: string;
}

export class StudentClassroomClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private discovery: StudentDiscoveryListener | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private manualDisconnect = false;

  private profile: StudentProfile;
  private downloadDir: string;
  private profileStorePath: string;
  private discoveryPort: number;
  private enableDiscovery: boolean;

  private targetHost = '';
  private targetPort = 0;
  private connected = false;
  private roomName = '';
  private teacherName = '';
  private locked = false;
  private lockMessage = '';
  private unlockCodeHash = '';
  private internetBlocked = false;
  private internetBlockBrowsers = true;
  private internetAllowedDomains: string[] = [];
  private broadcasting = false;
  private broadcastMode: BroadcastMode = 'fullscreen';
  private broadcastSourceLabel = '';
  private handRaised = false;
  private monitorConfig = { intervalMs: 2500, quality: 0.55, maxWidth: 420 };
  private activeQuiz: QuizDefinition | null = null;
  private activeExam: ExamConfig | null = null;
  private examBaseDir: string;
  private submittedQuizIds = new Set<string>();
  private receivedMaterials = new Map<string, ReceivedMaterialRecord>();
  private messages: Array<{ id: string; from: string; text: string; urgent?: boolean; ts: number; self?: boolean }> = [];
  private submissions: Array<{ fileName: string; savedName: string; ts: number }> = [];
  private discoveredRooms: DiscoveryBeacon[] = [];
  private processPolicy: ProcessPolicy = {
    ...DEFAULT_PROCESS_POLICY,
    blockedProcesses: [...DEFAULT_PROCESS_POLICY.blockedProcesses],
    blockedWindowKeywords: [...DEFAULT_PROCESS_POLICY.blockedWindowKeywords],
  };
  private thumbSeq = 0;

  constructor(options: StudentClientOptions) {
    super();
    const defaultProfileDir =
      process.platform === 'win32' && fs.existsSync('D:\\')
        ? path.join('D:\\', 'ClassDeck')
        : path.join(process.env.APPDATA || os.homedir(), 'ClassDeck');
    this.profileStorePath =
      options.profileStorePath ?? path.join(defaultProfileDir, 'student-profile.json');
    const saved = this.loadSavedProfile();
    const detectedSeat = detectSeatNoFromHostOrIp();
    this.profile = {
      studentId: options.profile.studentId || saved.studentId || generateId('stu'),
      name: options.profile.name || saved.name || os.userInfo().username || '学生',
      seatNo: options.profile.seatNo || saved.seatNo || detectedSeat,
      className: options.profile.className || saved.className || '七年级1班',
      hostname: options.profile.hostname || os.hostname(),
      osVersion: options.profile.osVersion || `${os.type()} ${os.release()}`,
      macAddress: options.profile.macAddress || getPrimaryMacAddress(),
    };
    this.downloadDir =
      options.downloadDir ??
      getDefaultDesktopSubdir('课堂资料', formatDateFolder());
    this.examBaseDir = options.examBaseDir ?? getDefaultDesktopSubdir();
    this.discoveryPort = options.discoveryPort ?? DEFAULT_DISCOVERY_PORT;
    this.enableDiscovery = options.enableDiscovery ?? true;
  }

  private loadSavedProfile(): Partial<Pick<StudentProfile, 'studentId' | 'name' | 'seatNo' | 'className'>> {
    try {
      if (!this.profileStorePath || !fs.existsSync(this.profileStorePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.profileStorePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private persistProfile(): void {
    try {
      if (!this.profileStorePath) return;
      fs.mkdirSync(path.dirname(this.profileStorePath), { recursive: true });
      fs.writeFileSync(
        this.profileStorePath,
        JSON.stringify(
          {
            studentId: this.profile.studentId,
            name: this.profile.name,
            seatNo: this.profile.seatNo,
            className: this.profile.className,
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // Ignore profile save failures on read-only paths
    }
  }

  async startDiscovery(): Promise<void> {
    if (!this.enableDiscovery || this.discovery) return;
    this.discovery = new StudentDiscoveryListener(this.discoveryPort);
    this.discovery.on('rooms', (rooms: DiscoveryBeacon[]) => {
      this.discoveredRooms = rooms;
      this.emitState();
    });
    this.discovery.on('error', () => {
      // Non-fatal if another student instance already bound the UDP port on the same machine
    });
    try {
      await this.discovery.start();
    } catch {
      this.discovery = null;
    }
  }

  updateProfile(patch: Partial<Pick<StudentProfile, 'name' | 'seatNo' | 'className'>>): void {
    if (patch.name?.trim()) this.profile.name = patch.name.trim();
    if (patch.seatNo?.trim()) this.profile.seatNo = patch.seatNo.trim();
    if (patch.className?.trim()) this.profile.className = patch.className.trim();
    this.persistProfile();
    if (this.connected) {
      this.sendJson({ type: 'student:register', payload: this.profile });
    }
    this.emitState();
  }

  connect(host: string, port: number): void {
    this.manualDisconnect = false;
    this.targetHost = host.trim();
    this.targetPort = port;
    this.clearReconnect();
    this.openSocket();
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnect();
    this.stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Student disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    // Safety guardrail: unlock screen and restore internet when disconnected intentionally
    this.setLocalLock(false, '');
    this.setLocalInternet(false, false, []);
    this.setLocalBroadcast(false, 'fullscreen', '');
    this.emitState();
  }

  async stop(): Promise<void> {
    this.disconnect();
    if (this.discovery) {
      await this.discovery.stop();
      this.discovery = null;
    }
  }

  getSnapshot() {
    return {
      profile: { ...this.profile },
      connected: this.connected,
      targetHost: this.targetHost,
      targetPort: this.targetPort,
      roomName: this.roomName,
      teacherName: this.teacherName,
      locked: this.locked,
      lockMessage: this.lockMessage,
      internetBlocked: this.internetBlocked,
      internetBlockBrowsers: this.internetBlockBrowsers,
      internetAllowedDomains: [...this.internetAllowedDomains],
      broadcasting: this.broadcasting,
      broadcastMode: this.broadcastMode,
      broadcastSourceLabel: this.broadcastSourceLabel,
      handRaised: this.handRaised,
      monitorConfig: { ...this.monitorConfig },
      activeQuiz: this.activeQuiz,
      activeExam: this.activeExam,
      examDirPath: this.activeExam ? this.getExamWorkDir(this.activeExam.folderName) : '',
      quizAlreadySubmitted: this.activeQuiz ? this.submittedQuizIds.has(this.activeQuiz.quizId) : false,
      materials: Array.from(this.receivedMaterials.values()).sort((a, b) => b.createdAt - a.createdAt),
      messages: [...this.messages].slice(-100),
      submissions: [...this.submissions].slice(-50),
      discoveredRooms: [...this.discoveredRooms],
      downloadDir: this.downloadDir,
      processPolicy: {
        ...this.processPolicy,
        blockedProcesses: [...this.processPolicy.blockedProcesses],
        blockedWindowKeywords: [...this.processPolicy.blockedWindowKeywords],
      },
    };
  }

  reportPolicyAlert(input: {
    matchedProcess?: string;
    matchedWindow?: string;
    actionTaken: 'warned' | 'killed';
  }): void {
    this.sendJson({
      type: 'student:policy_alert',
      payload: {
        matchedProcess: input.matchedProcess,
        matchedWindow: input.matchedWindow,
        actionTaken: input.actionTaken,
        ts: Date.now(),
      },
    });
  }

  reportInternetStatus(
    blocked: boolean,
    method: 'firewall' | 'proxy' | 'none',
    error?: string,
  ): void {
    this.sendJson({
      type: 'student:internet_status',
      payload: { blocked, method, error },
    });
  }

  verifyEmergencyUnlock(passcode: string): boolean {
    if (!this.unlockCodeHash) {
      this.setLocalLock(false, '');
      return true;
    }
    if (hashUnlockCode(passcode) === this.unlockCodeHash) {
      this.setLocalLock(false, '');
      return true;
    }
    return false;
  }

  setHandRaised(raised: boolean, note?: string): void {
    this.handRaised = raised;
    this.sendJson({
      type: 'student:raise_hand',
      payload: { raised, note },
    });
    this.emitState();
  }

  sendChat(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.sendJson({ type: 'student:chat', payload: { text: clean } });
    this.messages.push({
      id: generateId('m'),
      from: '我',
      text: clean,
      ts: Date.now(),
      self: true,
    });
    this.emitState();
  }

  submitQuizAnswer(quizId: string, answers: string[]): void {
    if (!answers.length) return;
    this.sendJson({
      type: 'student:quiz_answer',
      payload: { quizId, answers },
    });
    this.submittedQuizIds.add(quizId);
    this.emitState();
  }

  sendThumbnailFrame(jpegBuffer: Buffer, width?: number, height?: number): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > 512 * 1024) return;
    this.thumbSeq += 1;
    const packet = encodeBinaryFrame(
      BinaryFrameType.StudentThumbnail,
      {
        studentId: this.profile.studentId,
        width,
        height,
        ts: Date.now(),
        seq: this.thumbSeq,
      },
      jpegBuffer,
    );
    this.ws.send(packet);
  }

  getExamWorkDir(folderName = '考试作答'): string {
    return path.join(this.examBaseDir, sanitizeFileName(folderName, '考试作答'));
  }

  ensureExamWorkDir(folderName = '考试作答'): string {
    const dir = this.getExamWorkDir(folderName);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async collectAndUploadExamFiles(payload: {
    examId: string;
    title: string;
    folderName: string;
    extensions: string[];
  }): Promise<{ uploaded: string[]; status: 'collected' | 'empty' | 'error' }> {
    const dir = this.ensureExamWorkDir(payload.folderName);
    const allowedExts = new Set((payload.extensions || []).map((e) => e.toLowerCase()));
    const uploaded: string[] = [];

    this.sendJson({
      type: 'student:exam_collect_status',
      payload: {
        examId: payload.examId,
        status: 'collecting',
        fileCount: 0,
        files: [],
      },
    });

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const candidates = entries
        .filter((e) => e.isFile() && !e.name.startsWith('~$') && !e.name.startsWith('.'))
        .filter((e) => allowedExts.size === 0 || allowedExts.has(path.extname(e.name).toLowerCase()))
        .map((e) => path.join(dir, e.name))
        .slice(0, 20);

      if (candidates.length === 0) {
        this.sendJson({
          type: 'student:exam_collect_status',
          payload: {
            examId: payload.examId,
            status: 'empty',
            fileCount: 0,
            files: [],
          },
        });
        return { uploaded, status: 'empty' };
      }

      for (const fp of candidates) {
        const res = await this.uploadHomeworkFile(fp, { examTitle: payload.title });
        uploaded.push(res.savedName);
      }

      this.sendJson({
        type: 'student:exam_collect_status',
        payload: {
          examId: payload.examId,
          status: 'collected',
          fileCount: uploaded.length,
          files: uploaded,
        },
      });
      this.messages.push({
        id: generateId('m'),
        from: '自动收卷',
        text: `考试《${payload.title}》已完成自动收卷，共提交 ${uploaded.length} 份作答文件`,
        urgent: true,
        ts: Date.now(),
      });
      this.emitState();
      return { uploaded, status: 'collected' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendJson({
        type: 'student:exam_collect_status',
        payload: {
          examId: payload.examId,
          status: 'error',
          fileCount: uploaded.length,
          files: uploaded,
          error: msg,
        },
      });
      return { uploaded, status: 'error' };
    }
  }

  uploadHomeworkFile(
    localFilePath: string,
    options: { examTitle?: string } = {},
  ): Promise<{ savedName: string }> {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.targetHost || !this.targetPort) {
        reject(new Error('尚未连接到教师端'));
        return;
      }
      if (!fs.existsSync(localFilePath)) {
        reject(new Error('选择的文件不存在'));
        return;
      }
      const stat = fs.statSync(localFilePath);
      const fileName = sanitizeFileName(path.basename(localFilePath));
      const examQuery = options.examTitle
        ? `&examTitle=${encodeURIComponent(options.examTitle)}`
        : '';
      const req = http.request(
        {
          hostname: this.targetHost,
          port: this.targetPort,
          path: `/api/submissions?studentId=${encodeURIComponent(this.profile.studentId)}&fileName=${encodeURIComponent(fileName)}&className=${encodeURIComponent(this.profile.className)}&seatNo=${encodeURIComponent(this.profile.seatNo)}&studentName=${encodeURIComponent(this.profile.name)}${examQuery}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'X-Student-Id': this.profile.studentId,
            'X-File-Name': encodeURIComponent(fileName),
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk.toString('utf8');
          });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                const parsed = JSON.parse(body);
                const savedName = parsed.submission?.savedName || fileName;
                this.submissions.unshift({ fileName, savedName, ts: Date.now() });
                this.emitState();
                resolve({ savedName });
              } catch {
                resolve({ savedName: fileName });
              }
            } else {
              reject(new Error(body || `上传失败 (${res.statusCode})`));
            }
          });
        },
      );
      req.on('error', reject);
      fs.createReadStream(localFilePath).pipe(req);
    });
  }

  private openSocket(): void {
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    const url = `ws://${this.targetHost}:${this.targetPort}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.sendJson({ type: 'student:register', payload: this.profile });
      this.startHeartbeat();
      this.emitState();
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const decoded = decodeBinaryFrame(buf);
        if (
          decoded &&
          (decoded.type === BinaryFrameType.TeacherBroadcast ||
            decoded.type === BinaryFrameType.StudentDemoBroadcast)
        ) {
          this.emit('broadcast-frame', {
            jpegBuffer: decoded.payload,
            width: decoded.meta.width,
            height: decoded.meta.height,
            ts: decoded.meta.ts,
          });
        }
        return;
      }

      const parsed = safeParseJsonMessage(data.toString('utf8')) as TeacherToStudentMessage | null;
      if (!parsed) return;
      this.handleTeacherMessage(parsed);
    });

    ws.on('close', () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.stopHeartbeat();
      if (wasConnected) {
        // Auto-release broadcast, lock & internet restriction on unexpected server drop so students are never stranded
        this.setLocalBroadcast(false, 'fullscreen', '');
        this.setLocalLock(false, '');
        this.setLocalInternet(false, false, []);
      }
      this.emitState();
      if (!this.manualDisconnect) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', () => {
      // Error is always followed by close
    });
  }

  private handleTeacherMessage(msg: TeacherToStudentMessage): void {
    switch (msg.type) {
      case 'teacher:welcome':
        this.roomName = msg.payload.roomName;
        this.teacherName = msg.payload.teacherName;
        this.unlockCodeHash = msg.payload.unlockCodeHash;
        this.monitorConfig.intervalMs = msg.payload.thumbIntervalMs;
        this.activeQuiz = msg.payload.activeQuiz;
        this.setLocalLock(msg.payload.locked, msg.payload.lockMessage);
        this.setLocalBroadcast(
          msg.payload.broadcasting,
          msg.payload.broadcastMode,
          msg.payload.broadcastSourceLabel,
        );
        for (const mat of msg.payload.materials) {
          if (!this.receivedMaterials.has(mat.transferId)) {
            this.receivedMaterials.set(mat.transferId, { ...mat, status: 'saved' });
          }
        }
        if (msg.payload.processPolicy) {
          this.processPolicy = msg.payload.processPolicy;
          this.emit('policy-updated', this.processPolicy);
        }
        this.setLocalInternet(
          Boolean(msg.payload.internetBlocked),
          Boolean(msg.payload.internetBlockBrowsers),
          msg.payload.internetAllowedDomains || [],
        );
        this.activeExam = msg.payload.activeExam ?? null;
        if (this.activeExam?.active) {
          this.ensureExamWorkDir(this.activeExam.folderName);
          this.emit('exam-changed', this.activeExam);
        }
        this.emitState();
        break;
      case 'teacher:lock':
        this.unlockCodeHash = msg.payload.unlockCodeHash;
        this.setLocalLock(msg.payload.locked, msg.payload.message);
        this.emitState();
        break;
      case 'teacher:broadcast_state':
        this.setLocalBroadcast(
          msg.payload.active,
          msg.payload.mode,
          msg.payload.sourceLabel,
        );
        this.emitState();
        break;
      case 'teacher:monitor_config':
        this.monitorConfig = { ...msg.payload };
        this.emit('monitor-config', this.monitorConfig);
        this.emitState();
        break;
      case 'teacher:chat':
        this.messages.push({
          id: generateId('m'),
          from: msg.payload.from,
          text: msg.payload.text,
          urgent: msg.payload.urgent,
          ts: msg.payload.ts,
        });
        this.emit('teacher-chat', msg.payload);
        this.emitState();
        break;
      case 'teacher:open_url':
        this.emit('open-url', msg.payload);
        this.messages.push({
          id: generateId('m'),
          from: '课堂链接',
          text: `${msg.payload.title ? `${msg.payload.title}：` : ''}${msg.payload.url}`,
          ts: Date.now(),
        });
        this.emitState();
        break;
      case 'teacher:file_distribute':
        void this.downloadMaterial(msg.payload);
        break;
      case 'teacher:quiz_start':
        this.activeQuiz = msg.payload;
        this.emit('quiz-started', msg.payload);
        this.emitState();
        break;
      case 'teacher:quiz_stop':
        if (this.activeQuiz && this.activeQuiz.quizId === msg.payload.quizId) {
          this.activeQuiz = { ...this.activeQuiz, active: false };
          this.emitState();
        }
        break;
      case 'teacher:roll_call':
        this.emit('roll-call', msg.payload);
        this.messages.push({
          id: generateId('m'),
          from: '随机点名',
          text:
            msg.payload.studentId === this.profile.studentId
              ? '你被老师抽中回答问题！'
              : `本轮抽中：${msg.payload.seatNo}号 ${msg.payload.studentName}`,
          urgent: msg.payload.studentId === this.profile.studentId,
          ts: msg.payload.ts,
        });
        this.emitState();
        break;
      case 'teacher:hand_ack':
        this.handRaised = false;
        this.emitState();
        break;
      case 'teacher:kick':
        this.disconnect();
        break;
      case 'teacher:policy_update':
        this.processPolicy = msg.payload;
        this.emit('policy-updated', this.processPolicy);
        this.emitState();
        break;
      case 'teacher:power_action': {
        const { action, delaySeconds, reason } = msg.payload as {
          action: PowerActionType;
          delaySeconds: number;
          reason?: string;
        };
        this.messages.push({
          id: generateId('m'),
          from: '电源管控',
          text:
            action === 'cancel_shutdown'
              ? '教师已取消定时关机/重启计划'
              : `教师下发${action === 'restart' ? '重启' : '关机'}指令（${delaySeconds}秒后执行）：${reason || '请保存作业'}`,
          urgent: true,
          ts: Date.now(),
        });
        this.emit('power-action', msg.payload);
        this.emitState();
        break;
      }
      case 'teacher:internet_control': {
        this.setLocalInternet(
          Boolean(msg.payload.blocked),
          Boolean(msg.payload.blockBrowsers),
          msg.payload.allowedDomains || [],
        );
        this.messages.push({
          id: generateId('m'),
          from: '网络管控',
          text: msg.payload.blocked
            ? '教师已开启禁止访问外网（局域网交作业与课堂教学正常）'
            : '教师已恢复正常上网权限',
          urgent: msg.payload.blocked,
          ts: Date.now(),
        });
        this.emitState();
        break;
      }
      case 'teacher:exam_state': {
        this.activeExam = msg.payload;
        if (this.activeExam?.active) {
          const dir = this.ensureExamWorkDir(this.activeExam.folderName);
          this.messages.push({
            id: generateId('m'),
            from: '上机考试',
            text: `考试《${this.activeExam.title}》已开始（时长 ${this.activeExam.durationMinutes} 分钟），请将作答文件保存到：${dir}`,
            urgent: true,
            ts: Date.now(),
          });
        } else {
          this.messages.push({
            id: generateId('m'),
            from: '上机考试',
            text: '本场上机考试已结束',
            ts: Date.now(),
          });
        }
        this.emit('exam-changed', this.activeExam);
        this.emitState();
        break;
      }
      case 'teacher:exam_collect': {
        void this.collectAndUploadExamFiles(msg.payload);
        break;
      }
    }
  }

  private async downloadMaterial(item: MaterialItem): Promise<void> {
    const record: ReceivedMaterialRecord = { ...item, status: 'downloading' };
    this.receivedMaterials.set(item.transferId, record);
    this.sendJson({
      type: 'student:file_status',
      payload: { transferId: item.transferId, status: 'downloading' },
    });
    this.emitState();

    const savePath = resolveUniqueFilePath(this.downloadDir, item.fileName);

    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          {
            hostname: this.targetHost,
            port: this.targetPort,
            path: item.downloadPath,
          },
          (res) => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`HTTP ${res.statusCode}`));
              res.resume();
              return;
            }
            const ws = fs.createWriteStream(savePath);
            res.pipe(ws);
            ws.on('finish', () => ws.close(() => resolve()));
            ws.on('error', reject);
          },
        );
        req.on('error', reject);
      });

      record.status = 'saved';
      record.savedPath = savePath;
      this.sendJson({
        type: 'student:file_status',
        payload: { transferId: item.transferId, status: 'saved', savedPath: savePath },
      });
      this.emit('material-saved', { item, savedPath: savePath });
      this.emitState();
    } catch (err) {
      fs.rmSync(savePath, { force: true });
      const message = err instanceof Error ? err.message : String(err);
      record.status = 'error';
      record.error = message;
      this.sendJson({
        type: 'student:file_status',
        payload: { transferId: item.transferId, status: 'error', error: message },
      });
      this.emitState();
    }
  }

  private setLocalLock(locked: boolean, message: string): void {
    const changed = this.locked !== locked || this.lockMessage !== message;
    this.locked = locked;
    this.lockMessage = message;
    if (changed) {
      this.emit('lock-changed', { locked, message });
    }
  }

  private setLocalInternet(
    blocked: boolean,
    blockBrowsers: boolean,
    allowedDomains: string[],
  ): void {
    const domainsChanged =
      allowedDomains.join(',') !== this.internetAllowedDomains.join(',');
    const changed =
      this.internetBlocked !== blocked ||
      this.internetBlockBrowsers !== blockBrowsers ||
      domainsChanged;
    this.internetBlocked = blocked;
    this.internetBlockBrowsers = blockBrowsers;
    this.internetAllowedDomains = [...allowedDomains];
    if (changed) {
      this.emit('internet-control-changed', {
        blocked,
        blockBrowsers,
        allowedDomains: [...allowedDomains],
      });
    }
  }

  private setLocalBroadcast(active: boolean, mode: BroadcastMode, sourceLabel: string): void {
    const changed =
      this.broadcasting !== active ||
      this.broadcastMode !== mode ||
      this.broadcastSourceLabel !== sourceLabel;
    this.broadcasting = active;
    this.broadcastMode = mode;
    this.broadcastSourceLabel = sourceLabel;
    if (changed) {
      this.emit('broadcast-changed', { active, mode, sourceLabel });
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendJson({
        type: 'student:heartbeat',
        payload: { ts: Date.now() },
      });
    }, 5000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualDisconnect && this.targetHost && this.targetPort) {
        this.openSocket();
      }
    }, 3000);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJson(msg: StudentToTeacherMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private emitState(): void {
    this.emit('state-changed', this.getSnapshot());
  }
}
