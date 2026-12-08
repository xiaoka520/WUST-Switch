import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { HttpError } from './protocol.js';
import { school } from './school-http.js';

const b64 = value => Buffer.from(value).toString('base64url');
const decode = value => Buffer.from(value, 'base64url');
const hash = value => createHash('sha256').update(value).digest();

function verifyOptions(options, create) {
  const rp = create ? options?.rp?.id : options?.rpId ?? 'auth.wust.edu.cn';
  if (!['auth.wust.edu.cn', 'wust.edu.cn'].includes(rp) ||
      typeof options?.challenge !== 'string' || !/^[A-Za-z0-9_-]+=*$/.test(options.challenge) ||
      decode(options.challenge).length < 16 || decode(options.challenge).length > 1024) {
    throw new HttpError(502, '学校通行密钥挑战无效');
  }
  return rp;
}

function authData(rp, flags) {
  return Buffer.concat([hash(rp), Buffer.of(flags, 0, 0, 0, 0)]);
}

function clientData(type, options) {
  return Buffer.from(JSON.stringify({type, challenge: b64(decode(options.challenge)), origin: school, crossOrigin: false}));
}

function cborHeader(type, size) {
  if (size <= 23) return Buffer.of(type + size);
  if (size <= 255) return Buffer.of(type + 24, size);
  return Buffer.of(type + 25, size >> 8, size & 255);
}
function bytes(value) { return Buffer.concat([cborHeader(0x40, value.length), value]); }
function text(value) {
  const buffer = Buffer.from(value);
  return Buffer.concat([cborHeader(0x60, buffer.length), buffer]);
}

export function createPasskey(options) {
  const rp = verifyOptions(options, true);
  if (options.authenticatorSelection?.userVerification === 'required') {
    throw new HttpError(403, '学校要求核验操作者身份，无法登记静默登录密钥');
  }
  const user = options.user?.id;
  if (typeof user !== 'string' || !decode(user).length || decode(user).length > 64 ||
      !options.pubKeyCredParams?.some(value => value.type === 'public-key' && value.alg === -7)) {
    throw new HttpError(502, '学校未提供兼容的通行密钥参数');
  }
  const id = randomBytes(32);
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const jwk = publicKey.export({format: 'jwk'});
  const cose = Buffer.concat([Buffer.of(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21), bytes(decode(jwk.x)),
    Buffer.of(0x22), bytes(decode(jwk.y))]);
  // Enrollment is an explicit user action after the school's own identity check.
  const data = Buffer.concat([authData(rp, 0x41), Buffer.alloc(16), Buffer.of(0, id.length), id, cose]);
  const attestation = Buffer.concat([Buffer.of(0xa3), text('fmt'), text('none'), text('attStmt'), Buffer.of(0xa0),
    text('authData'), bytes(data)]);
  const pkcs8 = privateKey.export({type: 'pkcs8', format: 'der'});
  const record = {id: b64(id), rp, user: b64(decode(user)), privateKey: b64(pkcs8)};
  pkcs8.fill(0);
  const credential = {type: 'public-key', id: record.id, clientExtensionResults: {},
    response: {attestationObject: b64(attestation), clientDataJSON: b64(clientData('webauthn.create', options))}};
  return {record, credential};
}

export function assertPasskey(options, record, {userPresent = false} = {}) {
  const rp = verifyOptions(options, false);
  if (options.userVerification === 'required') {
    throw new HttpError(403, '学校要求核验操作者身份，请使用学校账号登录');
  }
  if (record.rp !== rp || (options.allowCredentials?.length &&
      !options.allowCredentials.some(item => item.type === 'public-key' && b64(decode(item.id)) === record.id))) {
    throw new HttpError(403, '学校没有接受此网关的通行密钥');
  }
  const material = decode(record.privateKey);
  let key;
  try { key = createPrivateKey({key: material, format: 'der', type: 'pkcs8'}); }
  catch { throw new HttpError(503, '网关通行密钥无法读取，请重新登记'); }
  finally { material.fill(0); }
  const data = authData(rp, userPresent ? 0x01 : 0x00);
  const client = clientData('webauthn.get', options);
  return {id: record.id, type: 'public-key', clientExtensionResults: {},
    response: {authenticatorData: b64(data), clientDataJSON: b64(client),
      userHandle: record.user, signature: b64(sign('sha256', Buffer.concat([data, hash(client)]), key))}};
}
