// Two-way sync of the sets you own and your wishlist with Rebrickable and Brickset (Settings → Sync).
//
// An admin signs in to each site once; only the site's user token (Rebrickable) or user hash (Brickset) is saved, in
// settings, never the password. Each sync reads both lists there, compares them with Brickfolio and with what both held
// after the last sync (sync_links), and changes each side (reconcile.ts): additions flow both ways, Brickfolio wins on
// removals. The first sync is run by hand from Settings after a preview; after that the nightly sync runs it too.
//
// Sets you own are counted across every collection (copies sold or parted out don't count); sets added from the other
// site go to the default collection with a placeholder name and are looked up like any new set.

import { and, eq, inArray } from 'drizzle-orm';
import { identifiers, settings, sets, syncLinks, wishlist } from '../db/schema';
import type { DB } from '../db/types';
import { isActive, placeholderName } from '../sets';
import { defaultCollectionId } from '../service/collections';
import { addSet, copiesBySet } from '../service/sets';
import { reconcile, type Plan, type Qty } from './reconcile';
import {
  LISTS, SERVICES, SERVICE_NAMES, SignedOut, UnknownSet, bricksetHash, bricksetRemote, rebrickableRemote, rebrickableToken,
  type List, type ListRemote, type Service,
} from './remotes';
import { appEnv } from '../config';

/** Sets changed on either side in one run, at most; the rest wait for the next sync. About 2 minutes on Rebrickable. */
export const MAX_CHANGES = 100;

const key = (svc: Service, k: 'token' | 'user' | 'auto' | 'at' | 'result') => `sync.${svc}.${k}`;
const apiKey = (svc: Service, env: Record<string, string | undefined>) => (svc === 'rebrickable' ? env.REBRICKABLE_API_KEY : env.BRICKSET_API_KEY) || null;

async function getAll(db: DB, svc: Service): Promise<Map<string, string>> {
  const rows = await db.select().from(settings).where(inArray(settings.key, (['token', 'user', 'auto', 'at', 'result'] as const).map((k) => key(svc, k)))).all();
  return new Map(rows.map((r) => [r.key, r.value]));
}
const put = (db: DB, k: string, value: string) => db.insert(settings).values({ key: k, value }).onConflictDoUpdate({ target: settings.key, set: { value } });

export type ServiceStatus = {
  service: Service; name: string;
  /** The site's API key is set (REBRICKABLE_API_KEY / BRICKSET_API_KEY). */
  available: boolean;
  connected: boolean; user: string | null;
  /** The first sync has run, so the nightly sync includes this site. */
  auto: boolean;
  at: string | null; result: string | null;
};

export async function syncStatus(db: DB, env: Record<string, string | undefined> = appEnv()): Promise<ServiceStatus[]> {
  return Promise.all(SERVICES.map(async (svc) => {
    const s = await getAll(db, svc);
    return {
      service: svc, name: SERVICE_NAMES[svc], available: !!apiKey(svc, env), connected: !!s.get(key(svc, 'token')),
      user: s.get(key(svc, 'user')) ?? null, auto: s.get(key(svc, 'auto')) === 'on', at: s.get(key(svc, 'at')) ?? null, result: s.get(key(svc, 'result')) ?? null,
    };
  }));
}

type Res<T = object> = ({ ok: true } & T) | { ok: false; error: string };

/** Signs in to the site and saves only its token. */
export async function connectService(db: DB, svc: Service, username: string, password: string, env: Record<string, string | undefined> = appEnv(), fetchImpl: typeof fetch = fetch): Promise<Res> {
  const k = apiKey(svc, env);
  if (!k) return { ok: false, error: `Set ${svc === 'rebrickable' ? 'REBRICKABLE_API_KEY' : 'BRICKSET_API_KEY'} first.` };
  const user = username.trim().slice(0, 200);
  if (!user || !password) return { ok: false, error: 'Enter your username and password.' };
  try {
    const token = svc === 'rebrickable' ? await rebrickableToken(k, user, password, fetchImpl) : await bricksetHash(k, user, password, fetchImpl);
    await put(db, key(svc, 'token'), token);
    await put(db, key(svc, 'user'), user);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Forgets the token and the snapshot. Nothing is changed on either side. */
export async function disconnectService(db: DB, svc: Service): Promise<void> {
  await db.delete(settings).where(inArray(settings.key, (['token', 'user', 'auto', 'at', 'result'] as const).map((k) => key(svc, k))));
  await db.delete(syncLinks).where(eq(syncLinks.service, svc));
}

/** The site's lists, for a saved sign-in, or null when it isn't connected or has no API key. */
export async function remoteFor(db: DB, svc: Service, env: Record<string, string | undefined> = appEnv(), fetchImpl: typeof fetch = fetch): Promise<ListRemote | null> {
  const k = apiKey(svc, env), token = (await getAll(db, svc)).get(key(svc, 'token'));
  if (!k || !token) return null;
  if (svc === 'rebrickable') return rebrickableRemote(k, token, fetchImpl);
  const knownId = async (setNo: string) => {
    const r = await db.select({ value: identifiers.value }).from(identifiers)
      .where(and(eq(identifiers.kind, 'set'), eq(identifiers.scheme, 'brickset'), eq(identifiers.canonical, setNo))).get();
    const n = Number(r?.value);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  return bricksetRemote(k, token, knownId, fetchImpl);
}

/** What Brickfolio holds: copies you own per set, or 1 per wish. */
async function local(db: DB, list: List): Promise<Qty> {
  const out: Qty = new Map();
  if (list === 'wish') {
    for (const w of await db.select({ setNo: wishlist.setNo }).from(wishlist).all()) out.set(w.setNo, 1);
    return out;
  }
  const rows = await db.select({ id: sets.id, setNo: sets.setNo }).from(sets).all();
  const copies = await copiesBySet(db);
  for (const r of rows) {
    const n = (copies.get(r.id) ?? []).filter(isActive).length;
    if (n) out.set(r.setNo, n);
  }
  return out;
}

async function snapshot(db: DB, svc: Service, list: List) {
  const rows = await db.select().from(syncLinks).where(and(eq(syncLinks.service, svc), eq(syncLinks.list, list))).all();
  return { before: new Map(rows.map((r) => [r.setNo, r.qty])) as Qty, unknown: new Set(rows.filter((r) => r.unknown).map((r) => r.setNo)) };
}

export type ListPlan = Plan & { list: List; condition?: Map<string, 'New' | 'Used'>; there: Qty; unknown: Set<string> };

/** Reads both sides and works out the changes, without making any. */
export async function planService(db: DB, svc: Service, remote: ListRemote): Promise<ListPlan[]> {
  const out: ListPlan[] = [];
  for (const list of LISTS) {
    const read = await remote.read(list);
    const { before, unknown } = await snapshot(db, svc, list);
    // A set the other site doesn't know stays as it was there, so it isn't written again every night.
    const there = new Map(read.qty);
    for (const no of unknown) if (!there.has(no) && before.has(no)) there.set(no, before.get(no)!);
    const plan = reconcile(await local(db, list), there, before, list === 'wish' ? 1 : 999);
    out.push({ ...plan, list, condition: read.condition, there: read.qty, unknown });
  }
  return out;
}

export type Summary = { addedHere: number; wishesHere: number; writtenThere: number; restored: number; removedThere: number; unknown: string[]; failed: string[]; later: number };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A one-line account of a run or a preview, for Settings and the sync log. */
export function describe(s: Summary, preview = false): string {
  const parts = [
    (s.addedHere || s.wishesHere) && `${[s.addedHere && plural(s.addedHere, 'copy', 'copies'), s.wishesHere && plural(s.wishesHere, 'wish', 'wishes')].filter(Boolean).join(' and ')} ${preview ? 'to add' : 'added'} here`,
    s.writtenThere && `${plural(s.writtenThere, 'set')} ${preview ? 'to add or change' : 'added or changed'} there`,
    s.removedThere && `${plural(s.removedThere, 'set')} ${preview ? 'to remove' : 'removed'} there`,
    s.restored && `${plural(s.restored, 'set')} ${preview ? 'to put back' : 'put back'} there (removed only there)`,
    s.unknown.length && `${plural(s.unknown.length, 'set')} the site doesn't know (${s.unknown.slice(0, 3).join(', ')}${s.unknown.length > 3 ? ', …' : ''})`,
    s.failed.length && `${plural(s.failed.length, 'change')} failed (${s.failed[0]})`,
    s.later && `${s.later} more next time`,
  ].filter(Boolean);
  return parts.length ? parts.join('; ') : 'Already in step';
}

export function summarise(plans: ListPlan[]): Summary {
  const s: Summary = { addedHere: 0, wishesHere: 0, writtenThere: 0, restored: 0, removedThere: 0, unknown: [], failed: [], later: 0 };
  for (const p of plans) {
    const n = p.addHere.reduce((t, a) => t + a.qty, 0);
    if (p.list === 'wish') s.wishesHere += n; else s.addedHere += n;
    for (const w of p.writeThere) {
      if (w.reason === 'restored') s.restored++;
      else if (w.qty === 0) s.removedThere++;
      else s.writtenThere++;
    }
  }
  return s;
}

/** Saves one set's snapshot row (qty 0 removes it). */
async function remember(db: DB, svc: Service, list: List, setNo: string, qty: number, unknown = false) {
  const where = and(eq(syncLinks.service, svc), eq(syncLinks.list, list), eq(syncLinks.setNo, setNo));
  if (qty <= 0) { await db.delete(syncLinks).where(where); return; }
  const syncedAt = new Date().toISOString();
  await db.insert(syncLinks).values({ service: svc, list, setNo, qty, unknown, syncedAt })
    .onConflictDoUpdate({ target: [syncLinks.service, syncLinks.list, syncLinks.setNo], set: { qty, unknown, syncedAt } });
}

/**
 * Applies a plan: adds here first, then writes there, then records each set. A set whose change failed keeps its old
 * snapshot row, so the next sync works it out again; nothing is ever removed here.
 */
async function apply(db: DB, svc: Service, remote: ListRemote, plans: ListPlan[], maxChanges: number): Promise<Summary> {
  const s: Summary = { addedHere: 0, wishesHere: 0, writtenThere: 0, restored: 0, removedThere: 0, unknown: [], failed: [], later: 0 };
  let budget = maxChanges;
  const collectionId = await defaultCollectionId(db);
  for (const p of plans) {
    const adds = new Map(p.addHere.map((a) => [a.setNo, a.qty]));
    const writes = new Map(p.writeThere.map((w) => [w.setNo, w]));
    const { before } = await snapshot(db, svc, p.list);
    const touched = new Set([...adds.keys(), ...writes.keys()]);
    for (const setNo of [...touched].sort()) {
      if (budget <= 0) { s.later++; continue; }
      budget--;
      try {
        const n = adds.get(setNo) ?? 0;
        if (n) {
          if (p.list === 'wish') {
            await db.insert(wishlist).values({ setNo, name: placeholderName(setNo), condition: 'New' }).onConflictDoNothing();
          } else {
            const condition = p.condition?.get(setNo) ?? 'Used';
            for (let i = 0; i < n; i++) {
              const r = await addSet(db, { setNo, name: placeholderName(setNo), condition, copy: { collectionId } }, { another: true, lookup: null, collectionId });
              if (!r.ok) throw new Error(r.error);
            }
          }
          if (p.list === 'wish') s.wishesHere += n; else s.addedHere += n;
        }
        const w = writes.get(setNo);
        if (w) {
          try {
            await remote.write(p.list, setNo, w.qty, p.there.get(setNo) ?? 0);
            if (w.reason === 'restored') s.restored++;
            else if (w.qty === 0) s.removedThere++;
            else s.writtenThere++;
          } catch (e) {
            if (!(e instanceof UnknownSet)) throw e;
            s.unknown.push(setNo);
            await remember(db, svc, p.list, setNo, w.qty, true);
            continue;
          }
        }
        await remember(db, svc, p.list, setNo, p.snapshot.get(setNo) ?? 0);
      } catch (e) {
        if (e instanceof SignedOut) throw e;
        s.failed.push(`#${setNo}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
      }
    }
    // Sets that needed no change: record them where the snapshot doesn't have them yet (the first sync).
    for (const [setNo, qty] of p.snapshot) if (!touched.has(setNo) && before.get(setNo) !== qty) await remember(db, svc, p.list, setNo, qty, p.unknown.has(setNo));
    for (const setNo of before.keys()) if (!touched.has(setNo) && !p.snapshot.has(setNo)) await remember(db, svc, p.list, setNo, 0);
  }
  return s;
}

/** Runs one site's sync now. Returns its summary line, also saved for Settings. */
export async function runService(db: DB, svc: Service, opts: { remote?: ListRemote | null; env?: Record<string, string | undefined>; maxChanges?: number } = {}): Promise<Res<{ message: string }>> {
  const remote = opts.remote !== undefined ? opts.remote : await remoteFor(db, svc, opts.env);
  if (!remote) return { ok: false, error: `${SERVICE_NAMES[svc]} isn't connected.` };
  let message: string, ok = true;
  try {
    const s = await apply(db, svc, remote, await planService(db, svc, remote), opts.maxChanges ?? MAX_CHANGES);
    message = describe(s);
    ok = !s.failed.length;
    await put(db, key(svc, 'auto'), 'on');
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
    ok = false;
  }
  await put(db, key(svc, 'at'), new Date().toISOString());
  await put(db, key(svc, 'result'), message);
  return ok ? { ok: true, message } : { ok: false, error: message };
}

/** What a sync would change now, without changing anything. */
export async function previewService(db: DB, svc: Service, opts: { remote?: ListRemote | null; env?: Record<string, string | undefined> } = {}): Promise<Res<{ message: string; summary: Summary }>> {
  const remote = opts.remote !== undefined ? opts.remote : await remoteFor(db, svc, opts.env);
  if (!remote) return { ok: false, error: `${SERVICE_NAMES[svc]} isn't connected.` };
  try {
    const summary = summarise(await planService(db, svc, remote));
    return { ok: true, summary, message: describe(summary, true) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** For the nightly sync: every connected site whose first sync has run. Returns problems for the sync log. */
export async function syncLists(db: DB, env: Record<string, string | undefined> = appEnv()): Promise<string[]> {
  const errors: string[] = [];
  for (const st of await syncStatus(db, env)) {
    if (!st.connected || !st.auto || !st.available) continue;
    const r = await runService(db, st.service, { env });
    if (!r.ok) errors.push(`${st.name} sync: ${r.error}`);
  }
  return errors;
}
