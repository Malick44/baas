import { scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import * as argon2 from "argon2";
import bcrypt from "bcrypt";
import { HttpError } from "./control.js";

const policy = { type: argon2.argon2id, version: 19, memoryCost: 19456, timeCost: 2, parallelism: 1, hashLength: 32 } as const;
const derive = promisify(scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
// Only accept known profiles. A stored string must never dictate arbitrary native work.
const current = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{21}[AQgw]\$[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;
const legacy = /^scrypt\$([A-Za-z0-9_-]{21}[AQgw])\$([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;
const imported = /^\$2[aby]\$(0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/;

// Shared by dashboard and project auth, in addition to per-project admission limits.
let active = 0;
async function limited<T>(op: () => Promise<T>): Promise<T> {
  if (active >= 8) throw new HttpError(429, "Too many sign-in requests at once, retry shortly");
  active++;
  try {
    return await op();
  } finally {
    active--;
  }
}

export function hashPassword(password: string): Promise<string> {
  return limited(() => argon2.hash(password, policy));
}

export function needsPasswordRehash(stored: string | null): boolean {
  return !!stored && (legacy.test(stored) || imported.test(stored));
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!password || password.length > 256) return false;
  if (stored && current.test(stored)) return limited(() => argon2.verify(stored, password));
  if (stored && imported.test(stored)) {
    // Never bind an unverified suffix to the new hash. PHP's 2y uses corrected 2b semantics.
    if (Buffer.byteLength(password) > 72) return false;
    return limited(() => bcrypt.compare(password, stored.replace(/^\$2y\$/, "$2b$")));
  }
  const parts = stored && legacy.exec(stored);
  if (parts) {
    const actual = await limited(() => derive(password, Buffer.from(parts[1]!, "base64url"), 32,
      { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
    return timingSafeEqual(actual, Buffer.from(parts[2]!, "base64url"));
  }
  // Missing, passwordless and unsupported records still incur normal password work.
  await hashPassword(password);
  return false;
}
