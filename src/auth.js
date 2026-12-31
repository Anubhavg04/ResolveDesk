import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const PASSWORD_BYTES = 64;

export function validPassword(password) {
  return typeof password === 'string' && password.length >= 12 &&
    Buffer.byteLength(password, 'utf8') <= 1024;
}

export async function hashPassword(password) {
  if (!validPassword(password)) throw new Error('Password must be 12-1024 bytes');
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, PASSWORD_BYTES);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || typeof encoded !== 'string') return false;
  const [scheme, saltText, keyText, extra] = encoded.split('$');
  if (scheme !== 'scrypt' || !saltText || !keyText || extra !== undefined) return false;
  const salt = Buffer.from(saltText, 'base64url');
  const expected = Buffer.from(keyText, 'base64url');
  if (salt.length !== 16 || expected.length !== PASSWORD_BYTES) return false;
  const actual = await scrypt(password, salt, PASSWORD_BYTES);
  return timingSafeEqual(actual, expected);
}

export function newSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}
