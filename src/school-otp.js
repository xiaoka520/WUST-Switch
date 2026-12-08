import { createHmac } from 'node:crypto';
import { HttpError } from './protocol.js';

export function parseOTP(input) {
  if (typeof input !== 'string' || input.length > 4096) throw new HttpError(400, '请输入 OTP 密钥或 otpauth 链接');
  let secret = input.trim();
  let period = 30;
  let algorithm = 'sha1';
  if (secret.startsWith('otpauth://')) {
    let url;
    try { url = new URL(secret); } catch { throw new HttpError(400, 'OTP 链接无效'); }
    if (url.hostname !== 'totp' || (url.searchParams.get('digits') ?? '6') !== '6') {
      throw new HttpError(400, '学校 OTP 需要六位 TOTP');
    }
    period = Number(url.searchParams.get('period') ?? '30');
    algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    secret = url.searchParams.get('secret') ?? '';
  }
  secret = secret.replace(/\s/g, '').toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{16,1024}$/.test(secret) || ![0, 2, 4, 5, 7].includes(secret.length % 8) ||
      !Number.isInteger(period) || period < 1 || period > 300 ||
      !['sha1', 'sha256', 'sha512'].includes(algorithm)) throw new HttpError(400, 'OTP 密钥或参数无效');
  let bits = '';
  for (const character of secret) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(character).toString(2).padStart(5, '0');
  const bytes = bits.match(/.{8}/g) ?? [];
  if (/1/.test(bits.slice(bytes.length * 8))) throw new HttpError(400, 'OTP Base32 编码无效');
  return {seed: Buffer.from(bytes.map(byte => parseInt(byte, 2))).toString('base64'), period, algorithm};
}

export function otpCode(secret, time = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(time / 1000 / secret.period))));
  const seed = Buffer.from(secret.seed, 'base64');
  try {
    const mac = createHmac(secret.algorithm, seed).update(counter).digest();
    const offset = mac.at(-1) & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
  } finally { seed.fill(0); }
}
