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

export const COMMON_BROWSER_PROCESSES = [
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
  'iexplore.exe',
  '360se.exe',
  '360chrome.exe',
  '360chromex.exe',
  'qqbrowser.exe',
  'sogouexplorer.exe',
  '2345explorer.exe',
  'brave.exe',
  'opera.exe',
];

export const FIREWALL_INTERNET_RULE_NAME = 'ClassDeck-Block-Public-Internet';

// All public IPv4 ranges excluding loopback (127.0.0.0/8), RFC1918 LAN
// (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), APIPA (169.254.0.0/16), and multicast/broadcast.
export const PUBLIC_IPV4_BLOCK_RANGES = [
  '1.0.0.0-9.255.255.255',
  '11.0.0.0-126.255.255.255',
  '128.0.0.0-169.253.255.255',
  '169.255.0.0-172.15.255.255',
  '172.32.0.0-192.167.255.255',
  '192.169.0.0-223.255.255.255',
].join(',');

export function buildLanProxyOverride(allowedDomains: string[] = []): string {
  const base = [
    'localhost',
    '127.*',
    '10.*',
    '172.16.*',
    '172.17.*',
    '172.18.*',
    '172.19.*',
    '172.2*',
    '172.30.*',
    '172.31.*',
    '192.168.*',
  ];
  const extras = allowedDomains
    .map((d) => d.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''))
    .filter((d) => /^[a-zA-Z0-9.*\-:]{1,120}$/.test(d));
  return Array.from(new Set([...base, ...extras, '<local>'])).join(';');
}

interface ProxyBackup {
  proxyEnable: number;
  proxyServer: string | null;
  proxyOverride: string | null;
}

let savedProxyBackup: ProxyBackup | null = null;

function runExecFile(file: string, args: string[], timeout = 4500): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

async function setFirewallPublicBlock(blocked: boolean): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  await runExecFile('netsh.exe', [
    'advfirewall',
    'firewall',
    'delete',
    'rule',
    `name=${FIREWALL_INTERNET_RULE_NAME}`,
  ]);
  if (!blocked) {
    return true;
  }
  const res = await runExecFile('netsh.exe', [
    'advfirewall',
    'firewall',
    'add',
    'rule',
    `name=${FIREWALL_INTERNET_RULE_NAME}`,
    'dir=out',
    'action=block',
    `remoteip=${PUBLIC_IPV4_BLOCK_RANGES}`,
    'profile=any',
  ]);
  return res.ok;
}

async function applyProxyInternetBlock(blocked: boolean, allowedDomains: string[] = []): Promise<boolean> {
  if (process.platform !== 'win32') return false;

  const refreshWinInet =
    'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class WinInet { [DllImport(\\"wininet.dll\\")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l); }"; [WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; [WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null;';

  if (blocked) {
    if (!savedProxyBackup) {
      const readRes = await runExecFile('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        '$p = Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" -ErrorAction SilentlyContinue; [PSCustomObject]@{ e = [int]($p.ProxyEnable); s = $p.ProxyServer; o = $p.ProxyOverride } | ConvertTo-Json -Compress',
      ]);
      try {
        const parsed = JSON.parse(readRes.stdout.trim());
        savedProxyBackup = {
          proxyEnable: Number(parsed.e) || 0,
          proxyServer: typeof parsed.s === 'string' ? parsed.s : null,
          proxyOverride: typeof parsed.o === 'string' ? parsed.o : null,
        };
      } catch {
        savedProxyBackup = { proxyEnable: 0, proxyServer: null, proxyOverride: null };
      }
    }

    const overrideStr = buildLanProxyOverride(allowedDomains);
    const script = `$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; Set-ItemProperty -Path $k -Name ProxyEnable -Value 1 -Type DWord; Set-ItemProperty -Path $k -Name ProxyServer -Value '127.0.0.1:1'; Set-ItemProperty -Path $k -Name ProxyOverride -Value '${overrideStr.replace(/'/g, "''")}'; ${refreshWinInet}`;
    const setRes = await runExecFile('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ]);
    return setRes.ok;
  }

  const backup = savedProxyBackup ?? { proxyEnable: 0, proxyServer: null, proxyOverride: null };
  savedProxyBackup = null;
  const cmds = [
    "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'",
    `Set-ItemProperty -Path $k -Name ProxyEnable -Value ${backup.proxyEnable ? 1 : 0} -Type DWord`,
  ];
  if (backup.proxyServer !== null) {
    cmds.push(`Set-ItemProperty -Path $k -Name ProxyServer -Value '${backup.proxyServer.replace(/'/g, "''")}'`);
  } else {
    cmds.push("Remove-ItemProperty -Path $k -Name ProxyServer -ErrorAction SilentlyContinue");
  }
  if (backup.proxyOverride !== null) {
    cmds.push(`Set-ItemProperty -Path $k -Name ProxyOverride -Value '${backup.proxyOverride.replace(/'/g, "''")}'`);
  } else {
    cmds.push("Remove-ItemProperty -Path $k -Name ProxyOverride -ErrorAction SilentlyContinue");
  }
  cmds.push(refreshWinInet);

  const restoreRes = await runExecFile('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    cmds.join('; '),
  ]);
  return restoreRes.ok;
}

export async function setWindowsInternetBlocked(
  blocked: boolean,
  allowedDomains: string[] = [],
): Promise<{ ok: boolean; method: 'firewall' | 'proxy' | 'none' }> {
  if (process.platform !== 'win32') {
    return { ok: true, method: 'none' };
  }

  if (!blocked) {
    await setFirewallPublicBlock(false);
    await applyProxyInternetBlock(false);
    return { ok: true, method: 'none' };
  }

  // Prefer firewall rule if running with admin privileges (and no custom domain whitelist requires proxy filtering)
  if (allowedDomains.length === 0) {
    const fwOk = await setFirewallPublicBlock(true);
    if (fwOk) {
      return { ok: true, method: 'firewall' };
    }
  }

  // Seamless fallback to per-user proxy isolation (no admin needed, supports domain whitelist)
  const proxyOk = await applyProxyInternetBlock(true, allowedDomains);
  return { ok: proxyOk, method: proxyOk ? 'proxy' : 'none' };
}
