// Alerts for the sets you own, sent after each sync to every alert channel (lib/service/alerts.ts):
// - a set's value (per copy) moves by its swing % since the last alert;
// - the whole collection's Est. Value moves by the collection swing %;
// - a set reaches the sell target you gave it;
// - a set you own retires soon (Brickset dates).
// Defaults live in settings (Settings → Alerts and sync); each set can override its swing %, set a sell target or be
// muted (the set page). Each alert goes out once and re-arms when its condition clears. Owned copies only: sold and
// parted-out copies don't count.
import { eq } from 'drizzle-orm';
import { sets, settings } from '../db/schema';
import type { DB } from '../db/types';
import { displayNo, money, totals, type SetRow } from '../sets';
import type { Alert, Send } from './alerts';
import { getCurrency, listSets } from './sets';
import { appEnv } from '../config';

export type OwnedAlertDefaults = { setPct: number; collectionPct: number; retireDays: number };
const KEYS = { setPct: 'alertOwnedSetPct', collectionPct: 'alertCollectionPct', retireDays: 'alertOwnedRetireDays' } as const;
const num = (v: string | undefined | null, d: number) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : d; };

/** The defaults: saved in Settings, else OWNED_SWING_PCT / COLLECTION_SWING_PCT / RETIRE_ALERT_DAYS, else 15, 5 and 60. */
export async function ownedAlertDefaults(db: DB, env: Record<string, string | undefined> = appEnv()): Promise<OwnedAlertDefaults> {
  const rows = new Map((await db.select().from(settings).all()).map((r) => [r.key, r.value]));
  return {
    setPct: num(rows.get(KEYS.setPct), num(env.OWNED_SWING_PCT, 15)),
    collectionPct: num(rows.get(KEYS.collectionPct), num(env.COLLECTION_SWING_PCT, 5)),
    retireDays: num(rows.get(KEYS.retireDays), num(env.RETIRE_ALERT_DAYS, 60)),
  };
}

/** Saves the defaults (each 0 or more; 0 turns that alert off). */
export async function saveOwnedAlertDefaults(db: DB, d: Partial<OwnedAlertDefaults>): Promise<void> {
  for (const [k, v] of Object.entries(d) as [keyof OwnedAlertDefaults, number | undefined][]) {
    if (v === undefined || !Number.isFinite(v) || v < 0 || v > 1000) continue;
    await db.insert(settings).values({ key: KEYS[k], value: String(v) }).onConflictDoUpdate({ target: settings.key, set: { value: String(v) } });
  }
}

/** One set's alert rules from the set page or MCP: blank leaves the default. */
export type SetAlertInput = { sellTarget?: number | null; valueAlertPct?: number | null; alertsMuted?: boolean };
export function parseSetAlerts(form: Record<string, unknown>): { ok: true; value: SetAlertInput } | { ok: false; error: string } {
  const value: SetAlertInput = {};
  for (const [k, label, max] of [['sellTarget', 'Sell target', 1_000_000], ['valueAlertPct', 'Swing %', 1000]] as const) {
    if (!(k in form)) continue;
    const raw = form[k];
    if (raw === null || raw === '' || raw === undefined) { value[k] = null; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > max) return { ok: false, error: `${label} must be 0–${max.toLocaleString('en')}` };
    value[k] = Math.round(n * 100) / 100;
  }
  if ('alertsMuted' in form) value.alertsMuted = form.alertsMuted === true || ['on', 'true', '1', 'yes'].includes(String(form.alertsMuted).toLowerCase());
  return { ok: true, value };
}

/** Saves a set's alert rules. A new sell target or swing % starts over (the next sync measures from now). */
export async function saveSetAlerts(db: DB, setNo: string, input: SetAlertInput): Promise<boolean> {
  const fields: Partial<typeof sets.$inferInsert> = { ...input };
  if (input.sellTarget !== undefined) fields.sellAlertedAt = null;
  if (input.valueAlertPct !== undefined) { fields.valueAlertBase = null; fields.valueAlertAt = null; }
  const r = await db.update(sets).set(fields).where(eq(sets.setNo, setNo)).returning({ id: sets.id }).all();
  return r.length > 0;
}

const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;
const appUrl = (path: string) => { const b = appEnv().APP_URL?.replace(/\/$/, ''); return b ? `${b}${path}` : null; };
const name = (s: Pick<SetRow, 'name' | 'setNo'>) => s.name || displayNo(s.setNo);
const daysUntil = (date: string, today: string) => Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);

type Raw = typeof sets.$inferSelect;

/**
 * Runs the four alerts for owned sets. Returns error messages (one per alert kind that couldn't be sent) instead of
 * throwing; a kind that fails keeps its state, so the next sync tries again.
 */
export async function notifyOwnedAlerts(db: DB, send: Send, now = new Date(), env: Record<string, string | undefined> = process.env): Promise<string[]> {
  const d = await ownedAlertDefaults(db, env);
  const currency = await getCurrency(db);
  const at = now.toISOString();
  const today = at.slice(0, 10);
  const owned = (await listSets(db, { collectionId: 'all' })).filter((s) => s.qty > 0);
  const raw = new Map((await db.select().from(sets).all()).map((r) => [r.setNo, r]));
  const errors: string[] = [];
  const trySend = async (kind: string, alert: Alert) => {
    try { await send(alert); return true; } catch (e) { errors.push(`${kind} alert not sent: ${e instanceof Error ? e.message : String(e)}`); return false; }
  };
  const update = (id: number, f: Partial<typeof sets.$inferInsert>) => db.update(sets).set(f).where(eq(sets.id, id));

  // 1. A set's value per copy moved by its swing %.
  const swung: { s: SetRow; r: Raw; changePct: number }[] = [];
  for (const s of owned) {
    const r = raw.get(s.setNo)!;
    const pct = r.valueAlertPct ?? d.setPct;
    if (r.alertsMuted || !pct || !(s.estValue! > 0)) continue;
    if (!(r.valueAlertBase! > 0) || r.valueAlertCurrency !== currency) { await update(r.id, { valueAlertBase: s.estValue, valueAlertCurrency: currency, valueAlertAt: at }); continue; }
    const changePct = ((s.estValue! - r.valueAlertBase!) / r.valueAlertBase!) * 100;
    if (Math.abs(changePct) >= pct - 1e-9) swung.push({ s, r, changePct });
  }
  if (swung.length) {
    swung.sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct));
    const one = swung.length === 1 ? swung[0] : null;
    const ok = await trySend('Set value', {
      title: one ? `${name(one.s)} is ${one.changePct < 0 ? 'down' : 'up'} ${signed(one.changePct)}` : `${swung.length} of your sets moved in value`,
      message: swung.map(({ s, r, changePct }) => `${displayNo(s.setNo)} ${name(s)}: ${changePct < 0 ? 'down' : 'up'} ${signed(changePct)} since ${r.valueAlertAt?.slice(0, 10) ?? 'last alert'}, ${money(r.valueAlertBase!, currency)} → ${money(s.estValue!, currency)} a copy (${s.qty} owned)`).join('\n'),
      url: one ? appUrl(`/sets/${displayNo(one.s.setNo)}`) : appUrl('/insights'),
      items: swung.map(({ s, r, changePct }) => ({ setNo: displayNo(s.setNo), name: name(s), target: r.sellTarget ?? 0, avgSold: s.estValue!, from: r.valueAlertBase!, changePct: Math.round(changePct * 10) / 10 })),
    });
    if (ok) for (const { s, r } of swung) await update(r.id, { valueAlertBase: s.estValue, valueAlertCurrency: currency, valueAlertAt: at });
  }

  // 2. The sell target is reached (re-armed once the value drops under it again, or the target changes).
  const reached: { s: SetRow; r: Raw }[] = [];
  for (const s of owned) {
    const r = raw.get(s.setNo)!;
    if (!(r.sellTarget! > 0)) continue;
    const hit = s.estValue != null && s.estValue >= r.sellTarget!;
    if (!hit && r.sellAlertedAt) await update(r.id, { sellAlertedAt: null });
    else if (hit && !r.sellAlertedAt && !r.alertsMuted) reached.push({ s, r });
  }
  if (reached.length) {
    const one = reached.length === 1 ? reached[0] : null;
    const ok = await trySend('Sell target', {
      title: one ? `${name(one.s)} reached your sell target` : `${reached.length} sets reached your sell target`,
      message: reached.map(({ s, r }) => `${displayNo(s.setNo)} ${name(s)}: worth ${money(s.estValue!, currency)} a copy, your target ${money(r.sellTarget!, currency)} (${s.qty} owned)`).join('\n'),
      url: one ? appUrl(`/sets/${displayNo(one.s.setNo)}`) : appUrl('/'),
      items: reached.map(({ s, r }) => ({ setNo: displayNo(s.setNo), name: name(s), target: r.sellTarget!, avgSold: s.estValue! })),
    });
    if (ok) for (const { r } of reached) await update(r.id, { sellAlertedAt: at });
  }

  // 3. A set you own retires within the window (Brickset's exit date).
  if (d.retireDays) {
    const until = new Date(Date.parse(today) + d.retireDays * 86_400_000).toISOString().slice(0, 10);
    const retiring: { s: SetRow; r: Raw }[] = [];
    for (const s of owned) {
      const r = raw.get(s.setNo)!;
      const inWindow = !!s.exitDate && s.exitDate >= today && s.exitDate <= until && !s.retired;
      if (!inWindow && r.retireAlertedAt) await update(r.id, { retireAlertedAt: null });
      else if (inWindow && !r.retireAlertedAt && !r.alertsMuted) retiring.push({ s, r });
    }
    if (retiring.length) {
      const one = retiring.length === 1 ? retiring[0] : null;
      const ok = await trySend('Retirement', {
        title: one ? `${name(one.s)}, which you own, retires soon` : `${retiring.length} sets you own retire soon`,
        message: retiring.map(({ s }) => { const n = daysUntil(s.exitDate!, today); return `${displayNo(s.setNo)} ${name(s)}: retires ${s.exitDate} (in ${n} day${n === 1 ? '' : 's'}), worth ${money(s.estValue, currency)} a copy (${s.qty} owned)`; }).join('\n'),
        url: appUrl('/radar'),
        items: retiring.map(({ s, r }) => ({ setNo: displayNo(s.setNo), name: name(s), target: r.sellTarget ?? 0, avgSold: s.estValue ?? 0 })),
      });
      if (ok) for (const { r } of retiring) await update(r.id, { retireAlertedAt: at });
    }
  }

  // 4. The whole collection's Est. Value moved by the collection swing %.
  if (d.collectionPct) {
    const value = totals(owned).estValue;
    const get = async (k: string) => (await db.select().from(settings).where(eq(settings.key, k)).get())?.value;
    const put = async (k: string, v: string) => db.insert(settings).values({ key: k, value: v }).onConflictDoUpdate({ target: settings.key, set: { value: v } });
    const base = Number(await get('collectionAlertBase'));
    const baseCurrency = await get('collectionAlertCurrency');
    const reset = async () => { await put('collectionAlertBase', String(value)); await put('collectionAlertCurrency', currency); await put('collectionAlertAt', at); };
    if (value > 0) {
      if (!(base > 0) || baseCurrency !== currency) await reset();
      else {
        const changePct = ((value - base) / base) * 100;
        if (Math.abs(changePct) >= d.collectionPct - 1e-9) {
          const since = (await get('collectionAlertAt'))?.slice(0, 10);
          const ok = await trySend('Collection value', {
            title: `Your collection is ${changePct < 0 ? 'down' : 'up'} ${signed(changePct)}`,
            message: `Est. Value ${money(base, currency)} → ${money(value, currency)}${since ? ` since ${since}` : ''}, across ${totals(owned).count} sets.`,
            url: appUrl('/insights'),
            items: [],
          });
          if (ok) await reset();
        }
      }
    }
  }
  return errors;
}
