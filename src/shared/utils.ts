import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INVALID_WIN_CHARS = /[<>:"/\\|?*\x00-\x1F]/g;

export function sanitizeFileName(input: string, fallback = 'untitled'): string {
  const base = path.basename(input || '').trim();
  const cleaned = base
    .replace(INVALID_WIN_CHARS, '_')
    .replace(/\.+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 180);
}

export function sanitizeLabel(input: string, fallback = '未命名'): string {
  const cleaned = (input || '')
    .replace(INVALID_WIN_CHARS, '')
    .replace(/\s+/g, '')
    .trim();
  return cleaned ? cleaned.slice(0, 40) : fallback;
}

export function buildSubmissionFileName(
  className: string,
  seatNo: string,
  studentName: string,
  originalName: string,
): string {
  const safeOriginal = sanitizeFileName(originalName, 'work.bin');
  const ext = path.extname(safeOriginal);
  const stem = path.basename(safeOriginal, ext);
  const parts = [
    sanitizeLabel(className, '信息课'),
    sanitizeLabel(seatNo, '00'),
    sanitizeLabel(studentName, '同学'),
    stem.slice(0, 80) || '作业',
  ];
  return `${parts.join('_')}${ext}`;
}

export function resolveUniqueFilePath(directory: string, desiredFileName: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const safeName = sanitizeFileName(desiredFileName, 'file.bin');
  const ext = path.extname(safeName);
  const stem = path.basename(safeName, ext);

  let candidate = path.join(directory, safeName);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${stem}_v${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

export function hashUnlockCode(passcode: string): string {
  return crypto
    .createHash('sha256')
    .update(`classdeck::unlock::${passcode.trim()}`)
    .digest('hex');
}

export function generateId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

const VIRTUAL_ADAPTER_RE =
  /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|tailscale|zerotier|bluetooth|loopback|tap-|tun|npcap/i;

function scoreLanInterface(name: string, address: string): number {
  let score = 0;
  if (VIRTUAL_ADAPTER_RE.test(name)) score -= 100;
  if (/ethernet|以太网|本地连接/i.test(name)) score += 30;
  if (/wi-fi|wlan|无线/i.test(name)) score += 20;
  if (address.startsWith('192.168.')) score += 15;
  else if (address.startsWith('10.')) score += 12;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 10;
  return score;
}

export function getLocalIPv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ address: string; score: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        candidates.push({
          address: info.address,
          score: scoreLanInterface(name, info.address),
        });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const ips = candidates.map((c) => c.address);
  if (ips.length === 0) {
    ips.push('127.0.0.1');
  }
  return ips;
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatDateFolder(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDefaultDesktopSubdir(...segments: string[]): string {
  const desktop = path.join(os.homedir(), 'Desktop');
  const base = fs.existsSync(desktop) ? desktop : os.homedir();
  return path.join(base, ...segments);
}

export function normalizeMacAddress(raw: string): string | null {
  const hex = (raw || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12 || hex === '000000000000') return null;
  return hex.match(/.{2}/g)!.join(':');
}

export function getPrimaryMacAddress(): string {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ mac: string; score: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (
        info.family === 'IPv4' &&
        !info.internal &&
        !info.address.startsWith('169.254.') &&
        info.mac &&
        info.mac !== '00:00:00:00:00:00'
      ) {
        const normalized = normalizeMacAddress(info.mac);
        if (normalized) {
          candidates.push({
            mac: normalized,
            score: scoreLanInterface(name, info.address),
          });
        }
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.mac ?? '';
}

export function buildWolMagicPacket(mac: string): Buffer {
  const normalized = normalizeMacAddress(mac);
  if (!normalized) {
    throw new Error(`无效的 MAC 地址：${mac}`);
  }
  const macBytes = Buffer.from(normalized.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function sendWolPacket(mac: string, broadcastAddress = '255.255.255.255', port = 9): Promise<string> {
  const normalized = normalizeMacAddress(mac);
  if (!normalized) {
    return Promise.reject(new Error(`无效的 MAC 地址：${mac}`));
  }
  const packet = buildWolMagicPacket(normalized);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // ignore
      }
      socket.send(packet, port, broadcastAddress, (err) => {
        socket.close();
        if (err) reject(err);
        else resolve(normalized);
      });
    });
  });
}

export function detectSeatNoFromHostOrIp(
  hostname = os.hostname(),
  ips = getLocalIPv4Addresses(),
): string {
  const host = (hostname || '').trim();
  // Match trailing number in typical lab hostnames like PC-08, STU12, LAB1-25, A03
  const trailingMatch = host.match(/(\d{1,3})$/);
  if (trailingMatch) {
    return trailingMatch[1].padStart(2, '0');
  }
  // Fallback to last octet of primary LAN IPv4 address (excluding localhost)
  const lanIp = ips.find((ip) => ip !== '127.0.0.1');
  if (lanIp) {
    const parts = lanIp.split('.');
    if (parts.length === 4 && /^\d+$/.test(parts[3])) {
      return parts[3].padStart(2, '0');
    }
  }
  return '01';
}

export function escapeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
