export const DEFAULT_SERVER_PORT = 29100;
export const DEFAULT_DISCOVERY_PORT = 29101;
export const DISCOVERY_MAGIC = 'CLASSDECK_LAN_V1';

export enum BinaryFrameType {
  TeacherBroadcast = 1,
  StudentThumbnail = 2,
  StudentDemoBroadcast = 3,
}

export interface BinaryFrameMeta {
  studentId?: string;
  width?: number;
  height?: number;
  ts: number;
  seq: number;
}

export interface DecodedBinaryFrame {
  type: BinaryFrameType;
  meta: BinaryFrameMeta;
  payload: Buffer;
}

export function encodeBinaryFrame(
  type: BinaryFrameType,
  meta: BinaryFrameMeta,
  payload: Buffer,
): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  if (metaBuf.length > 65535) {
    throw new Error('Binary frame metadata exceeds 65535 bytes');
  }
  const header = Buffer.allocUnsafe(3);
  header.writeUInt8(type, 0);
  header.writeUInt16BE(metaBuf.length, 1);
  return Buffer.concat([header, metaBuf, payload]);
}

export function decodeBinaryFrame(buf: Buffer): DecodedBinaryFrame | null {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const type = buf.readUInt8(0) as BinaryFrameType;
  if (
    type !== BinaryFrameType.TeacherBroadcast &&
    type !== BinaryFrameType.StudentThumbnail &&
    type !== BinaryFrameType.StudentDemoBroadcast
  ) {
    return null;
  }
  const metaLen = buf.readUInt16BE(1);
  if (buf.length < 3 + metaLen) return null;
  try {
    const meta = JSON.parse(buf.subarray(3, 3 + metaLen).toString('utf8')) as BinaryFrameMeta;
    const payload = buf.subarray(3 + metaLen);
    return { type, meta, payload };
  } catch {
    return null;
  }
}

export interface DiscoveryBeacon {
  magic: typeof DISCOVERY_MAGIC;
  roomName: string;
  teacherName: string;
  host: string;
  port: number;
  studentCount: number;
  ts: number;
}

export interface StudentProfile {
  studentId: string;
  name: string;
  seatNo: string;
  className: string;
  hostname: string;
  osVersion: string;
  macAddress?: string;
}

export interface PolicyAlertRecord {
  id: string;
  ts: number;
  studentId: string;
  studentName: string;
  seatNo: string;
  matchedProcess?: string;
  matchedWindow?: string;
  actionTaken: 'warned' | 'killed';
}

export interface ProcessPolicy {
  enabled: boolean;
  mode: 'warn' | 'kill';
  blockedProcesses: string[];
  blockedWindowKeywords: string[];
}

export interface SavedMachineRecord {
  studentId: string;
  seatNo: string;
  name: string;
  hostname: string;
  macAddress: string;
  lastIp: string;
  lastSeenAt: number;
}

export type PowerActionType = 'shutdown' | 'restart' | 'cancel_shutdown';

export interface ExamConfig {
  examId: string;
  title: string;
  durationMinutes: number;
  startedAt: number;
  endsAt: number;
  active: boolean;
  blockInternet: boolean;
  enforceBlacklist: boolean;
  folderName: string;
  extensions: string[];
}

export interface ExamCollectStudentStatus {
  studentId: string;
  studentName: string;
  seatNo: string;
  status: 'pending' | 'collecting' | 'collected' | 'empty' | 'error';
  fileCount: number;
  files: string[];
  error?: string;
  updatedAt: number;
}

export interface StudentRecord extends StudentProfile {
  ip: string;
  macAddress: string;
  connectedAt: number;
  lastSeenAt: number;
  online: boolean;
  locked: boolean;
  internetBlocked: boolean;
  internetBlockMethod: 'firewall' | 'proxy' | 'none';
  handRaised: boolean;
  handNote: string;
  activeWindowTitle: string;
  lastThumbAt: number;
  submissionCount: number;
  alertCount: number;
  lastAlertText: string;
  fileStatuses: Record<string, { status: 'pending' | 'downloading' | 'saved' | 'error'; savedPath?: string; error?: string }>;
}

export interface MaterialItem {
  transferId: string;
  fileName: string;
  size: number;
  downloadPath: string;
  autoOpen: boolean;
  createdAt: number;
}

export interface SubmissionRecord {
  id: string;
  studentId: string;
  studentName: string;
  seatNo: string;
  className: string;
  originalName: string;
  savedName: string;
  savedPath: string;
  size: number;
  submittedAt: number;
}

export interface QuizOption {
  key: string;
  text: string;
}

export interface QuizDefinition {
  quizId: string;
  question: string;
  type: 'single' | 'multiple' | 'boolean';
  options: QuizOption[];
  correctKeys?: string[];
  startedAt: number;
  active: boolean;
}

export interface QuizSummary {
  quiz: QuizDefinition;
  totalResponses: number;
  optionCounts: Record<string, number>;
  correctCount: number;
  responses: Array<{
    studentId: string;
    studentName: string;
    seatNo: string;
    answers: string[];
    isCorrect: boolean | null;
    submittedAt: number;
  }>;
}

export interface ChatLogEntry {
  id: string;
  ts: number;
  fromRole: 'teacher' | 'student' | 'system';
  fromName: string;
  studentId?: string;
  targetStudentId?: string;
  text: string;
  urgent?: boolean;
}

export type BroadcastMode = 'fullscreen' | 'windowed';

export type StudentToTeacherMessage =
  | {
      type: 'student:register';
      payload: StudentProfile;
    }
  | {
      type: 'student:heartbeat';
      payload: { ts: number; activeWindowTitle?: string };
    }
  | {
      type: 'student:raise_hand';
      payload: { raised: boolean; note?: string };
    }
  | {
      type: 'student:chat';
      payload: { text: string };
    }
  | {
      type: 'student:quiz_answer';
      payload: { quizId: string; answers: string[] };
    }
  | {
      type: 'student:file_status';
      payload: {
        transferId: string;
        status: 'downloading' | 'saved' | 'error';
        savedPath?: string;
        error?: string;
      };
    }
  | {
      type: 'student:policy_alert';
      payload: {
        matchedProcess?: string;
        matchedWindow?: string;
        actionTaken: 'warned' | 'killed';
        ts: number;
      };
    }
  | {
      type: 'student:internet_status';
      payload: {
        blocked: boolean;
        method: 'firewall' | 'proxy' | 'none';
        error?: string;
      };
    }
  | {
      type: 'student:exam_collect_status';
      payload: {
        examId: string;
        status: 'collecting' | 'collected' | 'empty' | 'error';
        fileCount: number;
        files: string[];
        error?: string;
      };
    };

export type TeacherToStudentMessage =
  | {
      type: 'teacher:welcome';
      payload: {
        roomName: string;
        teacherName: string;
        sessionId: string;
        locked: boolean;
        lockMessage: string;
        unlockCodeHash: string;
        broadcasting: boolean;
        broadcastMode: BroadcastMode;
        broadcastSourceLabel: string;
        presenterStudentId?: string;
        thumbIntervalMs: number;
        activeQuiz: QuizDefinition | null;
        materials: MaterialItem[];
        processPolicy: ProcessPolicy;
        internetBlocked: boolean;
        internetBlockBrowsers: boolean;
        internetAllowedDomains: string[];
        activeExam: ExamConfig | null;
      };
    }
  | {
      type: 'teacher:lock';
      payload: {
        locked: boolean;
        message: string;
        unlockCodeHash: string;
      };
    }
  | {
      type: 'teacher:broadcast_state';
      payload: {
        active: boolean;
        mode: BroadcastMode;
        sourceLabel: string;
        presenterStudentId?: string;
      };
    }
  | {
      type: 'teacher:monitor_config';
      payload: {
        intervalMs: number;
        quality: number;
        maxWidth: number;
      };
    }
  | {
      type: 'teacher:chat';
      payload: {
        from: string;
        text: string;
        urgent?: boolean;
        ts: number;
      };
    }
  | {
      type: 'teacher:open_url';
      payload: {
        url: string;
        title?: string;
      };
    }
  | {
      type: 'teacher:file_distribute';
      payload: MaterialItem;
    }
  | {
      type: 'teacher:quiz_start';
      payload: QuizDefinition;
    }
  | {
      type: 'teacher:quiz_stop';
      payload: { quizId: string };
    }
  | {
      type: 'teacher:roll_call';
      payload: { studentId: string; studentName: string; seatNo: string; ts: number };
    }
  | {
      type: 'teacher:hand_ack';
      payload: { acknowledged: boolean; reply?: string };
    }
  | {
      type: 'teacher:kick';
      payload: { reason: string };
    }
  | {
      type: 'teacher:policy_update';
      payload: ProcessPolicy;
    }
  | {
      type: 'teacher:power_action';
      payload: {
        action: PowerActionType;
        delaySeconds: number;
        reason?: string;
      };
    }
  | {
      type: 'teacher:internet_control';
      payload: {
        blocked: boolean;
        blockBrowsers: boolean;
        allowedDomains: string[];
      };
    }
  | {
      type: 'teacher:exam_state';
      payload: ExamConfig | null;
    }
  | {
      type: 'teacher:exam_collect';
      payload: {
        examId: string;
        title: string;
        folderName: string;
        extensions: string[];
      };
    };

export function safeParseJsonMessage(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).type === 'string') {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
