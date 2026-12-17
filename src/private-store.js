import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { HttpError } from './protocol.js';

export async function readPrivate(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function savePrivate(file, data) {
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(data), {mode: 0o600, flag: 'wx'});
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
}

// The key lives outside the state directory by default. A deployment may supply a
// separately mounted key file, including a read-only Docker secret.
export class CredentialStore {
  #keyRequired = false;

  constructor(directory) {
    this.keyFile = process.env.WS_CREDENTIAL_KEY_FILE || resolve(directory) + '.credentials-key';
  }

  async #key(create) {
    if (create && !this.#keyRequired) {
      await mkdir(dirname(this.keyFile), {recursive: true, mode: 0o700});
      try { await writeFile(this.keyFile, randomBytes(32).toString('base64') + '\n', {mode: 0o600, flag: 'wx'}); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    try {
      const encoded = (await readFile(this.keyFile, 'utf8')).trim();
      if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('invalid key');
      this.#keyRequired = true;
      return Buffer.from(encoded, 'base64');
    } catch { throw new HttpError(503, '凭据主密钥无法读取，请恢复原主密钥文件'); }
  }

  async read(file, {migrate = true} = {}) {
    const saved = await readPrivate(file);
    if (!saved) return null;
    if (saved.format !== 'wustswitch-aes-256-gcm-v1') {
      // Migrate older local files atomically, retaining their identity metadata.
      if (migrate) await this.save(file, saved);
      return saved;
    }
    this.#keyRequired = true;
    const key = await this.#key(false);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(saved.iv, 'base64'));
      decipher.setAAD(Buffer.from(basename(file)));
      decipher.setAuthTag(Buffer.from(saved.tag, 'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(saved.data, 'base64')), decipher.final()]).toString('utf8'));
    } catch { throw new HttpError(503, '凭据解密失败，请核对主密钥与状态备份'); }
    finally { key.fill(0); }
  }

  async save(file, value) {
    const key = await this.#key(true);
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(basename(file)));
      const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      await savePrivate(file, {format: 'wustswitch-aes-256-gcm-v1', iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64')});
    } finally { key.fill(0); }
  }
}
