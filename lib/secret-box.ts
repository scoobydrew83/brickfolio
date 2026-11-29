// Encrypts keys and tokens saved in Settings (lib/config.ts) so the database and its backups never hold them readable.
// AES-256-GCM through Web Crypto (Node, Cloudflare Workers), with a key derived from SETTINGS_SECRET and a fresh
// 12-byte IV per value. Stored as `v1:<iv>:<ciphertext>`, both base64. A changed or missing SETTINGS_SECRET makes
// saved values unreadable: they are then ignored (the variables apply) and Settings asks for them again.

export const SECRET_PREFIX = 'v1:';
export class SecretBoxError extends Error {}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** SETTINGS_SECRET, when it's long enough to be a real key (at least 32 characters). */
export function settingsSecret(env: Record<string, string | undefined> = process.env): string | null {
  const s = env.SETTINGS_SECRET?.trim();
  return s && s.length >= 32 ? s : null;
}

const keys = new Map<string, Promise<CryptoKey>>();
function keyFor(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle.digest('SHA-256', new TextEncoder().encode(`brickfolio-settings:${secret}`))
      .then((raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
    keys.set(secret, k);
  }
  return k;
}

export async function seal(plain: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(secret), new TextEncoder().encode(plain)));
  return `${SECRET_PREFIX}${b64(iv)}:${b64(ct)}`;
}

/** The value, or a SecretBoxError when it was sealed with another key or isn't a sealed value. */
export async function open(sealed: string, secret: string): Promise<string> {
  const [, iv, ct] = sealed.startsWith(SECRET_PREFIX) ? sealed.split(':') : [];
  if (!iv || !ct) throw new SecretBoxError('Not a sealed value.');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await keyFor(secret), unb64(ct));
    return new TextDecoder().decode(plain);
  } catch {
    throw new SecretBoxError('Sealed with another SETTINGS_SECRET.');
  }
}
