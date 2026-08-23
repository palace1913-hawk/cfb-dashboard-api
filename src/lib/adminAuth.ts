// Organizer-key verification.
//
// Before this file the key was compared with `===` against a plaintext value
// in ff_config, in five separate places. Two problems with that:
//
//   1. The key sat in the database in the clear. Anyone with a D1 console —
//      or a query that happened to SELECT * FROM ff_config — read it.
//   2. `===` on strings short-circuits at the first differing byte, so how
//      long the comparison takes leaks how much of the key was right. Over a
//      network that is mostly theoretical, but it costs nothing to remove.
//
// Stored form is now `sha256:<salt-hex>:<hash-hex>`. A plaintext value is
// still accepted once — and silently upgraded to the hashed form on the first
// successful use — so nobody has to go and re-enter anything.

const PREFIX = "sha256:";

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

export function randomSaltHex(bytes = 16): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** `sha256:<salt>:<hash>` for a key. */
export async function hashKey(key: string, salt = randomSaltHex()): Promise<string> {
  return `${PREFIX}${salt}:${await sha256Hex(salt + key)}`;
}

export function isHashed(stored: string): boolean {
  return typeof stored === "string" && stored.startsWith(PREFIX) && stored.split(":").length === 3;
}

export function parseStored(stored: string): { salt: string; hash: string } | null {
  if (!isHashed(stored)) return null;
  const [, salt, hash] = stored.split(":");
  return salt && hash ? { salt, hash } : null;
}

/**
 * Compare two strings in time that does not depend on where they differ.
 *
 * Both sides are digested first, so this is also independent of length — a
 * plain byte loop over the raw values would still leak how long the real key
 * is through how many iterations it runs.
 */
export async function constantTimeEquals(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(da), y = new Uint8Array(db);
  // The length term is belt-and-braces: both operands are SHA-256 digests, so
  // it is always 0 today. It stays in case this is ever handed raw bytes, and
  // it is deliberately untested because there is no input that can trip it.
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Verify a supplied key against the stored value, hashed or legacy plaintext. */
export async function matchesStored(supplied: string, stored: string): Promise<boolean> {
  const parsed = parseStored(stored);
  if (!parsed) return constantTimeEquals(supplied, stored);
  return constantTimeEquals(await sha256Hex(parsed.salt + supplied), parsed.hash);
}

export interface AdminCheck {
  ok: boolean;
  /** true when a legacy plaintext value was just rewritten as a hash. */
  upgraded: boolean;
}

/**
 * The one place any route should ask "is this the organizer?".
 *
 * An empty or missing supplied key is rejected before anything else: without
 * that, a database whose admin_key row was deleted would treat `undefined`
 * against `undefined` as a match and open every admin endpoint.
 */
export async function verifyAdminKey(env: Env, supplied: unknown): Promise<AdminCheck> {
  const given = typeof supplied === "string" ? supplied : "";
  if (!given) return { ok: false, upgraded: false };

  const row = await env.DB
    .prepare(`SELECT value FROM ff_config WHERE key = 'admin_key'`)
    .first<{ value: string }>();
  const stored = row?.value;
  if (!stored) return { ok: false, upgraded: false };

  const ok = await matchesStored(given, stored);
  if (!ok) return { ok: false, upgraded: false };

  if (!isHashed(stored)) {
    try {
      await env.DB
        .prepare(`UPDATE ff_config SET value = ? WHERE key = 'admin_key'`)
        .bind(await hashKey(given))
        .run();
      console.log("[admin] organizer key upgraded from plaintext to salted hash");
      return { ok: true, upgraded: true };
    } catch (e) {
      // A failed upgrade must not fail the request that was otherwise valid.
      console.error("[admin] key upgrade failed, continuing:", e);
    }
  }
  return { ok: true, upgraded: false };
}

/** Store a new key, always hashed. */
export async function setAdminKey(env: Env, newKey: string): Promise<void> {
  await env.DB
    .prepare(`INSERT INTO ff_config (key, value) VALUES ('admin_key', ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(await hashKey(newKey))
    .run();
}
