#!/usr/bin/env node
/**
 * 智课通 ClassDeck · 本地离线授权码签发工具 (仅供作者本地使用)
 *
 * 示例：
 *   node tools/keygen.mjs --holder "第一实验中学·1号机房" --machine "A7F2-9C14-3B8E"
 *   node tools/keygen.mjs --holder "第一实验中学·1号机房" --machine "A7F2-9C14-3B8E" --days 365
 *   node tools/keygen.mjs --holder "全校不限机房版" --machine "*" --tier school
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function getArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function toBase64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const privPath = path.resolve(process.cwd(), 'private-keys', 'ed25519-private.pem');
if (!fs.existsSync(privPath)) {
  console.error(`[错误] 未找到私钥文件：${privPath}`);
  console.error('请确保在项目根目录运行，且 private-keys/ed25519-private.pem 存在。');
  process.exit(1);
}

const holder = getArg('--holder');
const machine = getArg('--machine');
const tier = getArg('--tier', 'pro') === 'school' ? 'school' : 'pro';
const daysRaw = getArg('--days', '');
const featuresRaw = getArg('--features', 'roster_check,white_label,exam_mode,broadcast_annotate,code_autograde');

if (!holder || !machine) {
  console.log('用法：');
  console.log('  node tools/keygen.mjs --holder "XX中学1号机房" --machine "XXXX-XXXX-XXXX" [--days 365] [--tier pro|school]');
  console.log('说明：不传 --days 则默认签发永久买断授权；--machine "*" 表示不限制教师机。');
  process.exit(1);
}

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

let expiresAt = null;
if (daysRaw && Number(daysRaw) > 0) {
  const exp = new Date(now.getTime() + Number(daysRaw) * 24 * 60 * 60 * 1000);
  expiresAt = fmtDate(exp);
}

const normMachine =
  machine.trim() === '*'
    ? '*'
    : (() => {
        const hex = machine.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        if (hex.length !== 12) {
          console.error('[错误] 机器码必须为 12 位十六进制字符（如 A7F2-9C14-3B8E）或 "*"');
          process.exit(1);
        }
        return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
      })();

const payload = {
  v: 1,
  id: `CD-${now.getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
  holder: holder.trim(),
  tier,
  machine: normMachine,
  features: featuresRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  issuedAt: fmtDate(now),
  expiresAt,
};

const privateKeyPem = fs.readFileSync(privPath, 'utf8');
const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
const sig = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem);
const licenseCode = `CDPRO.${payloadB64}.${toBase64Url(sig)}`;

console.log('\n================ 智课通 ClassDeck 授权码已签发 ================');
console.log(`授权编号：${payload.id}`);
console.log(`授权单位：${payload.holder}`);
console.log(`授权等级：${payload.tier === 'school' ? '校级版 (School)' : '专业版 (Pro)'}`);
console.log(`绑定机器：${payload.machine}`);
console.log(`有效期至：${payload.expiresAt || '永久买断'}`);
console.log('\n授权码（复制下方整行发给买家）：');
console.log(licenseCode);
console.log('==============================================================\n');
