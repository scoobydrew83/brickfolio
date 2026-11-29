// Collection logic shared by server actions, the REST API and the scheduler.
// Every function takes the database (and BrickLink lookup) as arguments, so tests can pass an in-memory one.
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { QUOTA_MESSAGE, isMaintenance, type Lookup, type MinifigLookup, type PartPriceLookup, type PriceLookup, type Store } from '../bricklink/client';
import type { BuildSource, Catalog, IdCatalog, SetPartsSource } from '../rebrickable/client';
import type { DB } from '../db/types';
import { collectionHistory, history, locations, minifigs, setCopies, sets, settings, syncRuns, wishlist } from '../db/schema';
import { inScope, scopeIds, targetCollection, type ReadScope, type Scope } from './collections';
import { hasParts, needsBrickLinkFigs, partsFromRebrickable, rebrickableParts, replaceParts, withBrickLinkFigs, type PartsSource, type RebrickableParts, type SetPart } from './parts';
import { orphanedMarks } from './missing';
import { syncStore } from './store';
import { syncCatalog, themeMap, themeNames } from './catalog';
import { syncWishlist } from './wishlist';
import { syncBuilds } from './builds';
import { syncIdentifiers } from './identifiers';
import { syncRetail } from './retail';
import { reapplyMissing } from './missing';
import { partoutBudget, refreshPartPrices } from './partout';
import { Budget, otherGuideDailyCalls } from './budget';
import { refreshOtherGuide } from './other-guide';
import type { RetailSource } from '../brickset/client';
import { syncOmrModels } from './models';
import { alertsFromEnv, notifyPriceSwings, notifySyncHealth, notifyUnderTarget } from './alerts';
import { notifyRetiring } from './radar';
import { catalogMode, syncRbCatalog } from './rbcatalog';
import { notifyDesigner } from './designer';
import { addMinifig, syncMinifigs } from './minifigs';
import { syncCommunity } from '../barcode/community';
import { checkForUpdate } from './updates';
import type { ImageStore } from '../images/cache';
import { warmImages } from './images';
import { estValue, isActive, parseLocation, placeholderName, setGuide, totals, withCopies, type Condition, type CopyInput, type CopyRow, type HistoryRow, type QuickList, type SetInput, type SetRow } from '../sets';
import { editCopy, insertCopies, repriceCopies } from './copies';
import { priceSeries, recordPrice } from './prices';
import { appEnv } from '../config';

/** `status` lets the REST API pick an HTTP code. `existing` = already in stock, so the UI asks before adding. */
export type Result<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string; status?: 400 | 403 | 404 | 409 | 413; existing?: { name: string; qty: number } };

export type SyncStatus = { running: boolean; startedAt: string; finishedAt: string | null; total: number; processed: number; errors: number; message: string | null } | null;

/** A sync still "running" after this long is assumed dead (server restarted mid-sync). */
const STALE_MS = 30 * 60_000;
const nowIso = () => new Date().toISOString();
/** Local calendar date, YYYY-MM-DD, in the server's TZ. */
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || undefined });

const columns = {
  id: sets.id, setNo: sets.setNo, name: sets.name, blName: sets.blName, year: sets.year, categoryId: sets.categoryId,
  imageUrl: sets.imageUrl, pieces: sets.pieces, partLots: sets.partLots,
  registered: sets.registered, avgSold: sets.avgSold, minSold: sets.minSold,
  maxSold: sets.maxSold, qtySold: sets.qtySold, blError: sets.blError, lastUpdated: sets.lastUpdated, notes: sets.notes,
  themeId: sets.themeId, minifigs: sets.minifigs, partsSource: sets.partsSource,
  retailPrice: sets.retailPrice, retailCurrency: sets.retailCurrency, launchDate: sets.launchDate, exitDate: sets.exitDate, retired: sets.retired,
  sellTarget: sets.sellTarget, valueAlertPct: sets.valueAlertPct, alertsMuted: sets.alertsMuted,
  // Table-qualified on purpose: inside a subquery an unqualified "id" would mean the subquery table's own id.
  hasModel: sql<number>`exists (select 1 from "set_models" m where m."set_id" = "sets"."id")`,
  missingMarked: sql<number>`(select coalesce(sum(mp."qty"), 0) from "set_missing_parts" mp where mp."set_id" = "sets"."id")`,
};

type BaseRow = { [K in keyof typeof columns]: K extends 'hasModel' | 'missingMarked' ? number : unknown } & { id: number; themeId: number | null };

const copyColumns = {
  id: setCopies.id, setId: setCopies.setId, collectionId: setCopies.collectionId, status: setCopies.status, condition: setCopies.condition,
  missingPct: setCopies.missingPct, location: setCopies.location, acquiredDate: setCopies.acquiredDate, buildDate: setCopies.buildDate,
  pricePaid: setCopies.pricePaid, paidAmount: setCopies.paidAmount, paidCurrency: setCopies.paidCurrency, tax: setCopies.tax, shipping: setCopies.shipping, gwp: setCopies.gwp, estValue: setCopies.estValue,
  estGuide: setCopies.estGuide, notes: setCopies.notes,
  soldDate: setCopies.soldDate, salePrice: setCopies.salePrice, saleFees: setCopies.saleFees, soldVia: setCopies.soldVia,
  hasBox: setCopies.hasBox, hasInstructions: setCopies.hasInstructions, stickers: setCopies.stickers, boughtFrom: setCopies.boughtFrom,
  missingMarked: sql<number>`(select coalesce(sum(mp."qty"), 0) from "set_missing_parts" mp where mp."copy_id" = "set_copies"."id")`,
};

/** Copies per set id, oldest first. Without `setIds`, every copy (one query either way, no N+1). */
export async function copiesBySet(db: DB, setIds?: number[]): Promise<Map<number, CopyRow[]>> {
  if (setIds && !setIds.length) return new Map();
  const q = db.select(copyColumns).from(setCopies);
  const rows = await (setIds ? q.where(inArray(setCopies.setId, setIds)) : q).orderBy(asc(setCopies.setId), asc(setCopies.id)).all();
  const map = new Map<number, CopyRow[]>();
  for (const r of rows) {
    const c: CopyRow = { ...r, gwp: Boolean(r.gwp), missingMarked: Number(r.missingMarked ?? 0) };
    map.set(r.setId, [...(map.get(r.setId) ?? []), c]);
  }
  return map;
}

/**
 * Swaps the Rebrickable theme id for readable theme and subtheme names, and attaches each set's copies. With a
 * collection, only that collection's copies are attached and sets with none there are left out, so totals are per
 * collection (#49).
 */
async function withThemes(db: DB, rows: BaseRow[], all = false, scope: ReadScope = 'all'): Promise<SetRow[]> {
  const map = rows.some((r) => r.themeId !== null) ? await themeMap(db) : new Map();
  const copies = await copiesBySet(db, all ? undefined : rows.map((r) => r.id));
  const mine = (id: number) => (copies.get(id) ?? []).filter((c) => inScope(scope, c.collectionId));
  return rows.filter((r) => scope === 'all' || mine(r.id).length).map(({ themeId, hasModel, missingMarked, ...r }) =>
    withCopies({ ...(r as unknown as Omit<SetRow, 'theme' | 'subtheme'>), hasModel: Boolean(hasModel), missingMarked: Number(missingMarked ?? 0), ...themeNames(map, themeId) }, mine(r.id)));
}

// ---- reads ----

export async function getCurrency(db: DB): Promise<string> {
  const row = await db.select().from(settings).where(eq(settings.key, 'currency')).get();
  return row?.value || 'USD';
}

export async function listLocations(db: DB): Promise<string[]> {
  return (await db.select().from(locations).orderBy(asc(locations.sort), asc(locations.name)).all()).map((l) => l.name);
}

/** Every set, or (with `collectionId`) the sets with copies in that collection, each with only those copies. */
export async function listSets(db: DB, opts: { collectionId?: ReadScope } = {}): Promise<SetRow[]> {
  return withThemes(db, (await db.select(columns).from(sets).orderBy(asc(sets.setNo)).all()) as BaseRow[], true, opts.collectionId ?? 'all');
}

/** One set, with every copy, or (with `collectionId`) only the copies in that scope: undefined when it has none there. */
export async function getSet(db: DB, no: string, opts: { collectionId?: ReadScope } = {}): Promise<SetRow | undefined> {
  const row = await db.select(columns).from(sets).where(eq(sets.setNo, no)).get();
  return row && (await withThemes(db, [row as BaseRow], false, opts.collectionId ?? 'all'))[0];
}

/** Daily totals: every collection's (the `history` table), or one collection's (`collection_history`). */
export async function listHistory(db: DB, opts: { collectionId?: ReadScope } = {}): Promise<HistoryRow[]> {
  const ids = scopeIds(opts.collectionId ?? 'all');
  if (!ids) return db.select().from(history).orderBy(asc(history.date)).all();
  if (!ids.length) return [];
  // Several collections: their days added up (sets can be counted once per collection they're in).
  const h = collectionHistory;
  const rows = await db.select({ date: h.date, sets: sql<number>`sum(${h.sets})`, copies: sql<number>`sum(${h.copies})`, estValue: sql<number>`sum(${h.estValue})`, avgSold: sql<number>`sum(${h.avgSold})`, pieces: sql<number>`sum(${h.pieces})` })
    .from(h).where(inArray(h.collectionId, ids)).groupBy(h.date).orderBy(asc(h.date)).all();
  return rows.map((r) => ({ date: r.date, sets: Number(r.sets), copies: Number(r.copies), estValue: Number(r.estValue), avgSold: Number(r.avgSold), pieces: Number(r.pieces) }));
}

export type PricePointRow = { date: string; guide: 'N' | 'U'; avgSold: number | null; minSold: number | null; maxSold: number | null; qtySold: number | null };

/**
 * A set's BrickLink sold prices per day in today's currency, oldest first, in whichever guide each lookup used (the
 * last row is the latest lookup's guide). Kept by set number, so it survives removing and re-adding the set.
 */
export async function priceHistory(db: DB, setNo: string): Promise<PricePointRow[]> {
  return (await priceSeries(db, 'set', setNo, { source: 'bricklink', type: 'sold_avg', currency: await getCurrency(db) }))
    .map((p) => ({ date: p.observedOn, guide: p.condition, avgSold: p.amount, minSold: p.low, maxSold: p.high, qtySold: p.sampleSize }));
}

export async function syncStatus(db: DB): Promise<SyncStatus> {
  const r = await db.select().from(syncRuns).orderBy(desc(syncRuns.id)).limit(1).get();
  if (!r) return null;
  return { running: r.status === 'running', startedAt: r.startedAt, finishedAt: r.finishedAt, total: r.total, processed: r.processed, errors: r.errors, message: r.message };
}

export type SyncRunRow = { id: number; status: 'running' | 'done' | 'failed'; startedAt: string; finishedAt: string | null; total: number; processed: number; errors: number; message: string | null };
/** The last `n` syncs, newest first (Settings → Alerts and sync). */
export async function recentSyncs(db: DB, n = 10): Promise<SyncRunRow[]> {
  return db.select().from(syncRuns).orderBy(desc(syncRuns.id)).limit(n).all();
}

/** Everything the dashboard page needs, in one call, for every collection or one (#49). */
export async function getCollection(db: DB, opts: { collectionId?: ReadScope } = {}) {
  const [rows, hist, sync, locs, currency] = await Promise.all([listSets(db, opts), listHistory(db, opts), syncStatus(db), listLocations(db), getCurrency(db)]);
  return { sets: rows, history: hist, sync, locations: locs, currency, readAt: nowIso() };
}

// ---- writes ----

/** How one sync got its parts lists, so BrickLink's budget counts only the calls it made. */
export type PartsCounts = { bricklink: number; rebrickable: number; rebrickableCalls: number; figsLearned: number };

type LookupOpts = {
  /** Rebrickable, for parts lists. Without it (or with REBRICKABLE_PARTS=off) lists come from BrickLink, as before. */
  rb?: SetPartsSource | null;
  counts?: PartsCounts;
};

/**
 * A set's parts list from Rebrickable when it maps to BrickLink numbers, or null to use BrickLink's. Rebrickable
 * errors (network, rate limit) also give null: BrickLink's list is the fallback, never a failed lookup.
 */
async function partsFromRb(db: DB, setNo: string, opts: LookupOpts): Promise<Extract<RebrickableParts, { ok: true }> | null> {
  if (!opts.rb || !partsFromRebrickable()) return null;
  try {
    const r = await rebrickableParts(db, opts.rb, setNo);
    if (opts.counts) opts.counts.rebrickableCalls += r.calls;
    return r.ok ? r : null;
  } catch (e) {
    console.warn(`Rebrickable parts list for #${setNo} failed, using BrickLink's: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Runs the BrickLink lookup for one set and stores the result (or the error) on it, then re-prices its copies.
 * One guide per set: the one most of its copies need (setGuide).
 * The parts list is only fetched while the set has none, since it rarely changes: from Rebrickable when `rb` is
 * given and the list maps to BrickLink numbers (no BrickLink call for it), else from BrickLink with the price lookup.
 * A Rebrickable list with minifigures that have no BrickLink number takes BrickLink's minifigure lines (the same one
 * call) and learns the pairs, so the next set with those figures needs none.
 */
export async function lookupInto(db: DB, s: Pick<SetRow, 'id' | 'setNo'> & { copies?: Pick<CopyRow, 'status' | 'condition'>[] }, lookup: Lookup, currency: string, opts: LookupOpts = {}): Promise<string | null> {
  const guide = setGuide(s.copies ?? (await copiesBySet(db, [s.id])).get(s.id) ?? []);
  try {
    const need = !(await hasParts(db, s.id));
    const rb = need ? await partsFromRb(db, s.setNo, opts) : null;
    const { parts, pieces: _p, partLots: _l, ...r } = await lookup(s.setNo, guide, currency, { parts: need && (!rb || needsBrickLinkFigs(rb)) });
    if (parts && opts.counts) opts.counts.bricklink++;
    if (rb) {
      const list = parts ? await withBrickLinkFigs(db, s.setNo, rb, parts) : { parts: rb.parts, learned: 0 };
      await replaceParts(db, s.id, list.parts, 'rebrickable'); // also sets pieces and part lots
      if (opts.counts) { opts.counts.rebrickable++; opts.counts.figsLearned += list.learned; }
    } else if (parts) await replaceParts(db, s.id, parts, 'bricklink');
    await savePrices(db, s, r, guide, currency);
    return null;
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await db.update(sets).set({ blError: error, lastUpdated: nowIso() }).where(eq(sets.id, s.id));
    return error;
  }
}

/** Stores one BrickLink price lookup on a set, records it in the price history, and re-prices its copies. */
async function savePrices(db: DB, s: Pick<SetRow, 'id' | 'setNo'>, r: Omit<Awaited<ReturnType<Lookup>>, 'parts' | 'pieces' | 'partLots'>, guide: 'N' | 'U', currency: string) {
  await db.update(sets)
    .set({
      ...r, estValue: estValue(r.avgSold, null), blError: null, lastUpdated: nowIso(), updatedAt: nowIso(),
      // A pasted set keeps its placeholder name until BrickLink answers.
      name: sql`case when ${sets.name} = ${placeholderName(s.setNo)} then ${r.blName} else ${sets.name} end`,
    })
    .where(eq(sets.id, s.id));
  await recordPrice(db, {
    itemKind: 'set', itemId: s.setNo, source: 'bricklink', type: 'sold_avg', condition: guide, currency,
    amount: r.avgSold, low: r.minSold, high: r.maxSold, sampleSize: r.qtySold, observedOn: today(),
  });
  await repriceCopies(db, s.id, guide);
}

/** The copy fields a set-level input carries (condition, location, Missing %, plus `copy`). */
const copyFields = (input: SetInput): CopyInput => {
  const c: CopyInput = { ...input.copy };
  if (input.condition !== undefined) c.condition ??= input.condition;
  if (input.location !== undefined) c.location ??= input.location;
  if (input.missingPct !== undefined) c.missingPct ??= input.missingPct;
  if (c.condition === 'New' && !c.status) c.status = 'sealed';
  if (c.status === 'sealed') c.condition = 'New';
  return c;
};

/**
 * Adds a set and looks it up on BrickLink. If it's already in stock, returns `existing` unless `another`
 * is set, in which case it adds one copy.
 */
export async function addSet(db: DB, input: SetInput, opts: { another?: boolean; lookup: Lookup | null; rb?: SetPartsSource | null; collectionId?: Scope; seen?: ReadScope }): Promise<Result<{ set: SetRow }>> {
  const col = await targetCollection(db, input.copy?.collectionId ?? opts.collectionId);
  if (!col.ok) return col;
  input = { ...input, copy: { ...input.copy, collectionId: col.id } };
  const have = await getSet(db, input.setNo);
  // "Already have" counts only the copies the caller can see (`seen`, #50). With copies only in collections they
  // can't see, the new one is just added: saying so would tell them what's in those collections.
  const seen = have && opts.seen && opts.seen !== 'all' ? await getSet(db, input.setNo, { collectionId: opts.seen }) : have;
  if (seen && !opts.another) {
    return { ok: false, status: 409, error: `You already have ${seen.qty} of #${seen.setNo} (${seen.name}).`, existing: { name: seen.name, qty: seen.qty } };
  }
  if (have) {
    await insertCopies(db, have.id, copyFields(input), 1);
    await db.update(sets).set({ updatedAt: nowIso() }).where(eq(sets.id, have.id));
    await repriceCopies(db, have.id);
    return { ok: true, set: (await getSet(db, input.setNo))! };
  }
  const inserted = await db.insert(sets)
    .values({ setNo: input.setNo, name: input.name!, registered: input.registered ?? null, notes: input.notes ?? null })
    .onConflictDoNothing()
    .returning({ id: sets.id })
    .all();
  if (!inserted.length) return { ok: false, status: 409, error: `#${input.setNo} was just added by someone else.` };
  await insertCopies(db, inserted[0].id, copyFields(input), input.qty ?? 1);
  const row = (await getSet(db, input.setNo))!;
  if (opts.lookup) await lookupInto(db, row, opts.lookup, await getCurrency(db), { rb: opts.rb });
  return { ok: true, set: (await getSet(db, input.setNo))! };
}

/** Up to this many new items in a pasted list are looked up right away; the rest wait for the next sync. */
export const QUICK_LOOKUPS = 10;

export type QuickAddResult = { added: number; merged: number; waiting: number; figsAdded: number; figsMerged: number; invalid: string[] };

/**
 * Adds a pasted list (see parseQuickList). Sets already in the collection get more copies. New ones are added
 * with a placeholder name; small lists are looked up straight away, bigger ones at the next sync so a long
 * paste can't use up the BrickLink daily limit.
 */
export async function quickAdd(
  db: DB, list: QuickList,
  opts: { location?: string | null; condition?: Condition; lookup: Lookup | null; minifig: MinifigLookup | null; rb?: SetPartsSource | null; collectionId?: Scope },
): Promise<Result<QuickAddResult>> {
  const col = await targetCollection(db, opts.collectionId);
  if (!col.ok) return col;
  if (opts.location && !(await listLocations(db)).includes(opts.location)) return { ok: false, status: 400, error: `Unknown location ${opts.location}.` };
  const out: QuickAddResult = { added: 0, merged: 0, waiting: 0, figsAdded: 0, figsMerged: 0, invalid: list.invalid };
  const now = list.sets.length + list.minifigs.length <= QUICK_LOOKUPS;
  const currency = await getCurrency(db);
  for (const { setNo: no, qty } of list.sets) {
    const have = await getSet(db, no);
    const copy = { ...copyFields({ setNo: no, condition: opts.condition ?? 'Used', location: opts.location ?? null }), collectionId: col.id };
    if (have) {
      await insertCopies(db, have.id, copy, qty);
      await db.update(sets).set({ updatedAt: nowIso() }).where(eq(sets.id, have.id));
      await repriceCopies(db, have.id);
      out.merged++;
      continue;
    }
    const ins = await db.insert(sets).values({ setNo: no, name: placeholderName(no) }).onConflictDoNothing().returning({ id: sets.id }).all();
    if (ins.length) await insertCopies(db, ins[0].id, copy, qty);
    out.added++;
    const row = await getSet(db, no);
    if (row && now && opts.lookup) await lookupInto(db, row, opts.lookup, currency, { rb: opts.rb });
    else out.waiting++;
  }
  for (const f of list.minifigs) {
    const r = await addMinifig(db, { figNo: f.figNo, qty: f.qty, condition: opts.condition === 'New' ? 'New' : 'Used', location: opts.location ?? null, collectionId: col.id }, { lookup: now ? opts.minifig : null, merge: true });
    if (!r.ok) { out.invalid.push(f.figNo); continue; }
    if (r.merged) out.figsMerged++; else { out.figsAdded++; if (!now || !opts.minifig) out.waiting++; }
  }
  return { ok: true, ...out };
}

/**
 * Updates the given fields. Name, notes and registered belong to the set. Condition, location and Missing % belong
 * to copies: they're applied when the set has one copy, and refused (409) with several unless they're unchanged.
 * `qty` adds copies (cloned from the newest, without cost) or removes the newest ones.
 */
export async function editSet(db: DB, input: SetInput, lookup: Lookup | null): Promise<Result<{ set: SetRow }>> {
  const before = await getSet(db, input.setNo);
  if (!before) return { ok: false, status: 404, error: `#${input.setNo} isn't in the collection.` };
  const { setNo: _no, qty, condition, location, missingPct, copy: _c, ...fields } = input;
  const active = before.copies.filter(isActive);
  const changes: CopyInput = {};
  if (condition !== undefined && (before.mixed.condition || condition !== before.condition)) changes.condition = condition;
  if (location !== undefined && (before.mixed.location || location !== before.location)) changes.location = location;
  if (missingPct !== undefined && missingPct !== before.missingPct) changes.missingPct = missingPct;
  if (Object.keys(changes).length && active.length > 1) {
    return { ok: false, status: 409, error: `#${input.setNo} has ${active.length} copies. Edit the copies instead.` };
  }
  if (Object.keys(fields).length) await db.update(sets).set({ ...fields, updatedAt: nowIso() }).where(eq(sets.id, before.id));
  if (Object.keys(changes).length && active.length === 1) {
    const r = await editCopy(db, active[0].id, changes, lookup);
    if (!r.ok) return r;
  }
  if (qty !== undefined && qty !== active.length) {
    if (qty > active.length) {
      const src = active.at(-1) ?? before.copies.at(-1);
      await insertCopies(db, before.id, src ? { status: isActive(src) ? src.status : 'built', condition: src.condition, location: src.location, missingPct: src.missingPct, collectionId: src.collectionId ?? undefined } : copyFields(input), qty - active.length);
      await repriceCopies(db, before.id);
    } else {
      const drop = active.slice(qty).map((c) => c.id);
      await db.delete(setCopies).where(inArray(setCopies.id, drop));
    }
  }
  return { ok: true, set: (await getSet(db, input.setNo))! };
}

/** Removes the newest copy that isn't parted out; deletes the set when its last copy goes. */
export async function removeOne(db: DB, no: string): Promise<Result<{ remaining: number }>> {
  const s = await getSet(db, no);
  if (!s) return { ok: false, status: 404, error: `#${no} isn't in the collection.` };
  const victim = s.copies.filter(isActive).at(-1) ?? s.copies.at(-1);
  if (victim) await db.delete(setCopies).where(eq(setCopies.id, victim.id));
  const [{ left, active }] = await db.select({ left: sql<number>`count(*)`, active: sql<number>`coalesce(sum(case when ${setCopies.status} not in ('parted_out', 'sold') then 1 else 0 end), 0)` })
    .from(setCopies).where(eq(setCopies.setId, s.id)).all();
  if (!Number(left)) {
    await db.delete(sets).where(eq(sets.id, s.id));
    return { ok: true, remaining: 0 };
  }
  await db.update(sets).set({ updatedAt: nowIso() }).where(eq(sets.id, s.id));
  return { ok: true, remaining: Number(active) };
}

/**
 * Fetches a set's parts list again (and its prices). The new list comes from Rebrickable when it maps (see lookupInto),
 * but a set with parts marked missing keeps its list's source, so the marks keep pointing at the same numbers. If the
 * new list would still lose marked parts, nothing is replaced and the answer names them: marks are never dropped silently.
 */
export async function refreshParts(db: DB, no: string, lookup: Lookup | null, rb: SetPartsSource | null = null): Promise<Result<{ set: SetRow; source: PartsSource }>> {
  if (!lookup) return { ok: false, status: 400, error: 'BrickLink API keys are not set.' };
  const s = await getSet(db, no);
  if (!s) return { ok: false, status: 404, error: `#${no} isn't in the collection.` };
  const currency = await getCurrency(db);
  const guide = setGuide(s.copies);
  const keepSource = (s.missingMarked ?? 0) > 0 ? (s.partsSource ?? 'bricklink') : null;
  try {
    const fromRb = keepSource === 'bricklink' ? null : await partsFromRb(db, s.setNo, { rb });
    const { parts, pieces: _p, partLots: _l, ...r } = await lookup(s.setNo, guide, currency, { parts: !fromRb || needsBrickLinkFigs(fromRb) });
    const source: PartsSource = fromRb ? 'rebrickable' : 'bricklink';
    const list: SetPart[] = fromRb ? (parts ? (await withBrickLinkFigs(db, s.setNo, fromRb, parts)).parts : fromRb.parts) : (parts ?? []);
    const lost = await orphanedMarks(db, s.id, list);
    if (lost.length) {
      await savePrices(db, s, r, guide, currency);
      const names = lost.slice(0, 5).map((m) => m.partNo + (m.colorId != null ? ` (colour ${m.colorId})` : '')).join(', ');
      return { ok: false, status: 409, error: `Kept the current parts list: the new one (from ${source === 'rebrickable' ? 'Rebrickable' : 'BrickLink'}) doesn't have ${lost.length} part${lost.length === 1 ? '' : 's'} you marked missing (${names}${lost.length > 5 ? ', …' : ''}). Unmark them, then refresh again.` };
    }
    await replaceParts(db, s.id, list, source);
    await savePrices(db, s, r, guide, currency);
    return { ok: true, set: (await getSet(db, no))!, source };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await db.update(sets).set({ blError: error, lastUpdated: nowIso() }).where(eq(sets.id, s.id));
    return { ok: false, error };
  }
}

/** Re-runs the BrickLink lookup for one set (and fetches its parts list if it has none). */
export async function relookup(db: DB, no: string, lookup: Lookup | null, rb: SetPartsSource | null = null): Promise<Result<{ set: SetRow }>> {
  if (!lookup) return { ok: false, status: 400, error: 'BrickLink API keys are not set.' };
  const s = await getSet(db, no);
  if (!s) return { ok: false, status: 404, error: `#${no} isn't in the collection.` };
  const error = await lookupInto(db, s, lookup, await getCurrency(db), { rb });
  return error ? { ok: false, error: `Still failing: ${error}` } : { ok: true, set: (await getSet(db, no))! };
}

// ---- sync ----

/** Claims the sync lock. Returns the run id, or an error if a sync is already running. */
export async function startSync(db: DB): Promise<Result<{ runId: number }>> {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  await db.update(syncRuns).set({ status: 'failed', finishedAt: nowIso(), message: 'Stopped (server restarted?)' })
    .where(and(eq(syncRuns.status, 'running'), lt(syncRuns.startedAt, cutoff)));
  const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(sets).all();
  const run = await db.insert(syncRuns).values({ total: n }).onConflictDoNothing().returning({ id: syncRuns.id }).all();
  return run.length ? { ok: true, runId: run[0].id } : { ok: false, status: 409, error: 'A sync is already running.' };
}

/**
 * Looks up every set, saves today's collection totals, then refreshes your store inventory and orders
 * (when `store` is given) and Rebrickable themes and minifigs (when `catalog` is given). Updates progress as it goes.
 */
/** Optional BrickLink extras for the sync: minifigure prices and part prices for part-out value. */
export type SyncExtras = {
  minifig?: MinifigLookup; partPrice?: PartPriceLookup; price?: PriceLookup; images?: ImageStore;
  /**
   * Stop starting new work at this time (epoch ms; lib/hosting.ts syncDeadline), for hosts that kill a function after
   * a fixed time (Vercel). Sets are then looked up oldest first, so a sync cut short today starts with the rest tomorrow;
   * once it passes, the remaining BrickLink lookups and the optional catalog steps are skipped and the run ends as done.
   */
  deadline?: number;
};
export const TIME_LIMIT_MESSAGE = 'Time limit reached; the sets not looked up go first at the next sync.';

export async function runSync(db: DB, runId: number, lookup: Lookup, store?: Store, catalog?: Catalog & Partial<BuildSource> & Partial<IdCatalog> & Partial<SetPartsSource>, retail?: RetailSource, extras: SyncExtras = {}): Promise<void> {
  try {
    // Two-way set-list sync with Rebrickable and Brickset first, so sets added there are looked up below.
    const listErrors = await (await import('../collection-sync/sync')).syncLists(db);
    const currency = await getCurrency(db);
    const copies = await copiesBySet(db);
    const late = () => extras.deadline !== undefined && Date.now() >= extras.deadline;
    // With a time limit, the sets looked up longest ago (or never) first; otherwise in the order they were added.
    const rows = await db.select({ id: sets.id, setNo: sets.setNo }).from(sets)
      .orderBy(...(extras.deadline !== undefined ? [sql`${sets.lastUpdated} is not null`, sets.lastUpdated, sets.id] : [sets.id])).all();
    const all = rows.map((r) => ({ ...r, copies: copies.get(r.id) ?? [] }));
    let errors = 0;
    let processed = 0;
    const failures = new Map<string, string[]>(); // error message → set numbers, for the log
    // Once BrickLink's daily limit is used up, or it's down for maintenance, every later call fails the same way:
    // skip the remaining BrickLink steps (they keep their last prices) and still do the rest.
    let stopAt: number | null = null;
    let stopReason = '';
    const rb = catalog?.setParts && catalog.setMinifigs ? (catalog as SetPartsSource) : null;
    const counts: PartsCounts = { bricklink: 0, rebrickable: 0, rebrickableCalls: 0, figsLearned: 0 };
    for (const [i, s] of all.entries()) {
      if (late()) { stopAt = i; stopReason = TIME_LIMIT_MESSAGE; break; }
      const error = await lookupInto(db, s, lookup, currency, { rb, counts });
      processed = i + 1;
      if (error) { errors++; failures.set(error, [...(failures.get(error) ?? []), s.setNo]); }
      await db.update(syncRuns).set({ processed: i + 1, errors }).where(eq(syncRuns.id, runId));
      if (error === QUOTA_MESSAGE || isMaintenance(error)) { stopAt = i; stopReason = error!; break; }
    }
    const bl = stopAt === null;
    // After a time limit (extras.deadline) passes, only the quick steps still run: history, alerts and the small downloads.
    let skippedLate = false;
    const inTime = () => { if (!late()) return true; skippedLate = true; return false; };
    const blMore = () => bl && inTime();
    const figErrors = extras.minifig && blMore() ? await syncMinifigs(db, extras.minifig, currency, extras.deadline) : 0;
    // BrickLink calls, in priority order: sets, minifigs, wishlist and store first; then the other guide; then part prices.
    const budget = new Budget();
    // Two calls a set for its price, plus one for each parts list BrickLink sent (none for a Rebrickable list whose
    // minifigures all have BrickLink numbers).
    budget.spend(all.length * 2 + counts.bricklink + (extras.minifig ? Number((await db.select({ n: sql<number>`count(*)` }).from(minifigs).where(sql`fig_no is not null`).all())[0].n) * 2 : 0));
    await saveHistory(db);
    const wishErrors = blMore() ? await syncWishlist(db, lookup, currency, extras.deadline) : 0;
    budget.spend(Number((await db.select({ n: sql<number>`count(*)` }).from(wishlist).all())[0].n) * 2 + (store ? 3 : 0));
    const send = alertsFromEnv();
    const alertError = send ? await notifyUnderTarget(db, send) : null;
    const swingError = send && bl ? await notifyPriceSwings(db, send) : null;
    const storeErrors = store && blMore() ? await syncStore(db, store) : [];
    // Rebrickable's catalog downloads: the small `owned` import runs here (Cloudflare's cron). The `full` import on
    // Docker is over a million rows, so the scheduler runs it after this sync instead of holding the sync lock.
    const catalogErrors = catalog && catalogMode().mode === 'owned' && inTime() ? await syncRbCatalog(db) : [];
    catalogErrors.unshift(...listErrors);
    if (catalog && inTime()) catalogErrors.push(...(await syncCatalog(db, catalog)));
    if (catalog?.colors && catalog.partsPage && inTime()) catalogErrors.push(...(await syncIdentifiers(db, { colors: catalog.colors, partsPage: catalog.partsPage })));
    if (catalog?.alternates && catalog.buildParts && inTime()) catalogErrors.push(...(await syncBuilds(db, { alternates: catalog.alternates, buildParts: catalog.buildParts })));
    if (retail && inTime()) catalogErrors.push(...(await syncRetail(db, retail)));
    // The shared community barcode list (one small request; unchanged lists cost almost nothing).
    const communityError = await syncCommunity(db);
    if (communityError) catalogErrors.push(communityError);
    // After Brickset, so exit dates are fresh.
    const retireError = send ? await notifyRetiring(db, send) : null;
    if (retireError) catalogErrors.push(retireError);
    const designerError = send ? await notifyDesigner(db, send) : null;
    // Sets you own: value swings, the collection's swing, sell targets and retirements (lib/service/owned-alerts.ts).
    if (send) catalogErrors.push(...(await (await import('./owned-alerts')).notifyOwnedAlerts(db, send)));
    // Whether a newer Brickfolio release is out (at most once a day; shown in Settings, never in the sync message).
    await checkForUpdate(db);
    if (designerError) catalogErrors.push(designerError);
    // 3D models from LDraw's OMR, only when a parts library is set up (the 3D view needs it anyway).
    const hasLibrary = !!(process.env.LDRAW_LIBRARY_DIR || process.env.LDRAW_LIBRARY_URL);
    if (hasLibrary && appEnv().LDRAW_OMR_SYNC !== 'off' && inTime()) catalogErrors.push(...(await syncOmrModels(db)));
    // Photos not in the image cache yet (CDN fetches, not BrickLink API calls), after the lookups filled in image URLs.
    if (extras.images && inTime()) catalogErrors.push(...(await warmImages(db, extras.images)).errors);
    // The other condition's price guide (new vs. used gap), about weekly per set, 1 call each.
    if (extras.price && blMore()) {
      const r = await refreshOtherGuide(db, extras.price, currency, { maxCalls: Math.min(otherGuideDailyCalls(all.length), budget.left()), deadline: extras.deadline });
      budget.spend(r.fetched + r.errors);
      if (r.errors) {
        catalogErrors.push(`${r.errors} new/used price lookup${r.errors === 1 ? '' : 's'} failed (${r.failed.slice(0, 2).join('; ')}${r.failed.length > 2 ? '; …' : ''})`);
        for (const f of r.failed) console.warn(`  New/used price lookup failed: ${f}`);
      }
    }
    // Part prices for part-out value, with whatever is left of today's BrickLink budget.
    if (extras.partPrice && blMore()) {
      const r = await refreshPartPrices(db, extras.partPrice, currency, { maxCalls: partoutBudget(budget.used), deadline: extras.deadline });
      if (r.fetched) await reapplyMissing(db);
      if (r.errors) catalogErrors.push(`${r.errors} part price lookup${r.errors === 1 ? '' : 's'} failed`);
    }
    const quotaNote = bl ? '' : `${stopReason} ${stopAt} of ${all.length} sets were looked up first.`;
    const lateNote = bl && skippedLate ? 'Time limit reached; some optional steps were skipped and run at the next sync.' : '';
    // Problems worth an alert (the quota and time-limit notes aren't: the rest runs at the next sync).
    const problems = [...storeErrors, alertError ?? '', swingError ?? '', wishErrors ? `${wishErrors} wishlist lookup${wishErrors === 1 ? '' : 's'} failed` : '', figErrors ? `${figErrors} minifig lookup${figErrors === 1 ? '' : 's'} failed` : '', ...catalogErrors.slice(0, 3), catalogErrors.length > 3 ? `and ${catalogErrors.length - 3} more errors` : '', ...(send?.problems ?? []).map((p) => `Alert not sent to ${p}`)].filter(Boolean);
    const healthError = send ? await notifySyncHealth(db, send, { failed: false, total: all.length, errors, problems }) : null;
    const message = [quotaNote, lateNote, ...problems, healthError ?? ''].filter(Boolean).join('; ');
    await db.update(syncRuns).set({ status: 'done', finishedAt: nowIso(), message: message || null }).where(eq(syncRuns.id, runId));
    logSync(all.length, processed, errors, failures, message);
    if (counts.bricklink + counts.rebrickable) console.log(`  Parts lists: ${counts.rebrickable} from Rebrickable (${counts.rebrickableCalls} Rebrickable calls), ${counts.bricklink} BrickLink parts calls, ${counts.figsLearned} minifigure numbers learned`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.update(syncRuns).set({ status: 'failed', finishedAt: nowIso(), message }).where(eq(syncRuns.id, runId));
    console.error('Sync failed:', e);
    const send = alertsFromEnv();
    if (send) await notifySyncHealth(db, send, { failed: true, total: 0, errors: 0, problems: [message] }).catch(() => null);
  }
}

/** One line per sync in the server log (sets skipped after the daily limit or maintenance stopped the lookups count apart), plus one line per distinct set lookup error (with a few of its sets). */
export function logSync(total: number, processed: number, errors: number, failures: Map<string, string[]>, message: string, log: (line: string) => void = console.log): void {
  const skipped = total - processed;
  log(`Sync finished: ${processed - errors} of ${total} sets looked up${errors ? `, ${errors} failed` : ''}${skipped ? `, ${skipped} skipped` : ''}${message ? `. ${message}` : ''}`);
  for (const [error, setNos] of failures) {
    const some = setNos.slice(0, 5).join(', ') + (setNos.length > 5 ? ` and ${setNos.length - 5} more` : '');
    log(`  ${setNos.length} set${setNos.length === 1 ? '' : 's'} (${some}): ${error}`);
  }
}

/** Stores today's collection totals (replacing an earlier row for today). */
/** Today's totals: one `history` row for everything, and one `collection_history` row per collection (#49). */
export async function saveHistory(db: DB): Promise<void> {
  const all = await listSets(db);
  const rowOf = (t: ReturnType<typeof totals>) => ({ sets: t.count, copies: t.copies, estValue: Math.round(t.estValue * 100) / 100, avgSold: Math.round(t.avgSold * 100) / 100, pieces: t.pieces });
  const row = rowOf(totals(all));
  await db.insert(history).values({ date: today(), ...row }).onConflictDoUpdate({ target: history.date, set: row });
  const { listCollections } = await import('./collections');
  for (const c of await listCollections(db)) {
    const r = rowOf(totals(all.flatMap((s) => { const cs = s.copies.filter((x) => (x.collectionId ?? 1) === c.id); return cs.length ? [withCopies(s, cs)] : []; })));
    await db.insert(collectionHistory).values({ date: today(), collectionId: c.id, ...r })
      .onConflictDoUpdate({ target: [collectionHistory.date, collectionHistory.collectionId], set: r });
  }
}

// ---- settings ----

export async function addLocation(db: DB, raw: unknown): Promise<Result> {
  const p = parseLocation(raw);
  if (!p.ok) return { ...p, status: 400 };
  const [{ max }] = await db.select({ max: sql<number>`coalesce(max(${locations.sort}), -1)` }).from(locations).all();
  const r = await db.insert(locations).values({ name: p.value, sort: max + 1 }).onConflictDoNothing().returning().all();
  return r.length ? { ok: true } : { ok: false, status: 409, error: `${p.value} already exists.` };
}

/** Renames a location and moves its copies along with it. */
export async function renameLocation(db: DB, from: string, raw: unknown): Promise<Result> {
  const p = parseLocation(raw);
  if (!p.ok) return { ...p, status: 400 };
  if ((await listLocations(db)).includes(p.value)) return { ok: false, status: 409, error: `${p.value} already exists.` };
  const r = await db.update(locations).set({ name: p.value }).where(eq(locations.name, from)).returning().all();
  if (!r.length) return { ok: false, status: 404, error: `${from} doesn't exist.` };
  await db.update(setCopies).set({ location: p.value }).where(eq(setCopies.location, from));
  return { ok: true };
}

/** Deletes a location only when no copy uses it, so nothing is silently moved. */
export async function deleteLocation(db: DB, name: string): Promise<Result> {
  const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(setCopies).where(eq(setCopies.location, name)).all();
  if (n) return { ok: false, status: 409, error: `${n} cop${n === 1 ? 'y' : 'ies'} still use ${name}. Move them first.` };
  await db.delete(locations).where(eq(locations.name, name));
  return { ok: true };
}

export async function setCurrency(db: DB, raw: unknown): Promise<Result> {
  const v = String(raw ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(v)) return { ok: false, status: 400, error: 'Currency must be a 3-letter code like USD' };
  await db.insert(settings).values({ key: 'currency', value: v }).onConflictDoUpdate({ target: settings.key, set: { value: v } });
  return { ok: true };
}
