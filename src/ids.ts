import { randomBytes } from 'node:crypto';

/** 24 hex chars like a MongoDB ObjectId (Base44 record ids have this shape): 4-byte time + 8 random bytes. */
export function newId(now = Date.now()): string {
  const t = Math.floor(now / 1000).toString(16).padStart(8, '0');
  return t + randomBytes(8).toString('hex');
}
