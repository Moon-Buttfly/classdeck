import { execFile } from 'node:child_process';
import { PowerActionType, ProcessPolicy } from '../shared/protocol';

export interface RunningProcessEntry {
  processName: string;
  windowTitle: string;
}

export interface PolicyViolation {
  processName: string;
  windowTitle: string;
  matchedProcess?: string;
  matchedWindow?: string;
}

export const PROTECTED_SYSTEM_PROCESSES = new Set([
  'system',
  'idle',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'svchost.exe',
  'dwm.exe',
  'explorer.exe',
  'taskmgr.exe',
  'conhost.exe',
  'cmd.exe',
  'powershell.exe',
  'electron.exe',
  'classdeck.exe',
  '智课通 classdeck.exe',
  'node.exe',
  'sihost.exe',
  'fontdrvhost.exe',
  'ctfmon.exe',
  'searchhost.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'runtimebroker.exe',
]);

export const DEFAULT_PROCESS_POLICY: ProcessPolicy = {
  enabled: false,
  mode: 'warn',
  blockedProcesses: [
    'steam.exe',
    'wegame.exe',
    'tgp_daemon.exe',
    'leagueclient.exe',
    'yuanshen.exe',
    'genshinimpact.exe',
    'minecraft.exe',
    'javaw.exe',
    'plantsvszombies.exe',
    '4399box.exe',
  ],
  blockedWindowKeywords: [
    '4399',
    '7k7k',
    'poki',
    '小游戏',
    '英雄联盟',
    '原神',
    'Steam',
    'WeGame',
    '我的世界',
    '抖音',
    '哔哩哔哩',
  ],
};

function normalizeProcName(name: string): string {
  const clean = (name || '').trim().toLowerCase();
  if (!clean) return '';
  return clean.endsWith('.exe') ? clean : `${clean}.exe`;
}

export function evaluateProcessPolicy(
  policy: ProcessPolicy,
  running: RunningProcessEntry[],
): PolicyViolation[] {
  if (!policy.enabled) return [];

  const blockedProcs = new Set(
    (policy.blockedProcesses || []).map(normalizeProcName).filter(Boolean),
  );
  const blockedKeywords = (policy.blockedWindowKeywords || [])
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0);

  const violations: PolicyViolation[] = [];
  const seen = new Set<string>();

  for (const item of running) {
    const proc = normalizeProcName(item.processName);
    if (!proc || PROTECTED_SYSTEM_PROCESSES.has(proc)) continue;

    const title = (item.windowTitle || '').trim();
    const titleLower = title.toLowerCase();

    let matchedProcess: string | undefined;
    let matchedWindow: string | undefined;

    if (blockedProcs.has(proc)) {
      matchedProcess = proc;
    }

    if (titleLower) {
      const hitKw = blockedKeywords.find((kw) => titleLower.includes(kw));
      if (hitKw) {
        matchedWindow = `${title} (命中:${hitKw})`;
      }
    }

    if (matchedProcess || matchedWindow) {
      const dedupKey = `${proc}|${matchedWindow || ''}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        violations.push({
          processName: proc,
          windowTitle: title,
          matchedProcess,
          matchedWindow,
        });
      }
    }
  }

  return violations;
}

export function inspectWindowsProcesses(): Promise<RunningProcessEntry[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);

  return new Promise((resolve) => {
    const psScript =
      'Get-Process | ForEach-Object { [PSCustomObject]@{ p = $_.ProcessName; t = $_.MainWindowTitle } } | ConvertTo-Json -Compress';
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 4000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            arr
              .filter((x) => x && typeof x.p === 'string')
              .map((x) => ({
                processName: `${x.p}.exe`,
                windowTitle: typeof x.t === 'string' ? x.t : '',
              })),
          );
        } catch {
          resolve([]);
        }
      },
    );
  });
}

const SAFE_IMAGE_NAME_RE = /^[a-zA-Z0-9._\-\u4e00-\u9fa5]{1,80}\.exe$/i;

export function killWindowsProcess(imageName: string): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const normalized = normalizeProcName(imageName);
  if (!SAFE_IMAGE_NAME_RE.test(normalized) || PROTECTED_SYSTEM_PROCESSES.has(normalized)) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    execFile(
      'taskkill.exe',
      ['/F', '/IM', normalized],
      { timeout: 3500, windowsHide: true },
      (err) => {
        resolve(!err);
      },
    );
  });
}

export function executeWindowsPowerAction(
  action: PowerActionType,
  delaySeconds = 15,
  reason?: string,
): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const safeDelay = Math.max(5, Math.min(300, Math.round(delaySeconds || 15)));
  const safeReason = (reason || '教师端远程电源管控，请立即保存当前作业').replace(/[\r\n"]/g, ' ').slice(0, 120);

  let args: string[];
  if (action === 'cancel_shutdown') {
    args = ['/a'];
  } else if (action === 'restart') {
    args = ['/r', '/t', String(safeDelay), '/c', safeReason];
  } else {
    args = ['/s', '/t', String(safeDelay), '/c', safeReason];
  }

  return new Promise((resolve) => {
    execFile('shutdown.exe', args, { timeout: 3500, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}
