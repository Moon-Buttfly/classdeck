import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import {
  BinaryFrameType,
  BroadcastMode,
  ChatLogEntry,
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_SERVER_PORT,
  ExamCollectStudentStatus,
  ExamConfig,
  MaterialItem,
  PolicyAlertRecord,
  PowerActionType,
  ProcessPolicy,
  QuizDefinition,
  QuizSummary,
  SavedMachineRecord,
  StudentRecord,
  StudentToTeacherMessage,
  SubmissionRecord,
  TeacherToStudentMessage,
  decodeBinaryFrame,
  encodeBinaryFrame,
  safeParseJsonMessage,
} from '../shared/protocol';
import {
  buildSubmissionFileName,
  escapeCsvCell,
  formatDateFolder,
  generateId,
  getDefaultDesktopSubdir,
  getLocalIPv4Addresses,
  hashUnlockCode,
  isValidHttpUrl,
  normalizeMacAddress,
  resolveUniqueFilePath,
  sanitizeFileName,
  sendWolPacket,
} from '../shared/utils';
import { TeacherDiscoveryBroadcaster } from './discovery';
import { LicenseManager, LicenseStatus } from './license';
import { DEFAULT_PROCESS_POLICY } from './win-control';

export interface RosterEntry {
  seatNo: string;
  name: string;
}

export interface RosterAuditResult {
  total: number;
  presentCount: number;
  absentList: RosterEntry[];
  missingHomeworkList: Array<RosterEntry & { studentId?: string; online: boolean }>;
}

export interface TeacherServerOptions {
  port?: number;
  discoveryPort?: number;
  enableDiscovery?: boolean;
  roomName?: string;
  teacherName?: string;
  unlockPasscode?: string;
  submissionsDir?: string;
  dataDir?: string;
  licenseStorePath?: string;
  machineCodeOverride?: string;
  clientInstallerPath?: string;
  maxUploadBytes?: number;
}

interface ConnectedSocket {
  ws: WebSocket;
  studentId: string;
}

export class TeacherClassroomServer extends EventEmitter {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private broadcaster: TeacherDiscoveryBroadcaster | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private readonly sessionId = generateId('sess');
  private readonly students = new Map<string, StudentRecord>();
  private readonly sockets = new Map<string, ConnectedSocket>();
  private readonly materialFiles = new Map<string, { item: MaterialItem; localPath: string }>();
  private readonly submissions: SubmissionRecord[] = [];
  private readonly chatLogs: ChatLogEntry[] = [];
  private readonly policyAlerts: PolicyAlertRecord[] = [];
  private readonly savedMachines = new Map<string, SavedMachineRecord>();
  private readonly licenseManager: LicenseManager;
  private roster: RosterEntry[] = [];
  private brandLabel = '';
  private activeExam: ExamConfig | null = null;
  private examTimer: NodeJS.Timeout | null = null;
  private examWarnTimer: NodeJS.Timeout | null = null;
  private readonly examStatuses = new Map<string, ExamCollectStudentStatus>();
  private readonly quizResponses = new Map<
    string,
    Map<string, { answers: string[]; submittedAt: number }>
  >();

  private port: number;
  private discoveryPort: number;
  private enableDiscovery: boolean;
  private roomName: string;
  private teacherName: string;
  private unlockPasscode: string;
  private submissionsDir: string;
  private machinesFilePath: string;
  private clientInstallerPath: string;
  private maxUploadBytes: number;
  private processPolicy: ProcessPolicy = {
    enabled: DEFAULT_PROCESS_POLICY.enabled,
    mode: DEFAULT_PROCESS_POLICY.mode,
    blockedProcesses: [...DEFAULT_PROCESS_POLICY.blockedProcesses],
    blockedWindowKeywords: [...DEFAULT_PROCESS_POLICY.blockedWindowKeywords],
  };

  private globalLocked = false;
  private globalLockMessage = '请暂停操作，抬头看大屏听讲';
  private globalInternetBlocked = false;
  private internetBlockBrowsers = true;
  private internetAllowedDomains: string[] = [];
  private broadcasting = false;
  private broadcastMode: BroadcastMode = 'fullscreen';
  private broadcastSourceLabel = '教师主屏幕';
  private presenterStudentId: string | undefined;
  private broadcastTargets: Set<string> | null = null;
  private activeQuiz: QuizDefinition | null = null;
  private thumbIntervalMs = 2500;
  private broadcastSeq = 0;

  constructor(options: TeacherServerOptions = {}) {
    super();
    this.port = options.port ?? DEFAULT_SERVER_PORT;
    this.discoveryPort = options.discoveryPort ?? DEFAULT_DISCOVERY_PORT;
    this.enableDiscovery = options.enableDiscovery ?? true;
    this.roomName = options.roomName ?? '信息科技课 · 1号机房';
    this.teacherName = options.teacherName ?? '授课教师';
    this.unlockPasscode = options.unlockPasscode ?? '8888';
    this.submissionsDir =
      options.submissionsDir ??
      getDefaultDesktopSubdir('智课通作业归档', formatDateFolder());
    const dataDir = options.dataDir ?? getDefaultDesktopSubdir('智课通课堂数据');
    this.machinesFilePath = path.join(dataDir, 'machines-wol.json');
    this.clientInstallerPath = options.clientInstallerPath ?? this.detectDefaultClientInstaller();
    this.maxUploadBytes = options.maxUploadBytes ?? 200 * 1024 * 1024;
    this.licenseManager = new LicenseManager({
      storePath: options.licenseStorePath,
      machineCode: options.machineCodeOverride,
    });
    this.loadSavedMachines();
  }

  private detectDefaultClientInstaller(): string {
    const candidates = [
      path.join(path.dirname(process.execPath), 'ClassDeck-Portable-Win64.exe'),
      path.join(process.cwd(), 'release', 'ClassDeck-Portable-Win64.exe'),
      path.join(process.cwd(), 'release', 'ClassDeck-Setup-Win64.exe'),
      path.resolve(__dirname, '..', '..', '..', 'release', 'ClassDeck-Portable-Win64.exe'),
      process.env.PORTABLE_EXECUTABLE_FILE || '',
    ].filter(Boolean);
    for (const p of candidates) {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    }
    return '';
  }

  getAddressInfo() {
    const ips = getLocalIPv4Addresses();
    const primaryIp = ips[0];
    return {
      ips,
      primaryIp,
      port: this.port,
      roomName: this.roomName,
      teacherName: this.teacherName,
      submissionsDir: this.submissionsDir,
      unlockPasscode: this.unlockPasscode,
      downloadPageUrl: `http://${primaryIp}:${this.port}/download`,
      clientInstallerPath: this.clientInstallerPath,
      hasClientInstaller: Boolean(this.clientInstallerPath && fs.existsSync(this.clientInstallerPath)),
    };
  }

  updateSettings(patch: {
    roomName?: string;
    teacherName?: string;
    unlockPasscode?: string;
    submissionsDir?: string;
    clientInstallerPath?: string;
    brandLabel?: string;
    thumbIntervalMs?: number;
  }): void {
    if (patch.roomName !== undefined && patch.roomName.trim()) {
      this.roomName = patch.roomName.trim();
    }
    if (patch.teacherName !== undefined && patch.teacherName.trim()) {
      this.teacherName = patch.teacherName.trim();
    }
    if (patch.unlockPasscode !== undefined && patch.unlockPasscode.trim().length >= 4) {
      this.unlockPasscode = patch.unlockPasscode.trim();
    }
    if (patch.submissionsDir !== undefined && patch.submissionsDir.trim()) {
      this.submissionsDir = patch.submissionsDir.trim();
    }
    if (patch.clientInstallerPath !== undefined) {
      this.clientInstallerPath = patch.clientInstallerPath.trim();
    }
    if (patch.brandLabel !== undefined && this.licenseManager.hasFeature('white_label')) {
      this.brandLabel = patch.brandLabel.trim().slice(0, 40);
    }
    if (patch.thumbIntervalMs !== undefined && patch.thumbIntervalMs >= 500) {
      this.thumbIntervalMs = patch.thumbIntervalMs;
      this.broadcastJson({
        type: 'teacher:monitor_config',
        payload: { intervalMs: this.thumbIntervalMs, quality: 0.55, maxWidth: 420 },
      });
    }
    this.emitState();
  }

  async start(): Promise<{ port: number; primaryIp: string }> {
    if (this.httpServer) {
      const info = this.getAddressInfo();
      return { port: info.port, primaryIp: info.primaryIp };
    }

    fs.mkdirSync(this.submissionsDir, { recursive: true });

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws', maxPayload: 15 * 1024 * 1024 });
    this.wss.on('connection', (ws, req) => {
      this.handleWsConnection(ws, req);
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.port, '0.0.0.0', () => {
        const addr = this.httpServer!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });

    if (this.enableDiscovery) {
      this.broadcaster = new TeacherDiscoveryBroadcaster(
        () => ({
          roomName: this.roomName,
          teacherName: this.teacherName,
          host: getLocalIPv4Addresses()[0],
          port: this.port,
          studentCount: this.getOnlineCount(),
        }),
        this.discoveryPort,
      );
      await this.broadcaster.start();
    }

    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const student of this.students.values()) {
        if (student.online && now - student.lastSeenAt > 20000) {
          student.online = false;
          changed = true;
          const sock = this.sockets.get(student.studentId);
          if (sock) {
            try {
              sock.ws.terminate();
            } catch {
              // ignore
            }
            this.sockets.delete(student.studentId);
          }
        }
      }
      if (changed) this.emitState();
    }, 6000);

    const info = this.getAddressInfo();
    this.addSystemLog(`课堂服务已启动：${info.primaryIp}:${info.port}`);
    return { port: info.port, primaryIp: info.primaryIp };
  }

  async stop(): Promise<void> {
    this.clearExamTimers();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.broadcaster) {
      await this.broadcaster.stop();
      this.broadcaster = null;
    }
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
    this.sockets.clear();
  }

  getOnlineCount(): number {
    let count = 0;
    for (const s of this.students.values()) {
      if (s.online) count += 1;
    }
    return count;
  }

  getSnapshot() {
    return {
      address: this.getAddressInfo(),
      globalLocked: this.globalLocked,
      globalLockMessage: this.globalLockMessage,
      globalInternetBlocked: this.globalInternetBlocked,
      internetBlockBrowsers: this.internetBlockBrowsers,
      internetAllowedDomains: [...this.internetAllowedDomains],
      broadcasting: this.broadcasting,
      broadcastMode: this.broadcastMode,
      broadcastSourceLabel: this.broadcastSourceLabel,
      presenterStudentId: this.presenterStudentId ?? null,
      thumbIntervalMs: this.thumbIntervalMs,
      students: Array.from(this.students.values()).sort((a, b) =>
        a.seatNo.localeCompare(b.seatNo, 'zh-CN', { numeric: true }),
      ),
      materials: Array.from(this.materialFiles.values()).map((m) => m.item),
      submissions: [...this.submissions].sort((a, b) => b.submittedAt - a.submittedAt),
      chatLogs: [...this.chatLogs].slice(-150),
      activeQuizSummary: this.getQuizSummary(),
      processPolicy: {
        ...this.processPolicy,
        blockedProcesses: [...this.processPolicy.blockedProcesses],
        blockedWindowKeywords: [...this.processPolicy.blockedWindowKeywords],
      },
      policyAlerts: [...this.policyAlerts].slice(-120).reverse(),
      savedMachines: Array.from(this.savedMachines.values()).sort((a, b) =>
        a.seatNo.localeCompare(b.seatNo, 'zh-CN', { numeric: true }),
      ),
      license: this.licenseManager.getStatus(),
      brandLabel: this.brandLabel,
      rosterAudit: this.getRosterAudit(),
      activeExam: this.activeExam ? { ...this.activeExam, extensions: [...this.activeExam.extensions] } : null,
      examStatuses: Array.from(this.examStatuses.values()).sort((a, b) =>
        a.seatNo.localeCompare(b.seatNo, 'zh-CN', { numeric: true }),
      ),
    };
  }

  private clearExamTimers(): void {
    if (this.examTimer) {
      clearTimeout(this.examTimer);
      this.examTimer = null;
    }
    if (this.examWarnTimer) {
      clearTimeout(this.examWarnTimer);
      this.examWarnTimer = null;
    }
  }

  startExamMode(input: {
    title: string;
    durationMinutes: number;
    blockInternet?: boolean;
    enforceBlacklist?: boolean;
    folderName?: string;
    extensions?: string[];
  }): { ok: boolean; exam?: ExamConfig; error?: string } {
    if (!this.licenseManager.hasFeature('exam_mode')) {
      return { ok: false, error: '上机考试防作弊与自动收卷为专业版 (Pro) 功能，请先激活授权' };
    }
    const cleanTitle = (input.title || '').trim() || '信息科技上机考试';
    const duration = Math.max(1, Math.min(240, Math.round(Number(input.durationMinutes) || 30)));
    const now = Date.now();
    const endsAt = now + duration * 60 * 1000;
    const folderName = sanitizeFileName(input.folderName?.trim() || '考试作答', '考试作答');
    const extensions =
      Array.isArray(input.extensions) && input.extensions.length > 0
        ? input.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
        : ['.py', '.sb3', '.html', '.css', '.js', '.docx', '.xlsx', '.pptx', '.txt', '.zip', '.png', '.jpg'];

    this.clearExamTimers();
    const exam: ExamConfig = {
      examId: generateId('exam'),
      title: cleanTitle,
      durationMinutes: duration,
      startedAt: now,
      endsAt,
      active: true,
      blockInternet: input.blockInternet ?? true,
      enforceBlacklist: input.enforceBlacklist ?? true,
      folderName,
      extensions,
    };
    this.activeExam = exam;
    this.examStatuses.clear();

    for (const s of this.students.values()) {
      if (s.online) {
        this.examStatuses.set(s.studentId, {
          studentId: s.studentId,
          studentName: s.name,
          seatNo: s.seatNo,
          status: 'pending',
          fileCount: 0,
          files: [],
          updatedAt: now,
        });
      }
    }

    if (exam.blockInternet) {
      this.setInternetControl({ blocked: true, blockBrowsers: true });
    }
    if (exam.enforceBlacklist) {
      this.updateProcessPolicy({ enabled: true, mode: 'kill' });
    }

    this.broadcastJson({ type: 'teacher:exam_state', payload: exam });
    this.addSystemLog(`已开启专业版上机考试：${exam.title}（时长 ${duration} 分钟，答卷目录：桌面\\${folderName}）`);

    // 3-minute warning before auto-collect
    const warnDelay = (duration - 3) * 60 * 1000;
    if (warnDelay > 0) {
      this.examWarnTimer = setTimeout(() => {
        if (this.activeExam?.examId === exam.examId && this.activeExam.active) {
          this.sendTeacherChat('考试倒计时剩余 3 分钟，请立即保存作答文件至桌面“考试作答”目录，系统将自动收卷！', {
            urgent: true,
          });
        }
      }, warnDelay);
    }

    // Auto-collect at deadline
    this.examTimer = setTimeout(() => {
      if (this.activeExam?.examId === exam.examId && this.activeExam.active) {
        this.triggerExamCollect();
      }
    }, duration * 60 * 1000);

    this.emitState();
    return { ok: true, exam };
  }

  triggerExamCollect(): { ok: boolean; targetCount: number; error?: string } {
    if (!this.licenseManager.hasFeature('exam_mode')) {
      return { ok: false, targetCount: 0, error: '自动收卷为专业版 (Pro) 功能，请先激活授权' };
    }
    if (!this.activeExam) {
      return { ok: false, targetCount: 0, error: '当前没有进行中的上机考试' };
    }
    const exam = this.activeExam;
    let count = 0;
    for (const [id] of this.sockets.entries()) {
      const stu = this.students.get(id);
      if (stu) {
        this.examStatuses.set(id, {
          studentId: id,
          studentName: stu.name,
          seatNo: stu.seatNo,
          status: 'collecting',
          fileCount: 0,
          files: [],
          updatedAt: Date.now(),
        });
      }
      this.sendJsonToStudent(id, {
        type: 'teacher:exam_collect',
        payload: {
          examId: exam.examId,
          title: exam.title,
          folderName: exam.folderName,
          extensions: exam.extensions,
        },
      });
      count += 1;
    }
    this.addSystemLog(`已向 ${count} 台在线学生机下发自动收卷指令（${exam.title}）`);
    this.emitState();
    return { ok: true, targetCount: count };
  }

  stopExamMode(restoreInternet = true): void {
    this.clearExamTimers();
    if (!this.activeExam) return;
    const title = this.activeExam.title;
    this.activeExam = null;
    this.broadcastJson({ type: 'teacher:exam_state', payload: null });
    if (restoreInternet && this.globalInternetBlocked) {
      this.setInternetControl({ blocked: false });
    }
    this.addSystemLog(`已结束上机考试：${title}${restoreInternet ? '，已恢复全班上网' : ''}`);
    this.emitState();
  }

  getLicenseStatus(): LicenseStatus {
    return this.licenseManager.getStatus();
  }

  activateLicense(code: string): LicenseStatus {
    const status = this.licenseManager.activate(code);
    if (status.active) {
      this.addSystemLog(`已激活专业版授权：${status.holder} (${status.licenseId})`);
      this.emitState();
    }
    return status;
  }

  deactivateLicense(): LicenseStatus {
    const status = this.licenseManager.deactivate();
    this.brandLabel = '';
    this.addSystemLog('已清除专业版授权，切换回开源免费版');
    this.emitState();
    return status;
  }

  importRosterText(rawText: string): { ok: boolean; count: number; error?: string } {
    if (!this.licenseManager.hasFeature('roster_check')) {
      return { ok: false, count: 0, error: '花名册智能核对与未交催交为专业版 (Pro) 功能，请先激活授权' };
    }
    const entries: RosterEntry[] = [];
    const seen = new Set<string>();
    for (const rawLine of (rawText || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^座号|^学号|^seat/i.test(line)) continue;
      const parts = line.split(/[,，\t\s]+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) continue;
      const seatNo = parts[0].replace(/号$/, '');
      const name = parts[1];
      const key = `${seatNo}|${name}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({ seatNo, name });
      }
    }
    this.roster = entries;
    this.addSystemLog(`已导入班级花名册：共 ${entries.length} 人`);
    this.emitState();
    return { ok: true, count: entries.length };
  }

  getRosterAudit(): RosterAuditResult {
    const allStudents = Array.from(this.students.values());
    const absentList: RosterEntry[] = [];
    const missingHomeworkList: Array<RosterEntry & { studentId?: string; online: boolean }> = [];
    let presentCount = 0;

    for (const entry of this.roster) {
      const matched = allStudents.find(
        (s) =>
          s.name === entry.name ||
          s.seatNo.replace(/^0+/, '') === entry.seatNo.replace(/^0+/, ''),
      );
      if (!matched || !matched.online) {
        absentList.push(entry);
        missingHomeworkList.push({ ...entry, studentId: matched?.studentId, online: false });
      } else {
        presentCount += 1;
        if (matched.submissionCount <= 0) {
          missingHomeworkList.push({ ...entry, studentId: matched.studentId, online: true });
        }
      }
    }

    return {
      total: this.roster.length,
      presentCount,
      absentList,
      missingHomeworkList,
    };
  }

  remindMissingHomework(customText?: string): { ok: boolean; sentCount: number; error?: string } {
    if (!this.licenseManager.hasFeature('roster_check')) {
      return { ok: false, sentCount: 0, error: '未交作业一键催交为专业版 (Pro) 功能，请先激活授权' };
    }
    const audit = this.getRosterAudit();
    const targetIds = audit.missingHomeworkList
      .filter((m) => m.online && m.studentId)
      .map((m) => m.studentId!);
    const text = customText?.trim() || '提醒：本节课作业尚未收到你的提交，请抓紧完成后点击“交作业”上传！';
    for (const id of targetIds) {
      this.sendTeacherChat(text, { targetStudentId: id, urgent: true });
    }
    if (targetIds.length > 0) {
      this.addSystemLog(`已向 ${targetIds.length} 名未交作业的在线学生发送弹窗催交提醒`);
      this.emitState();
    }
    return { ok: true, sentCount: targetIds.length };
  }

  updateProcessPolicy(next: Partial<ProcessPolicy>): ProcessPolicy {
    if (next.enabled !== undefined) this.processPolicy.enabled = Boolean(next.enabled);
    if (next.mode === 'warn' || next.mode === 'kill') this.processPolicy.mode = next.mode;
    if (Array.isArray(next.blockedProcesses)) {
      this.processPolicy.blockedProcesses = Array.from(
        new Set(next.blockedProcesses.map((s) => s.trim()).filter(Boolean)),
      );
    }
    if (Array.isArray(next.blockedWindowKeywords)) {
      this.processPolicy.blockedWindowKeywords = Array.from(
        new Set(next.blockedWindowKeywords.map((s) => s.trim()).filter(Boolean)),
      );
    }
    this.broadcastJson({
      type: 'teacher:policy_update',
      payload: this.processPolicy,
    });
    this.addSystemLog(
      this.processPolicy.enabled
        ? `已开启进程/窗口黑名单管控（模式：${this.processPolicy.mode === 'kill' ? '强制结束' : '警告上报'}）`
        : '已暂停进程/窗口黑名单管控',
    );
    this.emitState();
    return this.processPolicy;
  }

  clearPolicyAlerts(): void {
    this.policyAlerts.length = 0;
    for (const s of this.students.values()) {
      s.alertCount = 0;
      s.lastAlertText = '';
    }
    this.emitState();
  }

  sendPowerAction(
    action: PowerActionType,
    delaySeconds = 15,
    targetStudentIds?: string[],
    reason?: string,
  ): number {
    const safeDelay = Math.max(5, Math.min(300, Math.round(delaySeconds || 15)));
    const targets =
      targetStudentIds && targetStudentIds.length > 0
        ? targetStudentIds.filter((id) => this.sockets.has(id))
        : Array.from(this.sockets.keys());

    const msg: TeacherToStudentMessage = {
      type: 'teacher:power_action',
      payload: {
        action,
        delaySeconds: safeDelay,
        reason: reason?.trim() || '教师端远程电源管控，请立即保存作业',
      },
    };
    for (const id of targets) {
      this.sendJsonToStudent(id, msg);
    }
    const label =
      action === 'shutdown'
        ? `远程关机（${safeDelay}秒倒计时）`
        : action === 'restart'
          ? `远程重启（${safeDelay}秒倒计时）`
          : '取消关机/重启计划';
    this.addSystemLog(`已向 ${targets.length} 台学生机下发：${label}`);
    this.emitState();
    return targets.length;
  }

  registerMachineManual(input: {
    seatNo: string;
    name?: string;
    hostname?: string;
    macAddress: string;
  }): SavedMachineRecord {
    const mac = normalizeMacAddress(input.macAddress);
    if (!mac) {
      throw new Error('MAC 地址格式无效，请输入如 AA:BB:CC:DD:EE:FF');
    }
    const record: SavedMachineRecord = {
      studentId: `mac_${mac.replace(/:/g, '')}`,
      seatNo: input.seatNo.trim() || '00',
      name: input.name?.trim() || `${input.seatNo.trim() || '00'}号机`,
      hostname: input.hostname?.trim() || 'PC',
      macAddress: mac,
      lastIp: '',
      lastSeenAt: Date.now(),
    };
    this.savedMachines.set(mac, record);
    this.persistSavedMachines();
    this.emitState();
    return record;
  }

  removeSavedMachine(macAddress: string): void {
    const mac = normalizeMacAddress(macAddress) || macAddress;
    this.savedMachines.delete(mac);
    this.persistSavedMachines();
    this.emitState();
  }

  async wakeMachines(macAddresses?: string[]): Promise<{ sent: string[]; failed: string[] }> {
    const list =
      macAddresses && macAddresses.length > 0
        ? macAddresses
        : Array.from(this.savedMachines.keys());
    const sent: string[] = [];
    const failed: string[] = [];
    for (const mac of list) {
      try {
        const norm = await sendWolPacket(mac);
        sent.push(norm);
      } catch {
        failed.push(mac);
      }
    }
    this.addSystemLog(`已发送 WOL 局域网开机唤醒包：成功 ${sent.length} 台${failed.length ? `，失败 ${failed.length} 台` : ''}`);
    this.emitState();
    return { sent, failed };
  }

  buildDeployStudentScript(hostOverride?: string): string {
    const info = this.getAddressInfo();
    const host = (hostOverride || info.primaryIp).trim();
    const port = info.port;
    const downloadUrl = `http://${host}:${port}/download/client.exe`;
    return [
      '@echo off',
      'chcp 65001 >nul',
      'echo ======================================================',
      'echo   智课通 ClassDeck 学生端一键部署脚本 (Win10/Win11)',
      `echo   教师机地址: ${host}:${port}`,
      'echo ======================================================',
      'set "INSTALL_DIR=D:\\ClassDeck"',
      'if not exist "D:\\" set "INSTALL_DIR=%LOCALAPPDATA%\\ClassDeck"',
      'mkdir "%INSTALL_DIR%" >nul 2>&1',
      'set "EXE_PATH=%INSTALL_DIR%\\ClassDeck-Student.exe"',
      'echo [1/4] 正在从教师机局域网下载学生端程序...',
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing -Uri '${downloadUrl}' -OutFile '%EXE_PATH%'"`,
      'if not exist "%EXE_PATH%" (',
      '  echo 下载失败，请检查教师端是否已启动且已配置学生端安装包！',
      '  pause',
      '  exit /b 1',
      ')',
      'echo [2/4] 正在创建桌面快捷方式与 D 盘防还原启动入口...',
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut([Environment]::GetFolderPath('Desktop')+'\\智课通学生端.lnk'); $s.TargetPath='%EXE_PATH%'; $s.Arguments='--mode=student --connect=${host}:${port}'; $s.WorkingDirectory='%INSTALL_DIR%'; $s.Save()"`,
      `if exist "D:\\" (echo @echo off > "D:\\启动智课通学生端.bat" & echo start "" "%EXE_PATH%" --mode=student --connect=${host}:${port} >> "D:\\启动智课通学生端.bat")`,
      'echo [3/4] 正在配置当前用户开机自动启动学生端...',
      `reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "ClassDeckStudent" /t REG_SZ /d "\\"%EXE_PATH%\\" --mode=student --connect=${host}:${port}" /f >nul`,
      'echo [4/4] 部署完成，正在启动学生端...',
      `start "" "%EXE_PATH%" --mode=student --connect=${host}:${port}`,
      'echo 全部完成！本窗口 3 秒后自动关闭。',
      'timeout /t 3 /nobreak >nul',
      '',
    ].join('\r\n');
  }

  exportClassroomReportCsv(): string {
    const quizSummary = this.getQuizSummary();
    const quizRespByStudent = new Map<string, { answers: string[]; isCorrect: boolean | null }>();
    if (quizSummary) {
      for (const r of quizSummary.responses) {
        quizRespByStudent.set(r.studentId, { answers: r.answers, isCorrect: r.isCorrect });
      }
    }
    const header = [
      '座号',
      '姓名',
      '班级',
      '状态',
      '主机名',
      'IP地址',
      'MAC地址',
      '提交作业数',
      '最新快测作答',
      '快测判定',
      '违规告警次数',
      '签到时间',
    ];
    const rows = Array.from(this.students.values())
      .sort((a, b) => a.seatNo.localeCompare(b.seatNo, 'zh-CN', { numeric: true }))
      .map((s) => {
        const qr = quizRespByStudent.get(s.studentId);
        const judge =
          qr === undefined
            ? '未作答'
            : qr.isCorrect === null
              ? '已提交'
              : qr.isCorrect
                ? '正确'
                : '错误';
        return [
          s.seatNo,
          s.name,
          s.className,
          s.online ? '在线' : '离线',
          s.hostname,
          s.ip,
          s.macAddress,
          s.submissionCount,
          qr ? qr.answers.join('/') : '',
          judge,
          s.alertCount,
          new Date(s.connectedAt).toLocaleString('zh-CN', { hour12: false }),
        ]
          .map(escapeCsvCell)
          .join(',');
      });
    // UTF-8 BOM so Excel/WPS on Windows opens Chinese characters cleanly
    return `\uFEFF${header.map(escapeCsvCell).join(',')}\r\n${rows.join('\r\n')}\r\n`;
  }

  private loadSavedMachines(): void {
    try {
      if (!fs.existsSync(this.machinesFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.machinesFilePath, 'utf8'));
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const mac = normalizeMacAddress(item?.macAddress || '');
          if (mac) {
            this.savedMachines.set(mac, {
              studentId: String(item.studentId || mac),
              seatNo: String(item.seatNo || '00'),
              name: String(item.name || '学生机'),
              hostname: String(item.hostname || 'PC'),
              macAddress: mac,
              lastIp: String(item.lastIp || ''),
              lastSeenAt: Number(item.lastSeenAt || Date.now()),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  private persistSavedMachines(): void {
    try {
      fs.mkdirSync(path.dirname(this.machinesFilePath), { recursive: true });
      fs.writeFileSync(
        this.machinesFilePath,
        JSON.stringify(Array.from(this.savedMachines.values()), null, 2),
        'utf8',
      );
    } catch {
      // Ignore write failures
    }
  }

  setLockState(locked: boolean, message?: string, targetStudentIds?: string[]): void {
    const finalMessage = message?.trim() || this.globalLockMessage;
    const unlockCodeHash = hashUnlockCode(this.unlockPasscode);

    if (!targetStudentIds || targetStudentIds.length === 0) {
      this.globalLocked = locked;
      this.globalLockMessage = finalMessage;
      for (const s of this.students.values()) {
        if (s.online) s.locked = locked;
      }
      this.broadcastJson({
        type: 'teacher:lock',
        payload: { locked, message: finalMessage, unlockCodeHash },
      });
      this.addSystemLog(locked ? `已开启全员黑屏肃静（提示：${finalMessage}）` : '已解除全员锁屏');
    } else {
      for (const id of targetStudentIds) {
        const s = this.students.get(id);
        if (s) s.locked = locked;
        this.sendJsonToStudent(id, {
          type: 'teacher:lock',
          payload: { locked, message: finalMessage, unlockCodeHash },
        });
      }
      this.addSystemLog(`${locked ? '锁定' : '解锁'}了 ${targetStudentIds.length} 台学生机`);
    }
    this.emitState();
  }

  setInternetControl(options: {
    blocked: boolean;
    blockBrowsers?: boolean;
    allowedDomains?: string[];
    targetStudentIds?: string[];
  }): void {
    if (options.blockBrowsers !== undefined) {
      this.internetBlockBrowsers = Boolean(options.blockBrowsers);
    }
    if (Array.isArray(options.allowedDomains)) {
      this.internetAllowedDomains = Array.from(
        new Set(options.allowedDomains.map((d) => d.trim()).filter(Boolean)),
      );
    }

    const msg: TeacherToStudentMessage = {
      type: 'teacher:internet_control',
      payload: {
        blocked: options.blocked,
        blockBrowsers: this.internetBlockBrowsers,
        allowedDomains: [...this.internetAllowedDomains],
      },
    };

    if (!options.targetStudentIds || options.targetStudentIds.length === 0) {
      this.globalInternetBlocked = options.blocked;
      for (const s of this.students.values()) {
        if (s.online) {
          s.internetBlocked = options.blocked;
          if (!options.blocked) s.internetBlockMethod = 'none';
        }
      }
      this.broadcastJson(msg);
      this.addSystemLog(
        options.blocked
          ? `已开启全员禁止上网（保留局域网通信${this.internetBlockBrowsers ? '，同时限制浏览器' : ''}）`
          : '已恢复全员正常上网',
      );
    } else {
      for (const id of options.targetStudentIds) {
        const s = this.students.get(id);
        if (s) {
          s.internetBlocked = options.blocked;
          if (!options.blocked) s.internetBlockMethod = 'none';
        }
        this.sendJsonToStudent(id, msg);
      }
      this.addSystemLog(
        `${options.blocked ? '已禁止' : '已恢复'} ${options.targetStudentIds.length} 台学生机访问外网`,
      );
    }
    this.emitState();
  }

  startBroadcast(options: {
    mode?: BroadcastMode;
    sourceLabel?: string;
    targetStudentIds?: string[];
    presenterStudentId?: string;
  } = {}): void {
    this.broadcasting = true;
    this.broadcastMode = options.mode ?? 'fullscreen';
    this.presenterStudentId = options.presenterStudentId;
    this.broadcastSourceLabel =
      options.sourceLabel ??
      (this.presenterStudentId
        ? `${this.students.get(this.presenterStudentId)?.seatNo || ''} ${this.students.get(this.presenterStudentId)?.name || '学生'} 作品示范`
        : '教师主屏幕');
    this.broadcastTargets =
      options.targetStudentIds && options.targetStudentIds.length > 0
        ? new Set(options.targetStudentIds)
        : null;

    if (this.presenterStudentId) {
      // Elevate presenter student's screen capture cadence for smooth class-wide demo
      this.sendJsonToStudent(this.presenterStudentId, {
        type: 'teacher:monitor_config',
        payload: { intervalMs: 140, quality: 0.72, maxWidth: 1280 },
      });
    }

    for (const [id] of this.sockets.entries()) {
      if (this.presenterStudentId && id === this.presenterStudentId) continue;
      if (this.broadcastTargets && !this.broadcastTargets.has(id)) continue;
      this.sendJsonToStudent(id, {
        type: 'teacher:broadcast_state',
        payload: {
          active: true,
          mode: this.broadcastMode,
          sourceLabel: this.broadcastSourceLabel,
          presenterStudentId: this.presenterStudentId,
        },
      });
    }
    this.addSystemLog(`已开始屏幕广播：${this.broadcastSourceLabel}`);
    this.emitState();
  }

  stopBroadcast(): void {
    const prevPresenter = this.presenterStudentId;
    this.broadcasting = false;
    this.presenterStudentId = undefined;
    this.broadcastTargets = null;

    if (prevPresenter) {
      this.sendJsonToStudent(prevPresenter, {
        type: 'teacher:monitor_config',
        payload: { intervalMs: this.thumbIntervalMs, quality: 0.55, maxWidth: 420 },
      });
    }

    this.broadcastJson({
      type: 'teacher:broadcast_state',
      payload: {
        active: false,
        mode: this.broadcastMode,
        sourceLabel: this.broadcastSourceLabel,
      },
    });
    this.addSystemLog('已结束屏幕广播');
    this.emitState();
  }

  pushTeacherBroadcastFrame(jpegBuffer: Buffer, width?: number, height?: number): void {
    if (!this.broadcasting || this.presenterStudentId) return;
    this.broadcastSeq += 1;
    const packet = encodeBinaryFrame(
      BinaryFrameType.TeacherBroadcast,
      { ts: Date.now(), seq: this.broadcastSeq, width, height },
      jpegBuffer,
    );
    this.forwardBroadcastPacket(packet);
  }

  setStudentFocusMonitor(studentId: string, focused: boolean): void {
    if (this.presenterStudentId === studentId) return;
    this.sendJsonToStudent(studentId, {
      type: 'teacher:monitor_config',
      payload: focused
        ? { intervalMs: 350, quality: 0.72, maxWidth: 1024 }
        : { intervalMs: this.thumbIntervalMs, quality: 0.55, maxWidth: 420 },
    });
  }

  sendTeacherChat(text: string, options: { targetStudentId?: string; urgent?: boolean } = {}): void {
    const clean = text.trim();
    if (!clean) return;
    const ts = Date.now();
    const msg: TeacherToStudentMessage = {
      type: 'teacher:chat',
      payload: {
        from: this.teacherName,
        text: clean,
        urgent: options.urgent,
        ts,
      },
    };
    if (options.targetStudentId) {
      this.sendJsonToStudent(options.targetStudentId, msg);
    } else {
      this.broadcastJson(msg);
    }
    this.chatLogs.push({
      id: generateId('msg'),
      ts,
      fromRole: 'teacher',
      fromName: this.teacherName,
      targetStudentId: options.targetStudentId,
      text: clean,
      urgent: options.urgent,
    });
    this.emitState();
  }

  acknowledgeHand(studentId: string, reply?: string): void {
    const student = this.students.get(studentId);
    if (student) {
      student.handRaised = false;
      student.handNote = '';
    }
    this.sendJsonToStudent(studentId, {
      type: 'teacher:hand_ack',
      payload: { acknowledged: true, reply },
    });
    if (reply?.trim()) {
      this.sendTeacherChat(reply.trim(), { targetStudentId: studentId });
    } else {
      this.emitState();
    }
  }

  pushUrlToStudents(url: string, title?: string, targetStudentIds?: string[]): boolean {
    if (!isValidHttpUrl(url)) return false;
    const msg: TeacherToStudentMessage = {
      type: 'teacher:open_url',
      payload: { url: url.trim(), title: title?.trim() },
    };
    if (targetStudentIds && targetStudentIds.length > 0) {
      for (const id of targetStudentIds) this.sendJsonToStudent(id, msg);
    } else {
      this.broadcastJson(msg);
    }
    this.addSystemLog(`已推送网页链接：${url.trim()}`);
    this.emitState();
    return true;
  }

  distributeFile(localFilePath: string, options: { autoOpen?: boolean; targetStudentIds?: string[] } = {}): MaterialItem {
    if (!fs.existsSync(localFilePath)) {
      throw new Error(`文件不存在：${localFilePath}`);
    }
    const stat = fs.statSync(localFilePath);
    if (!stat.isFile()) {
      throw new Error('仅支持下发单个文件（文件夹请压缩为 zip 后下发）');
    }
    const transferId = generateId('mat');
    const fileName = sanitizeFileName(path.basename(localFilePath));
    const item: MaterialItem = {
      transferId,
      fileName,
      size: stat.size,
      downloadPath: `/api/materials/${encodeURIComponent(transferId)}`,
      autoOpen: options.autoOpen ?? false,
      createdAt: Date.now(),
    };
    this.materialFiles.set(transferId, { item, localPath: localFilePath });

    const targets =
      options.targetStudentIds && options.targetStudentIds.length > 0
        ? options.targetStudentIds
        : Array.from(this.sockets.keys());

    for (const id of targets) {
      const student = this.students.get(id);
      if (student) {
        student.fileStatuses[transferId] = { status: 'pending' };
      }
      this.sendJsonToStudent(id, {
        type: 'teacher:file_distribute',
        payload: item,
      });
    }
    this.addSystemLog(`已向 ${targets.length} 台学生机下发课件：${fileName}`);
    this.emitState();
    return item;
  }

  startQuiz(input: {
    question: string;
    type: 'single' | 'multiple' | 'boolean';
    options: Array<{ key: string; text: string }>;
    correctKeys?: string[];
  }): QuizDefinition {
    const quiz: QuizDefinition = {
      quizId: generateId('quiz'),
      question: input.question.trim(),
      type: input.type,
      options: input.options,
      correctKeys: input.correctKeys,
      startedAt: Date.now(),
      active: true,
    };
    this.activeQuiz = quiz;
    this.quizResponses.set(quiz.quizId, new Map());
    this.broadcastJson({ type: 'teacher:quiz_start', payload: quiz });
    this.addSystemLog(`已发起随堂快测：${quiz.question}`);
    this.emitState();
    return quiz;
  }

  stopQuiz(): void {
    if (!this.activeQuiz) return;
    this.activeQuiz.active = false;
    this.broadcastJson({
      type: 'teacher:quiz_stop',
      payload: { quizId: this.activeQuiz.quizId },
    });
    this.addSystemLog('已结束当前随堂快测');
    this.emitState();
  }

  getQuizSummary(): QuizSummary | null {
    if (!this.activeQuiz) return null;
    const quiz = this.activeQuiz;
    const respMap = this.quizResponses.get(quiz.quizId) ?? new Map();
    const optionCounts: Record<string, number> = {};
    for (const opt of quiz.options) {
      optionCounts[opt.key] = 0;
    }
    let correctCount = 0;
    const correctSet = quiz.correctKeys && quiz.correctKeys.length > 0 ? new Set(quiz.correctKeys) : null;

    const responses: QuizSummary['responses'] = [];
    for (const [studentId, entry] of respMap.entries()) {
      const stu = this.students.get(studentId);
      for (const ans of entry.answers) {
        if (optionCounts[ans] !== undefined) {
          optionCounts[ans] += 1;
        }
      }
      let isCorrect: boolean | null = null;
      if (correctSet) {
        isCorrect =
          entry.answers.length === correctSet.size &&
          entry.answers.every((k: string) => correctSet.has(k));
        if (isCorrect) correctCount += 1;
      }
      responses.push({
        studentId,
        studentName: stu?.name || studentId,
        seatNo: stu?.seatNo || '-',
        answers: entry.answers,
        isCorrect,
        submittedAt: entry.submittedAt,
      });
    }

    return {
      quiz,
      totalResponses: responses.length,
      optionCounts,
      correctCount,
      responses: responses.sort((a, b) => b.submittedAt - a.submittedAt),
    };
  }

  triggerRandomRollCall(): StudentRecord | null {
    const onlineStudents = Array.from(this.students.values()).filter((s) => s.online);
    if (onlineStudents.length === 0) return null;
    const picked = onlineStudents[Math.floor(Math.random() * onlineStudents.length)];
    this.broadcastJson({
      type: 'teacher:roll_call',
      payload: {
        studentId: picked.studentId,
        studentName: picked.name,
        seatNo: picked.seatNo,
        ts: Date.now(),
      },
    });
    this.addSystemLog(`随机点名抽中：${picked.seatNo}号 ${picked.name}`);
    this.emitState();
    return picked;
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    let boundStudentId: string | null = null;
    const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (!boundStudentId) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const decoded = decodeBinaryFrame(buf);
        if (!decoded) return;

        if (decoded.type === BinaryFrameType.StudentThumbnail) {
          const student = this.students.get(boundStudentId);
          if (student) {
            student.lastThumbAt = Date.now();
            student.lastSeenAt = Date.now();
          }
          this.emit('student-thumbnail', {
            studentId: boundStudentId,
            jpegBuffer: decoded.payload,
            width: decoded.meta.width,
            height: decoded.meta.height,
            ts: decoded.meta.ts,
          });

          // If this student is currently presenting to the class, relay their frame to everyone else
          if (this.broadcasting && this.presenterStudentId === boundStudentId) {
            this.broadcastSeq += 1;
            const relayPacket = encodeBinaryFrame(
              BinaryFrameType.StudentDemoBroadcast,
              {
                studentId: boundStudentId,
                width: decoded.meta.width,
                height: decoded.meta.height,
                ts: Date.now(),
                seq: this.broadcastSeq,
              },
              decoded.payload,
            );
            this.forwardBroadcastPacket(relayPacket, boundStudentId);
          }
        }
        return;
      }

      const parsed = safeParseJsonMessage(data.toString('utf8')) as StudentToTeacherMessage | null;
      if (!parsed) return;

      if (parsed.type === 'student:register') {
        const p = parsed.payload;
        const studentId = (p.studentId || generateId('stu')).trim();
        boundStudentId = studentId;

        const existingSocket = this.sockets.get(studentId);
        if (existingSocket && existingSocket.ws !== ws) {
          try {
            existingSocket.ws.close(1000, 'Reconnected from another session');
          } catch {
            // ignore
          }
        }
        this.sockets.set(studentId, { ws, studentId });

        const prev = this.students.get(studentId);
        const normMac = normalizeMacAddress(p.macAddress || '') || prev?.macAddress || '';
        const record: StudentRecord = {
          studentId,
          name: (p.name || '未命名学生').trim().slice(0, 30),
          seatNo: (p.seatNo || '01').trim().slice(0, 16),
          className: (p.className || '信息科技班').trim().slice(0, 30),
          hostname: p.hostname || 'UNKNOWN-PC',
          osVersion: p.osVersion || 'Windows',
          ip: remoteIp,
          macAddress: normMac,
          connectedAt: prev?.connectedAt ?? Date.now(),
          lastSeenAt: Date.now(),
          online: true,
          locked: this.globalLocked,
          internetBlocked: this.globalInternetBlocked,
          internetBlockMethod: 'none',
          handRaised: prev?.handRaised ?? false,
          handNote: prev?.handNote ?? '',
          activeWindowTitle: prev?.activeWindowTitle ?? '',
          lastThumbAt: prev?.lastThumbAt ?? 0,
          submissionCount: prev?.submissionCount ?? 0,
          alertCount: prev?.alertCount ?? 0,
          lastAlertText: prev?.lastAlertText ?? '',
          fileStatuses: prev?.fileStatuses ?? {},
        };
        this.students.set(studentId, record);

        if (normMac) {
          this.savedMachines.set(normMac, {
            studentId,
            seatNo: record.seatNo,
            name: record.name,
            hostname: record.hostname,
            macAddress: normMac,
            lastIp: remoteIp,
            lastSeenAt: Date.now(),
          });
          this.persistSavedMachines();
        }

        this.sendJsonToStudent(studentId, {
          type: 'teacher:welcome',
          payload: {
            roomName: this.roomName,
            teacherName: this.teacherName,
            sessionId: this.sessionId,
            locked: record.locked,
            lockMessage: this.globalLockMessage,
            unlockCodeHash: hashUnlockCode(this.unlockPasscode),
            broadcasting: this.broadcasting && this.presenterStudentId !== studentId,
            broadcastMode: this.broadcastMode,
            broadcastSourceLabel: this.broadcastSourceLabel,
            presenterStudentId: this.presenterStudentId,
            thumbIntervalMs: this.thumbIntervalMs,
            activeQuiz: this.activeQuiz?.active ? this.activeQuiz : null,
            materials: Array.from(this.materialFiles.values()).map((m) => m.item),
            processPolicy: this.processPolicy,
            internetBlocked: record.internetBlocked,
            internetBlockBrowsers: this.internetBlockBrowsers,
            internetAllowedDomains: [...this.internetAllowedDomains],
            activeExam: this.activeExam,
          },
        });
        this.addSystemLog(`学生上线：${record.seatNo}号 ${record.name} (${remoteIp})`);
        this.emitState();
        return;
      }

      if (!boundStudentId) return;
      const student = this.students.get(boundStudentId);
      if (!student) return;
      student.lastSeenAt = Date.now();

      switch (parsed.type) {
        case 'student:heartbeat':
          if (parsed.payload.activeWindowTitle !== undefined) {
            student.activeWindowTitle = parsed.payload.activeWindowTitle.slice(0, 120);
          }
          break;
        case 'student:raise_hand':
          student.handRaised = Boolean(parsed.payload.raised);
          student.handNote = (parsed.payload.note || '').trim().slice(0, 120);
          if (student.handRaised) {
            this.addSystemLog(
              `🙋 ${student.seatNo}号 ${student.name} 举手${student.handNote ? `：${student.handNote}` : ''}`,
            );
          }
          this.emitState();
          break;
        case 'student:chat': {
          const text = (parsed.payload.text || '').trim().slice(0, 500);
          if (!text) break;
          this.chatLogs.push({
            id: generateId('msg'),
            ts: Date.now(),
            fromRole: 'student',
            fromName: `${student.seatNo}号 ${student.name}`,
            studentId: student.studentId,
            text,
          });
          this.emitState();
          break;
        }
        case 'student:quiz_answer': {
          const { quizId, answers } = parsed.payload;
          if (!this.activeQuiz || !this.activeQuiz.active || this.activeQuiz.quizId !== quizId) {
            break;
          }
          const respMap = this.quizResponses.get(quizId);
          if (respMap && Array.isArray(answers) && answers.length > 0) {
            respMap.set(student.studentId, {
              answers: Array.from(new Set(answers.map(String))),
              submittedAt: Date.now(),
            });
            this.emitState();
          }
          break;
        }
        case 'student:file_status': {
          const { transferId, status, savedPath, error } = parsed.payload;
          student.fileStatuses[transferId] = { status, savedPath, error };
          this.emitState();
          break;
        }
        case 'student:policy_alert': {
          const { matchedProcess, matchedWindow, actionTaken, ts } = parsed.payload;
          const detail = [matchedProcess, matchedWindow].filter(Boolean).join(' / ') || '违规应用';
          student.alertCount += 1;
          student.lastAlertText = detail;
          this.policyAlerts.push({
            id: generateId('alert'),
            ts: ts || Date.now(),
            studentId: student.studentId,
            studentName: student.name,
            seatNo: student.seatNo,
            matchedProcess,
            matchedWindow,
            actionTaken,
          });
          this.addSystemLog(
            `⚠ 违规检测：${student.seatNo}号 ${student.name} 打开 ${detail}（${actionTaken === 'killed' ? '已自动结束' : '已警告'}）`,
          );
          this.emitState();
          break;
        }
        case 'student:internet_status': {
          student.internetBlocked = Boolean(parsed.payload.blocked);
          student.internetBlockMethod = parsed.payload.method || 'none';
          this.emitState();
          break;
        }
        case 'student:exam_collect_status': {
          const { status, fileCount, files, error } = parsed.payload;
          this.examStatuses.set(student.studentId, {
            studentId: student.studentId,
            studentName: student.name,
            seatNo: student.seatNo,
            status,
            fileCount: Number(fileCount) || 0,
            files: Array.isArray(files) ? files : [],
            error,
            updatedAt: Date.now(),
          });
          if (status === 'collected') {
            this.addSystemLog(`已自动收卷：${student.seatNo}号 ${student.name}（${fileCount} 份答卷）`);
          } else if (status === 'empty') {
            this.addSystemLog(`未找到答卷：${student.seatNo}号 ${student.name}（考试目录为空）`);
          }
          this.emitState();
          break;
        }
      }
    });

    ws.on('close', () => {
      if (!boundStudentId) return;
      const current = this.sockets.get(boundStudentId);
      if (current && current.ws === ws) {
        this.sockets.delete(boundStudentId);
        const student = this.students.get(boundStudentId);
        if (student) {
          student.online = false;
          this.addSystemLog(`学生离线：${student.seatNo}号 ${student.name}`);
          this.emitState();
        }
      }
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Student-Id, X-File-Name');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/download')) {
      const reqHost = (req.headers.host || `${this.getAddressInfo().primaryIp}:${this.port}`).split(':')[0];
      const hasExe = Boolean(this.clientInstallerPath && fs.existsSync(this.clientInstallerPath));
      const exeName = hasExe ? path.basename(this.clientInstallerPath) : '未找到安装包';
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>智课通 ClassDeck · 学生端下载中心</title>
<style>
  body { font-family: 'Microsoft YaHei UI', 'Segoe UI', sans-serif; background: #f3f5f8; color: #16202a; margin: 0; padding: 36px 20px; }
  .box { max-width: 680px; margin: 0 auto; background: #fff; border: 1px solid #dce3ec; border-radius: 10px; padding: 28px 30px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .sub { color: #4e5d6e; font-size: 13.5px; margin: 0 0 22px; }
  .card { border: 1px solid #dce3ec; border-radius: 8px; padding: 16px 18px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: center; gap: 16px; }
  .card strong { display: block; font-size: 15px; margin-bottom: 4px; }
  .card span { font-size: 12.5px; color: #5b6b7c; }
  .btn { display: inline-block; padding: 9px 16px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 13.5px; white-space: nowrap; }
  .btn-primary { background: #1d5fd6; color: #fff; }
  .btn-green { background: #0f9d68; color: #fff; }
  .btn-disabled { background: #cbd5e1; color: #64748b; pointer-events: none; }
  .tip { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; font-size: 12.5px; color: #475569; line-height: 1.7; }
  code { font-family: Consolas, monospace; background: #edf1f6; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
  <div class="box">
    <h1>智课通 ClassDeck · 学生端局域网下载</h1>
    <p class="sub">当前教室：${this.roomName} · 授课教师：${this.teacherName}（<code>${reqHost}:${this.port}</code>）</p>

    <div class="card">
      <div>
        <strong>推荐：一键全自动部署脚本（deploy-student.bat）</strong>
        <span>双击运行后自动从本机下载学生端到 D:\\ClassDeck、创建桌面快捷方式、设开机自启并直接连入本教室。</span>
      </div>
      <a class="btn ${hasExe ? 'btn-primary' : 'btn-disabled'}" href="/download/deploy-student.bat">下载一键脚本</a>
    </div>

    <div class="card">
      <div>
        <strong>直接下载学生端绿色便携版</strong>
        <span>当前分发文件：<code>${exeName}</code>（免安装，下载后双击选“学生端”即可连线）</span>
      </div>
      <a class="btn ${hasExe ? 'btn-green' : 'btn-disabled'}" href="/download/client.exe">下载程序 (.exe)</a>
    </div>

    <div class="tip">
      <strong>机房老师批量部署小贴士：</strong><br />
      • 若学生机有还原卡：先在 1 台母机运行 <code>deploy-student.bat</code>，再用保护卡“差异同传”同步到全机房。<br />
      • 若无同传权限：把绿色版放非保护盘（D盘），学生开机双击桌面“智课通学生端”即可自动按机器名识别座号上线。
    </div>
  </div>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/download/deploy-student.bat') {
      const reqHost = (req.headers.host || `${this.getAddressInfo().primaryIp}:${this.port}`).split(':')[0];
      const script = this.buildDeployStudentScript(reqHost);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="deploy-student.bat"',
      });
      res.end(script);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/download/client.exe') {
      if (!this.clientInstallerPath || !fs.existsSync(this.clientInstallerPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '教师端尚未配置学生端安装包路径' }));
        return;
      }
      const stat = fs.statSync(this.clientInstallerPath);
      const fileName = sanitizeFileName(path.basename(this.clientInstallerPath), 'ClassDeck-Student.exe');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      });
      fs.createReadStream(this.clientInstallerPath).pipe(res);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          roomName: this.roomName,
          teacherName: this.teacherName,
          onlineStudents: this.getOnlineCount(),
        }),
      );
      return;
    }

    if (req.method === 'GET' && urlObj.pathname.startsWith('/api/materials/')) {
      const transferId = decodeURIComponent(urlObj.pathname.replace('/api/materials/', ''));
      const entry = this.materialFiles.get(transferId);
      if (!entry || !fs.existsSync(entry.localPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Material not found' }));
        return;
      }
      const stat = fs.statSync(entry.localPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.item.fileName)}`,
      });
      fs.createReadStream(entry.localPath).pipe(res);
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/submissions') {
      const studentId = String(req.headers['x-student-id'] || urlObj.searchParams.get('studentId') || '').trim();
      const rawFileName = decodeURIComponent(
        String(req.headers['x-file-name'] || urlObj.searchParams.get('fileName') || 'homework.bin'),
      );
      const student = this.students.get(studentId);
      const className = student?.className || decodeURIComponent(String(urlObj.searchParams.get('className') || '信息科技班'));
      const seatNo = student?.seatNo || decodeURIComponent(String(urlObj.searchParams.get('seatNo') || '00'));
      const studentName = student?.name || decodeURIComponent(String(urlObj.searchParams.get('studentName') || '未登记'));
      const examFolderParam = decodeURIComponent(String(urlObj.searchParams.get('examTitle') || '')).trim();

      const saveBaseDir = examFolderParam
        ? path.join(this.submissionsDir, `考试_${sanitizeFileName(examFolderParam, '上机考')}`)
        : this.submissionsDir;
      const desiredName = buildSubmissionFileName(className, seatNo, studentName, rawFileName);
      const targetPath = resolveUniqueFilePath(saveBaseDir, desiredName);

      const writeStream = fs.createWriteStream(targetPath);
      let received = 0;
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > this.maxUploadBytes) {
          aborted = true;
          writeStream.destroy();
          fs.rmSync(targetPath, { force: true });
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '作业文件超过大小限制' }));
          req.destroy();
          return;
        }
        writeStream.write(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        writeStream.end(() => {
          const record: SubmissionRecord = {
            id: generateId('sub'),
            studentId: studentId || generateId('anon'),
            studentName,
            seatNo,
            className,
            originalName: sanitizeFileName(rawFileName),
            savedName: path.basename(targetPath),
            savedPath: targetPath,
            size: received,
            submittedAt: Date.now(),
          };
          this.submissions.push(record);
          if (student) {
            student.submissionCount += 1;
          }
          this.addSystemLog(`收到作业：${seatNo}号 ${studentName} → ${record.savedName}`);
          this.emitState();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, submission: record }));
        });
      });

      req.on('error', () => {
        aborted = true;
        writeStream.destroy();
        fs.rmSync(targetPath, { force: true });
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private forwardBroadcastPacket(packet: Buffer, excludeStudentId?: string): void {
    for (const [id, conn] of this.sockets.entries()) {
      if (excludeStudentId && id === excludeStudentId) continue;
      if (this.broadcastTargets && !this.broadcastTargets.has(id)) continue;
      // Drop frames for slow connections to prevent unbounded memory buffering
      if (conn.ws.readyState === WebSocket.OPEN && conn.ws.bufferedAmount < 1024 * 1024) {
        conn.ws.send(packet);
      }
    }
  }

  private sendJsonToStudent(studentId: string, msg: TeacherToStudentMessage): void {
    const conn = this.sockets.get(studentId);
    if (conn && conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(msg));
    }
  }

  private broadcastJson(msg: TeacherToStudentMessage): void {
    const payload = JSON.stringify(msg);
    for (const conn of this.sockets.values()) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(payload);
      }
    }
  }

  private addSystemLog(text: string): void {
    this.chatLogs.push({
      id: generateId('sys'),
      ts: Date.now(),
      fromRole: 'system',
      fromName: '系统',
      text,
    });
  }

  private emitState(): void {
    this.emit('state-changed', this.getSnapshot());
  }
}
