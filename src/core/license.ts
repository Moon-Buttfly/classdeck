import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPrimaryMacAddress } from '../shared/utils';

export type LicenseTier = 'free' | 'pro' | 'school';

export type ProFeatureKey =
  | 'roster_check'
  | 'white_label'
  | 'exam_mode'
  | 'broadcast_annotate'
  | 'code_autograde';

export const ALL_PRO_FEATURES: ProFeatureKey[] = [
  'roster_check',
  'white_label',
  'exam_mode',
  'broadcast_annotate',
  'code_autograde',
];

export interface LicensePayload {
  v: 1;
  id: string;
  holder: string;
  tier: 'pro' | 'school';
  machine: string; // XXXX-XXXX-XXXX or '*' for site-wide
  features: ProFeatureKey[];
  issuedAt: string; // YYYY-MM-DD
  expiresAt: string | null; // YYYY-MM-DD or null for perpetual
}

export interface LicenseStatus {
  active: boolean;
  tier: LicenseTier;
  machineCode: string;
  holder: string;
  licenseId: string;
  features: ProFeatureKey[];
  issuedAt: string;
  expiresAt: string | null;
  expired: boolean;
  reason?: string;
}

export const BUILTIN_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAhWVvzm9C2s0Sd/x7zh5LGwwRBDQ5SjjrX0C57K0HFMg=',
  '-----END PUBLIC KEY-----',
].join('\n');

const LICENSE_PREFIX = 'CDPRO';

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function readWindowsMachineGuid(): string {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { timeout: 2500, encoding: 'utf8', windowsHide: true },
    );
    const match = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F\-]+)/i);
    return match ? match[1].trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

let cachedMachineCode: string | null = null;

export function getMachineFingerprint(overrideSeed?: string): string {
  if (!overrideSeed && cachedMachineCode) return cachedMachineCode;
  const rawSeed =
    overrideSeed ||
    readWindowsMachineGuid() ||
    `${os.hostname()}|${getPrimaryMacAddress()}|${os.arch()}`;
  const hex = crypto
    .createHash('sha256')
    .update(`classdeck::machine::v1::${rawSeed}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();
  const formatted = `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
  if (!overrideSeed) cachedMachineCode = formatted;
  return formatted;
}

export function normalizeMachineCode(code: string): string {
  const trimmed = (code || '').trim().toUpperCase();
  if (trimmed === '*') return '*';
  const hex = trimmed.replace(/[^0-9A-F]/g, '');
  if (hex.length !== 12) return trimmed;
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

export function signLicensePayload(
  payload: LicensePayload,
  privateKeyPem: string,
): string {
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const payloadB64 = toBase64Url(payloadBytes);
  const sig = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem);
  return `${LICENSE_PREFIX}.${payloadB64}.${toBase64Url(sig)}`;
}

export function verifyLicenseCode(
  code: string,
  expectedMachineCode: string,
  publicKeyPem = BUILTIN_PUBLIC_KEY_PEM,
  nowDate = new Date(),
): LicenseStatus {
  const cleanMachine = normalizeMachineCode(expectedMachineCode);
  const baseFree: LicenseStatus = {
    active: false,
    tier: 'free',
    machineCode: cleanMachine,
    holder: '开源免费版',
    licenseId: '',
    features: [],
    issuedAt: '',
    expiresAt: null,
    expired: false,
  };

  const trimmed = (code || '').trim().replace(/\s+/g, '');
  if (!trimmed) {
    return { ...baseFree, reason: '未输入授权码' };
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
    return { ...baseFree, reason: '授权码格式无效（应以 CDPRO. 开头）' };
  }

  const [, payloadB64, sigB64] = parts;
  let signatureOk = false;
  try {
    const sigBuf = fromBase64Url(sigB64);
    signatureOk = crypto.verify(
      null,
      Buffer.from(payloadB64, 'utf8'),
      publicKeyPem,
      sigBuf,
    );
  } catch {
    signatureOk = false;
  }

  if (!signatureOk) {
    return { ...baseFree, reason: '授权码签名校验失败，请确认复制完整' };
  }

  let payload: LicensePayload;
  try {
    payload = JSON.parse(fromBase64Url(payloadB64).toString('utf8')) as LicensePayload;
  } catch {
    return { ...baseFree, reason: '授权码载荷损坏' };
  }

  if (payload.v !== 1 || (payload.tier !== 'pro' && payload.tier !== 'school')) {
    return { ...baseFree, reason: '不支持的授权码版本或等级' };
  }

  const boundMachine = normalizeMachineCode(payload.machine || '');
  if (boundMachine !== '*' && boundMachine !== cleanMachine) {
    return {
      ...baseFree,
      holder: payload.holder || '',
      licenseId: payload.id || '',
      reason: `该授权码绑定机器码 ${boundMachine}，与本机 (${cleanMachine}) 不匹配`,
    };
  }

  if (payload.expiresAt) {
    const expireEnd = new Date(`${payload.expiresAt}T23:59:59.999Z`);
    if (Number.isNaN(expireEnd.getTime()) || nowDate.getTime() > expireEnd.getTime()) {
      return {
        ...baseFree,
        holder: payload.holder || '',
        licenseId: payload.id || '',
        issuedAt: payload.issuedAt || '',
        expiresAt: payload.expiresAt,
        expired: true,
        reason: `专业版授权已于 ${payload.expiresAt} 到期，已自动切换为开源免费版`,
      };
    }
  }

  return {
    active: true,
    tier: payload.tier,
    machineCode: cleanMachine,
    holder: payload.holder || '已授权专业版用户',
    licenseId: payload.id || '',
    features: Array.isArray(payload.features) && payload.features.length > 0
      ? payload.features
      : [...ALL_PRO_FEATURES],
    issuedAt: payload.issuedAt || '',
    expiresAt: payload.expiresAt ?? null,
    expired: false,
  };
}

export class LicenseManager {
  private readonly storePath: string;
  private readonly publicKeyPem: string;
  private readonly machineCode: string;
  private currentCode = '';
  private currentStatus: LicenseStatus;

  constructor(options: { storePath?: string; publicKeyPem?: string; machineCode?: string } = {}) {
    const defaultDir =
      process.platform === 'win32' && fs.existsSync('D:\\')
        ? path.join('D:\\', 'ClassDeck')
        : path.join(process.env.APPDATA || os.homedir(), 'ClassDeck');
    this.storePath = options.storePath ?? path.join(defaultDir, 'teacher-license.json');
    this.publicKeyPem = options.publicKeyPem ?? BUILTIN_PUBLIC_KEY_PEM;
    this.machineCode = options.machineCode ?? getMachineFingerprint();
    this.currentStatus = verifyLicenseCode('', this.machineCode, this.publicKeyPem);
    this.load();
  }

  getStatus(): LicenseStatus {
    if (this.currentCode) {
      this.currentStatus = verifyLicenseCode(
        this.currentCode,
        this.machineCode,
        this.publicKeyPem,
      );
    }
    return { ...this.currentStatus, features: [...this.currentStatus.features] };
  }

  hasFeature(feature: ProFeatureKey): boolean {
    const st = this.getStatus();
    if (!st.active) return false;
    if (st.tier === 'school') return true;
    return st.features.includes(feature);
  }

  activate(code: string): LicenseStatus {
    const clean = (code || '').trim().replace(/\s+/g, '');
    const status = verifyLicenseCode(clean, this.machineCode, this.publicKeyPem);
    if (status.active) {
      this.currentCode = clean;
      this.currentStatus = status;
      this.save();
    }
    return status;
  }

  deactivate(): LicenseStatus {
    this.currentCode = '';
    this.currentStatus = verifyLicenseCode('', this.machineCode, this.publicKeyPem);
    try {
      if (fs.existsSync(this.storePath)) fs.rmSync(this.storePath, { force: true });
    } catch {
      // ignore
    }
    return this.getStatus();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.storePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (typeof parsed?.code === 'string' && parsed.code.trim()) {
        this.currentCode = parsed.code.trim();
        this.currentStatus = verifyLicenseCode(
          this.currentCode,
          this.machineCode,
          this.publicKeyPem,
        );
      }
    } catch {
      // ignore invalid cache
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(
        this.storePath,
        JSON.stringify({ code: this.currentCode, updatedAt: Date.now() }, null, 2),
        'utf8',
      );
    } catch {
      // ignore read-only errors
    }
  }
}
