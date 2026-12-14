import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

import { AgentSettingsFileStore } from '../../main/libs/agentSettings/storage';
import { AgentError } from './constants';

const VERSION = Buffer.from('lobster-web-models-v1');
const SALT = 16;
const IV = 12;
const TAG = 16;
export const MODEL_SETTINGS = 'models';

export interface WebSecretProtection {
  seal(scope: string, text: string): Buffer;
  open(scope: string, data: Buffer): string;
}

// Supply authenticated encryption in place of Electron safeStorage. Keep only
// the derived key for writes after unlocking, never a password in preferences.
export function modelVault(directory: string, password?: string) {
  let salt: Buffer;
  let key: Buffer;
  const deriveKey = (input: string) => scryptSync(input, salt, 32, { N: 32768, maxmem: 64 * 1024 * 1024 });
  const derive = (value: Buffer) => {
    if (!password || password.length < 8 || password.length > 1024) throw new Error(AgentError.InvalidConfig);
    salt = Buffer.from(value);
    key = deriveKey(password);
    password = undefined;
  };
  const protection: WebSecretProtection = {
    seal(scope, text) {
      if (!key) derive(randomBytes(SALT));
      const iv = randomBytes(IV);
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(scope));
      return Buffer.concat([VERSION, salt, iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    },
    open(scope, buffer) {
      if (!buffer.subarray(0, VERSION.length).equals(VERSION)) throw new Error(AgentError.InvalidConfig);
      const pos = VERSION.length + SALT;
      const storedSalt = buffer.subarray(VERSION.length, pos);
      if (!key) derive(storedSalt);
      if (!salt.equals(storedSalt)) throw new Error(AgentError.InvalidConfig);
      const cipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(pos, pos + IV))
        .setAAD(Buffer.from(scope)).setAuthTag(buffer.subarray(-TAG));
      return Buffer.concat([cipher.update(buffer.subarray(pos + IV, -TAG)), cipher.final()]).toString('utf8');
    },
  };
  const files = new AgentSettingsFileStore(join(directory, 'model-settings'), {
    encryptString: text => protection.seal(MODEL_SETTINGS, text),
    decryptString: data => protection.open(MODEL_SETTINGS, data),
  }, directory);
  function verifyPassword(candidate: string): boolean {
    if (!key || typeof candidate !== 'string' || candidate.length < 8 || candidate.length > 1024) return false;
    const derived = deriveKey(candidate);
    try { return timingSafeEqual(key, derived); } finally { derived.fill(0); }
  }
  return { files, protection, verifyPassword };
}
