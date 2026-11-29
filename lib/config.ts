// Settings that used to be only environment variables, now also saved in the app (Settings → App settings).
//
// Each entry below is a variable the app reads. A value saved in Settings wins; otherwise the variable applies, then
// the default. Values are kept as the variable's own text ("off", "on", "15"), so the code that reads them is
// unchanged: it reads appEnv() instead of process.env. appEnv() is synchronous: the saved values are loaded into
// memory by refreshConfig(), which getDb() calls (at most every 15 seconds), and by saveConfig().
//
// What stays a variable only, and why, is in docs/install.md#settings-or-variables: the database and sign-in setup,
// folders, ports, the schedule and anything read before the database opens.
import { inArray, like } from 'drizzle-orm';
import { settings } from './db/schema';
import type { DB } from './db/types';
import { SecretBoxError, open, seal, settingsSecret } from './secret-box';

export type Env = Record<string, string | undefined>;
export type Group = 'keys' | 'channels' | 'email' | 'alerts' | 'budgets' | 'rebrickable' | 'brickset' | 'barcodes' | 'downloads' | 'access' | 'links' | 'backups';
export const GROUPS: [Group, string][] = [
  ['keys', 'Service keys'], ['channels', 'Alert channels'], ['email', 'Email'],
  ['alerts', 'Alerts'], ['budgets', 'Sync and API budgets'], ['rebrickable', 'Rebrickable'], ['brickset', 'Brickset'], ['barcodes', 'Barcode scanning'],
  ['downloads', 'Photos and downloads'], ['access', 'MCP and sign-up'], ['links', 'Links'], ['backups', 'Backups'],
];

type Base = { env: string; group: Group; label: string; help: string; /** Only applies after a restart or redeploy. */ restart?: boolean };
export type Entry = Base & (
  | { kind: 'number'; default: number | null; min: number; max: number; step?: number; unit?: string }
  | { kind: 'switch'; on: string; off: string; default: boolean }
  | { kind: 'choice'; options: [string, string][]; default: string }
  | { kind: 'list'; options: [string, string][]; default: string[] }
  | { kind: 'text'; format: 'url' | 'emails' | 'plain'; default: string }
  /** A key, token or password: saved encrypted (lib/secret-box.ts) and never shown again. */
  | { kind: 'secret'; default: '' }
);

export const REGISTRY: Entry[] = [
  // Service keys (encrypted; need SETTINGS_SECRET)
  { env: 'BRICKLINK_CONSUMER_KEY', group: 'keys', kind: 'secret', default: '', label: 'BrickLink consumer key', help: 'From bricklink.com → API. All four BrickLink values are needed.' },
  { env: 'BRICKLINK_CONSUMER_SECRET', group: 'keys', kind: 'secret', default: '', label: 'BrickLink consumer secret', help: '' },
  { env: 'BRICKLINK_TOKEN', group: 'keys', kind: 'secret', default: '', label: 'BrickLink token', help: 'Registered for this server’s public IP address, or 0.0.0.0.' },
  { env: 'BRICKLINK_TOKEN_SECRET', group: 'keys', kind: 'secret', default: '', label: 'BrickLink token secret', help: '' },
  { env: 'REBRICKABLE_API_KEY', group: 'keys', kind: 'secret', default: '', label: 'Rebrickable key', help: 'Themes, minifigures, parts lists and the set-list sync.' },
  { env: 'BRICKSET_API_KEY', group: 'keys', kind: 'secret', default: '', label: 'Brickset key', help: 'Retail prices, retirement dates, instructions and the set-list sync.' },
  { env: 'COMPARETHEBRICKS_API_KEY', group: 'keys', kind: 'secret', default: '', label: 'CompareTheBricks key', help: 'Barcode lookups.' },
  { env: 'BRICKECONOMY_API_KEY', group: 'keys', kind: 'secret', default: '', label: 'BrickEconomy key', help: 'Barcode lookups (needs BrickEconomy Premium).' },
  // Alert channels
  { env: 'ALERT_WEBHOOK_URL', group: 'channels', kind: 'secret', default: '', label: 'Webhook address', help: 'ntfy, Discord, or any URL that takes JSON (n8n, Home Assistant). Kept secret: anyone with it can post.' },
  { env: 'ALERT_TELEGRAM_BOT_TOKEN', group: 'channels', kind: 'secret', default: '', label: 'Telegram bot token', help: 'From @BotFather.' },
  { env: 'ALERT_TELEGRAM_CHAT_ID', group: 'channels', kind: 'text', format: 'plain', default: '', label: 'Telegram chat ID', help: '' },
  { env: 'ALERT_PUSHOVER_TOKEN', group: 'channels', kind: 'secret', default: '', label: 'Pushover application token', help: '' },
  { env: 'ALERT_PUSHOVER_USER', group: 'channels', kind: 'secret', default: '', label: 'Pushover user key', help: '' },
  { env: 'ALERT_GOTIFY_URL', group: 'channels', kind: 'text', format: 'url', default: '', label: 'Gotify address', help: '' },
  { env: 'ALERT_GOTIFY_TOKEN', group: 'channels', kind: 'secret', default: '', label: 'Gotify application token', help: '' },
  // Email (sign-in mail and email alerts)
  { env: 'EMAIL_PROVIDER', group: 'email', kind: 'choice', default: '', options: [['', 'None'], ['smtp', 'SMTP'], ['resend', 'Resend'], ['postmark', 'Postmark'], ['ses', 'Amazon SES'], ['cloudflare', 'Cloudflare Email']], label: 'Email provider', help: 'For password resets, invitations, sign-in links and email alerts. SMTP doesn’t work on Cloudflare Workers.' },
  { env: 'EMAIL_FROM', group: 'email', kind: 'text', format: 'plain', default: '', label: 'Sender', help: 'For example: Brickfolio <noreply@example.com>' },
  { env: 'SMTP_HOST', group: 'email', kind: 'text', format: 'plain', default: '', label: 'SMTP server', help: '' },
  { env: 'SMTP_PORT', group: 'email', kind: 'number', default: null, min: 1, max: 65535, label: 'SMTP port', help: 'Blank: 465 with TLS, else 587.' },
  { env: 'SMTP_SECURE', group: 'email', kind: 'switch', on: 'true', off: 'false', default: false, label: 'SMTP over TLS', help: 'On for port 465; off uses STARTTLS when the server offers it.' },
  { env: 'SMTP_USER', group: 'email', kind: 'text', format: 'plain', default: '', label: 'SMTP user', help: '' },
  { env: 'SMTP_PASSWORD', group: 'email', kind: 'secret', default: '', label: 'SMTP password', help: '' },
  { env: 'RESEND_API_KEY', group: 'email', kind: 'secret', default: '', label: 'Resend API key', help: '' },
  { env: 'POSTMARK_SERVER_TOKEN', group: 'email', kind: 'secret', default: '', label: 'Postmark server token', help: '' },
  { env: 'AWS_SES_REGION', group: 'email', kind: 'text', format: 'plain', default: '', label: 'Amazon SES region', help: 'For example: eu-west-1' },
  { env: 'AWS_ACCESS_KEY_ID', group: 'email', kind: 'secret', default: '', label: 'AWS access key ID', help: '' },
  { env: 'AWS_SECRET_ACCESS_KEY', group: 'email', kind: 'secret', default: '', label: 'AWS secret access key', help: '' },
  { env: 'CLOUDFLARE_ACCOUNT_ID', group: 'email', kind: 'text', format: 'plain', default: '', label: 'Cloudflare account ID', help: 'Cloudflare Email over its API (not needed with a send_email binding).' },
  { env: 'CLOUDFLARE_EMAIL_API_TOKEN', group: 'email', kind: 'secret', default: '', label: 'Cloudflare Email API token', help: '' },
  // Alerts. The defaults for sets you own are in Settings → Alerts and sync → Sets you own (lib/service/owned-alerts.ts).
  { env: 'ALERT_EMAIL_TO', group: 'alerts', kind: 'text', format: 'emails', default: '', label: 'Email alerts to', help: 'Comma-separated addresses. Uses the email provider set up for sign-in mail.' },
  { env: 'ALERT_WEBHOOK_FORMAT', group: 'alerts', kind: 'choice', default: '', options: [['', 'Pick from the address'], ['ntfy', 'ntfy'], ['discord', 'Discord'], ['json', 'JSON']], label: 'Webhook format', help: 'ntfy and Discord are recognised by their address; anything else gets JSON.' },
  { env: 'PRICE_SWING_PCT', group: 'alerts', kind: 'number', default: 10, min: 0, max: 1000, step: 0.5, unit: '%', label: 'Wishlist price swing', help: 'Alert when a wish’s average sold price moves this much. 0 turns it off.' },
  { env: 'RETIRE_ALERT_DAYS', group: 'alerts', kind: 'number', default: 60, min: 0, max: 3650, unit: 'days', label: 'Wish retiring within', help: 'Alert when a wishlist set’s Brickset exit date is this close. 0 turns it off.' },
  { env: 'DESIGNER_ALERT_DAYS', group: 'alerts', kind: 'number', default: 7, min: 0, max: 365, unit: 'days', label: 'Designer Program pre-order within', help: 'Alert this many days before a followed pre-order opens (and 3 days before it closes). 0 turns it off.' },
  { env: 'OFFER_MAX_AGE_DAYS', group: 'alerts', kind: 'number', default: 3, min: 1, max: 30, unit: 'days', label: 'Retailer offers count for', help: 'How long a posted retailer offer counts for alerts and the Wishlist page.' },
  { env: 'SYNC_ALERT', group: 'alerts', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Sync problem alerts', help: 'Alert when a sync fails or finishes with problems, and when it’s clean again.' },
  // Budgets
  { env: 'OTHER_GUIDE_DAILY_CALLS', group: 'budgets', kind: 'number', default: null, min: 0, max: 4500, label: 'New/used price calls per sync', help: 'BrickLink calls for the other condition’s price guide. Blank: your number of sets ÷ 7, plus 10, up to 1,000. 0 turns it off.' },
  { env: 'PARTOUT_DAILY_CALLS', group: 'budgets', kind: 'number', default: 1500, min: 0, max: 4500, label: 'Part price calls per sync', help: 'BrickLink calls for part-out values, from what’s left of the daily 5,000. 0 turns part-out pricing off.' },
  { env: 'REBRICKABLE_ID_PAGES_PER_SYNC', group: 'rebrickable', kind: 'number', default: 20, min: 0, max: 200, label: 'Rebrickable part-number pages per sync', help: 'Pages of 1,000 parts read to map Rebrickable numbers to BrickLink’s. 0 turns it off.' },
  // Rebrickable
  { env: 'REBRICKABLE_PARTS', group: 'rebrickable', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Parts lists from Rebrickable', help: 'Saves BrickLink calls. Off keeps parts lists on BrickLink.' },
  { env: 'REBRICKABLE_PARTS_MAX_UNMAPPED', group: 'rebrickable', kind: 'number', default: 2, min: 0, max: 100, step: 0.5, unit: '%', label: 'Most unmatched part lots', help: 'Above this share of lots without a BrickLink match, the set’s list comes from BrickLink instead.' },
  { env: 'REBRICKABLE_ALTERNATES_PER_SYNC', group: 'rebrickable', kind: 'number', default: 40, min: 0, max: 1000, label: 'Sets checked for alternate builds per sync', help: 'Each is one Rebrickable call. 0 stops looking for alternate builds.' },
  { env: 'REBRICKABLE_ALTERNATES_RECHECK_DAYS', group: 'rebrickable', kind: 'number', default: 90, min: 1, max: 3650, unit: 'days', label: 'Check a set’s alternate builds again after', help: 'So builds published since the last check appear.' },
  { env: 'REBRICKABLE_CATALOG', group: 'rebrickable', kind: 'choice', default: '', options: [['', 'Automatic'], ['full', 'Full catalog'], ['owned', 'Sets you have only'], ['off', 'Off']], label: 'Catalog downloads', help: 'Rebrickable’s free daily files. Automatic is Full on Docker and “sets you have” on Cloudflare and Vercel (Full isn’t possible there).' },
  // Brickset
  { env: 'INSTRUCTIONS_REGION', group: 'brickset', kind: 'choice', default: 'all', options: [['all', 'All regions'], ['v29', 'North America (V29)'], ['v39', 'Europe and rest of world (V39)']], label: 'Instructions region', help: 'LEGO prints the same booklets for two regions. Show only one region’s on a set’s Instructions tab; all show when none are marked for it.' },
  // Barcodes
  { env: 'BARCODE_SCANNING', group: 'barcodes', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Barcode scanning', help: 'The Scan page.' },
  { env: 'BARCODE_PROVIDERS', group: 'barcodes', kind: 'list', default: ['comparethebricks', 'brickeconomy'], options: [['comparethebricks', 'CompareTheBricks'], ['brickeconomy', 'BrickEconomy']], label: 'Barcode services, in order', help: 'Asked in this order for barcodes Brickfolio doesn’t know yet; each needs its key.' },
  { env: 'BARCODE_PROVIDER_TIMEOUT_MS', group: 'barcodes', kind: 'number', default: 5000, min: 500, max: 30000, step: 100, unit: 'ms', label: 'Barcode service time limit', help: 'How long to wait for each service.' },
  { env: 'COMMUNITY_LIST', group: 'barcodes', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Community barcode list', help: 'Download the barcodes and minifigure codes other collectors confirmed, in the daily sync.' },
  // Downloads
  { env: 'IMAGE_CACHE', group: 'downloads', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Keep copies of photos', help: 'Serves set photos from this server instead of BrickLink and Rebrickable.' },
  { env: 'IMAGE_CACHE_WARM', group: 'downloads', kind: 'number', default: 200, min: 0, max: 5000, label: 'Photos fetched per sync', help: '0 fetches photos only when a page shows them.' },
  { env: 'LDRAW_OMR_SYNC', group: 'downloads', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Look for 3D models', help: 'Ask the LDraw OMR for up to 10 sets without a model in each sync.' },
  // Access
  { env: 'MCP_WRITE', group: 'access', kind: 'switch', on: 'on', off: 'off', default: false, label: 'Let MCP assistants change the collection', help: 'Adds the write tools to /api/mcp (add and change sets, copies and wishes). Permissions apply as in the app.' },
  { env: 'BETTER_AUTH_OPEN_SIGNUP', group: 'access', kind: 'switch', on: '1', off: '0', default: false, label: 'Open sign-up', help: 'Better Auth sign-in only: anyone with a verified email may create an account, not just the people in ALLOWED_USERS.' },
  // Links
  { env: 'APP_URL', group: 'links', kind: 'text', format: 'url', default: '', label: 'App address', help: 'Where you open Brickfolio, for links in alerts. Example: https://brickfolio.tail1234.ts.net' },
  { env: 'SHARE_BASE_URL', group: 'links', kind: 'text', format: 'url', default: '', label: 'Share link address', help: 'The public address for share links, when it differs from the app address.' },
  // Backups
  { env: 'BACKUP_KEEP', group: 'backups', kind: 'number', default: 7, min: 0, max: 365, label: 'Daily backups to keep', help: 'Docker only: copies of the database kept in the backups folder. 0 keeps none.' },
  { env: 'UPDATE_CHECK', group: 'backups', kind: 'switch', on: 'on', off: 'off', default: true, label: 'Check for new versions', help: 'Asks GitHub once a day for the latest release; nothing about your collection is sent.' },
];

const BY_ENV = new Map(REGISTRY.map((e) => [e.env, e]));
export const settingKey = (env: string) => `config.${env}`;

// ---------------------------------------------------------------------------------------------------------------- runtime

let saved: Record<string, string> = {};
let loadedAt = 0;
let unreadable: string[] = [];
const TTL_MS = 15_000;

/** Live view: a saved value, else the variable as it is now. */
const view: Env = new Proxy({} as Env, {
  get: (_, k) => (typeof k === 'string' ? (Object.hasOwn(saved, k) ? saved[k] : process.env[k]) : undefined),
  has: (_, k) => typeof k === 'string' && (Object.hasOwn(saved, k) || k in process.env),
  ownKeys: () => [...new Set([...Object.keys(process.env), ...Object.keys(saved)])],
  getOwnPropertyDescriptor: (_, k) => {
    if (typeof k !== 'string') return undefined;
    const value = Object.hasOwn(saved, k) ? saved[k] : process.env[k];
    return value === undefined ? undefined : { value, enumerable: true, configurable: true, writable: false };
  },
});

/** The environment as the app sees it: the variables, with values saved in Settings on top. */
export function appEnv(): Env {
  return view;
}

function keep(values: Record<string, string>) {
  saved = values;
  loadedAt = Date.now();
}

/** Loads the saved values (at most every 15 seconds unless `force`). Never throws: a database without the table yet keeps the variables. */
export async function refreshConfig(db: DB, force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < TTL_MS) return;
  try {
    const rows = await db.select().from(settings).where(like(settings.key, 'config.%')).all();
    const out: Record<string, string> = {};
    const bad: string[] = [];
    const secret = settingsSecret();
    for (const r of rows) {
      const env = r.key.slice('config.'.length), e = BY_ENV.get(env);
      if (!e) continue;
      if (e.kind !== 'secret') { out[env] = r.value; continue; }
      try {
        if (!secret) throw new SecretBoxError('SETTINGS_SECRET is not set.');
        out[env] = await open(r.value, secret);
      } catch {
        bad.push(env); // unreadable: the variable applies, and Settings asks for it again
      }
    }
    keep(out);
    unreadable = bad;
  } catch {
    loadedAt = Date.now();
  }
}

/** For tests: forget what was loaded. */
export function resetConfig() { keep({}); loadedAt = 0; unreadable = []; }

/** Saved keys that can't be decrypted (SETTINGS_SECRET missing or changed). */
export const unreadableSecrets = () => unreadable;

// ---------------------------------------------------------------------------------------------------------------- checks

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/** Checks one value from the form; '' means "not saved" (the variable or default applies). */
export function checkValue(e: Entry, raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const v = String(raw ?? '').trim();
  if (v === '') return { ok: true, value: '' };
  switch (e.kind) {
    case 'number': {
      const n = Number(v);
      if (!Number.isFinite(n) || n < e.min || n > e.max) return { ok: false, error: `${e.label} must be ${e.min}–${e.max}.` };
      return { ok: true, value: String(n) };
    }
    case 'switch':
      if (v !== e.on && v !== e.off) return { ok: false, error: `${e.label}: choose on or off.` };
      return { ok: true, value: v };
    case 'choice':
      if (!e.options.some(([o]) => o === v)) return { ok: false, error: `${e.label}: not one of the choices.` };
      return { ok: true, value: v };
    case 'list': {
      const items = v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (items.some((i) => !e.options.some(([o]) => o === i)) || new Set(items).size !== items.length) return { ok: false, error: `${e.label}: unknown or repeated service.` };
      return { ok: true, value: items.join(',') };
    }
    case 'secret':
      if (v.length > 4000 || /[\r\n]/.test(v)) return { ok: false, error: `${e.label}: that doesn’t look like a key.` };
      return { ok: true, value: v };
    case 'text':
      if (e.format === 'plain') {
        if (v.length > 300 || /[\r\n]/.test(v)) return { ok: false, error: `${e.label}: too long, or more than one line.` };
        return { ok: true, value: v };
      }
      if (e.format === 'emails') {
        const list = v.split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length || list.some((x) => !EMAIL.test(x))) return { ok: false, error: `${e.label}: enter email addresses, separated by commas.` };
        return { ok: true, value: list.join(', ') };
      }
      try {
        const u = new URL(v);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
        return { ok: true, value: v.replace(/\/+$/, '') };
      } catch {
        return { ok: false, error: `${e.label}: enter an address starting with https://.` };
      }
  }
}

/** Saves the given variables' values; '' removes the saved value. All are checked before anything is written. */
export async function saveConfig(db: DB, changes: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const writes: [string, string][] = [];
  for (const [env, raw] of Object.entries(changes)) {
    const e = BY_ENV.get(env);
    if (!e) return { ok: false, error: `Unknown setting ${env}.` };
    const c = checkValue(e, raw);
    if (!c.ok) return c;
    writes.push([env, c.value]);
  }
  if (writes.some(([env, v]) => v !== '' && BY_ENV.get(env)!.kind === 'secret') && !settingsSecret()) {
    return { ok: false, error: 'Set SETTINGS_SECRET on the server (32 or more random characters) to save keys here.' };
  }
  const gone = writes.filter(([, v]) => v === '').map(([env]) => settingKey(env));
  if (gone.length) await db.delete(settings).where(inArray(settings.key, gone));
  const secret = settingsSecret();
  for (const [env, plain] of writes) {
    if (plain === '') continue;
    const value = BY_ENV.get(env)!.kind === 'secret' ? await seal(plain, secret!) : plain;
    await db.insert(settings).values({ key: settingKey(env), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }
  await refreshConfig(db, true);
  return { ok: true };
}

export type FieldInfo = {
  env: string; group: Group; label: string; help: string; restart: boolean;
  kind: Entry['kind']; min?: number; max?: number; step?: number; unit?: string; options?: [string, string][];
  on?: string; off?: string; format?: string;
  /** What applies now, as the variable's text ('' = the default). */
  value: string;
  /** What the default means, for the form's placeholder. */
  defaultText: string;
  source: 'saved' | 'variable' | 'default';
  /** A saved key that can't be decrypted: SETTINGS_SECRET is missing or changed. */
  unreadable?: boolean;
};

const defaultText = (e: Entry) =>
  e.kind === 'secret' ? '' : e.kind === 'number' ? (e.default == null ? 'automatic' : String(e.default)) : e.kind === 'switch' ? (e.default ? e.on : e.off)
    : e.kind === 'list' ? e.default.join(',') : e.kind === 'choice' ? e.default : e.default;

/** Every setting with its value and where it comes from, for Settings. */
export async function configInfo(db: DB, env: Env = process.env): Promise<FieldInfo[]> {
  await refreshConfig(db, true);
  return REGISTRY.map((e) => {
    const s = saved[e.env], v = env[e.env];
    if (e.kind === 'secret') {
      // Never the value: only whether one is saved here or set on the server.
      const bad = unreadable.includes(e.env);
      return {
        env: e.env, group: e.group, label: e.label, help: e.help, restart: !!e.restart, kind: e.kind, value: '', defaultText: '',
        source: s !== undefined ? 'saved' as const : v ? 'variable' as const : 'default' as const, ...(bad ? { unreadable: true } : {}),
      };
    }
    const { env: name, group, label, help, restart, kind } = e;
    const extra = e.kind === 'number' ? { min: e.min, max: e.max, step: e.step, unit: e.unit } : e.kind === 'switch' ? { on: e.on, off: e.off }
      : e.kind === 'choice' || e.kind === 'list' ? { options: e.options } : { format: e.format };
    return {
      env: name, group, label, help, restart: !!restart, kind, ...extra,
      value: s ?? (v !== undefined && v !== '' ? v : ''),
      defaultText: defaultText(e),
      source: s !== undefined ? 'saved' : v !== undefined && v !== '' ? 'variable' : 'default',
    };
  });
}
