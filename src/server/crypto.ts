/**
 * Cryptographic helpers built on node:crypto only.
 * - Passwords: scrypt (N=2^15, r=8, p=1) with per-password salt
 * - Tokens: 32 random bytes, stored only as SHA-256 hashes
 * - Field encryption: AES-256-GCM with versioned envelope (supports key rotation)
 * - TOTP (RFC 6238) for MFA
 */
import crypto from "node:crypto";

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await new Promise<Buffer>((res, rej) =>
    crypto.scrypt(password, salt, 64, SCRYPT, (err, k) => (err ? rej(err) : res(k))),
  );
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) {
    // constant-ish time even when no hash exists
    await hashPassword(password);
    return false;
  }
  const [alg, n, r, p, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt") return false;
  const expected = Buffer.from(keyB64, "base64");
  const key = await new Promise<Buffer>((res, rej) =>
    crypto.scrypt(password, Buffer.from(saltB64, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem }, (err, k) =>
      err ? rej(err) : res(k),
    ),
  );
  return crypto.timingSafeEqual(key, expected);
}

export function passwordPolicyErrors(pw: string): string[] {
  const errs: string[] = [];
  if (pw.length < 12) errs.push("at least 12 characters");
  if (!/[a-z]/.test(pw)) errs.push("a lowercase letter");
  if (!/[A-Z]/.test(pw)) errs.push("an uppercase letter");
  if (!/\d/.test(pw)) errs.push("a number");
  if (!/[^A-Za-z0-9]/.test(pw)) errs.push("a symbol");
  return errs;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function secret(name: string, devFallback: string): string {
  const v = process.env[name];
  if (v) return v;
  if (process.env.NODE_ENV === "production" && process.env.IC_ALLOW_DEV_SECRETS !== "true") {
    throw new Error(`${name} must be set in production`);
  }
  return devFallback;
}

function keyFrom(material: string): Buffer {
  return crypto.createHash("sha256").update(material).digest();
}

/** Current and previous keys allow rotation: decrypt with any, encrypt with current. */
function fieldKeys(): { id: string; key: Buffer }[] {
  const current = secret("FIELD_ENCRYPTION_KEY", "dev-only-field-key-change-me");
  const keys = [{ id: "k1", key: keyFrom(current) }];
  if (process.env.FIELD_ENCRYPTION_KEY_PREVIOUS) keys.push({ id: "k0", key: keyFrom(process.env.FIELD_ENCRYPTION_KEY_PREVIOUS) });
  return keys;
}

export function encryptField(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined || plain === "") return null;
  const { id, key } = fieldKeys()[0];
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${id}:${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
}

export function decryptField(enc: string | null | undefined): string | null {
  if (!enc) return null;
  const [p, v, kid, ivB, tagB, ctB] = enc.split(":");
  if (p !== "enc" || v !== "v1") throw new Error("Unknown ciphertext format");
  const candidates = fieldKeys();
  const ordered = [...candidates.filter((k) => k.id === kid), ...candidates.filter((k) => k.id !== kid)];
  for (const { key } of ordered) {
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
      d.setAuthTag(Buffer.from(tagB, "base64url"));
      return Buffer.concat([d.update(Buffer.from(ctB, "base64url")), d.final()]).toString("utf8");
    } catch {
      /* try next key */
    }
  }
  throw new Error("Unable to decrypt field");
}

export function hmac(data: string, purpose = "default"): string {
  return crypto.createHmac("sha256", secret("APP_SECRET", "dev-only-app-secret-change-me") + ":" + purpose).update(data).digest("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Signed, expiring token: payload.base64url + "." + hmac. */
export function signToken(payload: Record<string, unknown>, ttlSeconds: number, purpose: string): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString("base64url");
  return `${body}.${hmac(body, purpose)}`;
}

export function verifyToken<T = Record<string, unknown>>(token: string, purpose: string): T | null {
  const [body, sig] = token.split(".");
  if (!body || !sig || !safeEqual(sig, hmac(body, purpose))) return null;
  const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
  if (data.exp < Math.floor(Date.now() / 1000)) return null;
  return data;
}

// ─── TOTP (RFC 6238, SHA-1, 30s, 6 digits) ───
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, "").replace(/\s/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const idx = B32.indexOf(c);
    if (idx < 0) throw new Error("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function totpCode(secretB32: string, at = Date.now(), step = 30): string {
  const counter = Math.floor(at / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", base32Decode(secretB32)).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
  return code;
}

export function verifyTotp(secretB32: string, code: string, window = 1): boolean {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return false;
  const now = Date.now();
  for (let w = -window; w <= window; w++) {
    if (safeEqual(totpCode(secretB32, now + w * 30_000), c)) return true;
  }
  return false;
}

export function totpUri(secretB32: string, account: string, issuer = "Investors Circle"): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
