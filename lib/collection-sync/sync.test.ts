import { beforeEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openNodeDb } from '../db/node';
import type { DB } from '../db/types';
import { setCopies, sets, settings, syncLinks, wishlist } from '../db/schema';
import * as svc from '../service/sets';
import { connectService, disconnectService, previewService, runService, syncLists, syncStatus } from './sync';
import { SignedOut, UnknownSet, type List, type ListRemote } from './remotes';

let db: DB;
const env = () => ({ REBRICKABLE_API_KEY: crypto.randomUUID(), BRICKSET_API_KEY: crypto.randomUUID() });

/** A pretend site: its lists, and every write it was sent. */
function fake(owned: Record<string, number> = {}, wish: string[] = [], o: { unknown?: string[]; condition?: Record<string, 'New' | 'Used'> } = {}) {
  const lists: Record<List, Map<string, number>> = { owned: new Map(Object.entries(owned)), wish: new Map(wish.map((w) => [w, 1])) };
  const writes: string[] = [];
  const remote: ListRemote = {
    async read(list) { return { qty: new Map(lists[list]), condition: list === 'owned' ? new Map(Object.entries(o.condition ?? {})) : undefined }; },
    async write(list, setNo, qty) {
      if (o.unknown?.includes(setNo)) throw new UnknownSet(`unknown ${setNo}`);
      writes.push(`${list} ${setNo}=${qty}`);
      if (qty) lists[list].set(setNo, qty); else lists[list].delete(setNo);
    },
  };
  return { remote, lists, writes };
}
const own = async (setNo: string, n = 1) => { for (let i = 0; i < n; i++) await svc.addSet(db, { setNo, name: `Set ${setNo}`, condition: 'Used' }, { another: true, lookup: null }); };
const owned = async () => {
  const out: Record<string, number> = {};
  for (const s of await db.select({ setNo: sets.setNo, status: setCopies.status, condition: setCopies.condition }).from(setCopies).innerJoin(sets, eq(sets.id, setCopies.setId)).all()) {
    if (s.status !== 'sold' && s.status !== 'parted_out') out[s.setNo] = (out[s.setNo] ?? 0) + 1;
  }
  return out;
};
const wishes = async () => (await db.select({ setNo: wishlist.setNo }).from(wishlist).all()).map((w) => w.setNo).sort();
const connect = async () => {
  await db.insert(settings).values({ key: 'sync.rebrickable.token', value: crypto.randomUUID() });
};

beforeEach(() => { db = openNodeDb(':memory:').db; });

it('first sync: each side gets what the other has, and the larger quantity wins', async () => {
  await own('10497-1', 2);
  await own('21318-1');
  await db.insert(wishlist).values({ setNo: '10316-1', name: 'Rivendell' });
  const f = fake({ '21318-1': 3, '75192-1': 1 }, ['42115-1'], { condition: { '75192-1': 'New' } });
  const preview = await previewService(db, 'rebrickable', { remote: f.remote });
  expect(preview).toMatchObject({ ok: true, message: expect.stringContaining('3 copies and 1 wish to add here') });
  expect(f.writes).toEqual([]); // the preview changes nothing
  expect(await owned()).toEqual({ '10497-1': 2, '21318-1': 1 });

  expect(await runService(db, 'rebrickable', { remote: f.remote })).toMatchObject({ ok: true });
  expect(await owned()).toEqual({ '10497-1': 2, '21318-1': 3, '75192-1': 1 });
  expect(await wishes()).toEqual(['10316-1', '42115-1']);
  expect(f.writes.sort()).toEqual(['owned 10497-1=2', 'wish 10316-1=1']);
  // The new set came in as New (sealed) with a placeholder name, waiting for its lookup.
  const s = await svc.getSet(db, '75192-1');
  expect(s).toMatchObject({ name: 'Set 75192', qty: 1 });
  expect((await db.select().from(setCopies).where(eq(setCopies.setId, s!.id)).get())?.condition).toBe('New');
  expect((await db.select().from(syncLinks).all()).length).toBe(5);
  expect((await syncStatus(db, env())).find((x) => x.service === 'rebrickable')).toMatchObject({ connected: false, auto: true });
});

it('later syncs: additions flow both ways and Brickfolio wins on removals', async () => {
  await own('10497-1');
  await own('21318-1', 2);
  await db.insert(wishlist).values({ setNo: '10316-1' });
  const f = fake({ '10497-1': 1, '21318-1': 2 }, ['10316-1']);
  await runService(db, 'rebrickable', { remote: f.remote });
  f.writes.length = 0;

  // Here: sold a copy of 21318 and got the wish. There: added 75192, removed 10497.
  const copy = (await svc.getSet(db, '21318-1'))!;
  const [c] = (await db.select().from(setCopies).where(eq(setCopies.setId, copy.id)).all());
  await db.update(setCopies).set({ status: 'sold' }).where(eq(setCopies.id, c.id));
  await db.delete(wishlist);
  await own('10316-1');
  f.lists.owned.set('75192-1', 1);
  f.lists.owned.delete('10497-1');

  const r = await runService(db, 'rebrickable', { remote: f.remote });
  expect(r).toMatchObject({ ok: true, message: expect.stringContaining('put back') });
  expect(await owned()).toEqual({ '10497-1': 1, '21318-1': 1, '10316-1': 1, '75192-1': 1 });
  expect(f.writes.sort()).toEqual(['owned 10316-1=1', 'owned 10497-1=1', 'owned 21318-1=1', 'wish 10316-1=0']);
  // Nothing left to do.
  f.writes.length = 0;
  expect(await runService(db, 'rebrickable', { remote: f.remote })).toEqual({ ok: true, message: 'Already in step' });
  expect(f.writes).toEqual([]);
});

it("a set the other site doesn't know isn't tried again every night", async () => {
  await own('910001-1');
  const f = fake({}, [], { unknown: ['910001-1'] });
  expect(await runService(db, 'rebrickable', { remote: f.remote })).toMatchObject({ ok: true, message: expect.stringContaining("doesn't know") });
  expect(await runService(db, 'rebrickable', { remote: f.remote })).toEqual({ ok: true, message: 'Already in step' });
});

it('stops at the change limit and does the rest next time', async () => {
  const f = fake({ '1-1': 1, '2-1': 1, '3-1': 1 });
  expect(await runService(db, 'rebrickable', { remote: f.remote, maxChanges: 2 })).toMatchObject({ message: expect.stringContaining('1 more next time') });
  expect(Object.keys(await owned()).length).toBe(2);
  await runService(db, 'rebrickable', { remote: f.remote, maxChanges: 2 });
  expect(await owned()).toEqual({ '1-1': 1, '2-1': 1, '3-1': 1 });
});

it('a failed write keeps the old snapshot, so it is tried again; a lost sign-in stops the run', async () => {
  await own('10497-1');
  const f = fake();
  let fail = true;
  const flaky: ListRemote = { read: f.remote.read, write: async (...a) => { if (fail) throw new Error('timeout'); return f.remote.write(...a); } };
  expect(await runService(db, 'rebrickable', { remote: flaky })).toMatchObject({ ok: false, error: expect.stringContaining('timeout') });
  fail = false;
  await runService(db, 'rebrickable', { remote: flaky });
  expect(f.writes).toEqual(['owned 10497-1=1']);
  const out: ListRemote = { read: async () => { throw new SignedOut('Connect again'); }, write: async () => {} };
  expect(await runService(db, 'rebrickable', { remote: out })).toEqual({ ok: false, error: 'Connect again' });
});

it('connect saves only the token; disconnect forgets it and the snapshot; the nightly sync skips sites before their first sync', async () => {
  const token = crypto.randomUUID();
  const password = crypto.randomUUID();
  const seen: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { seen.push(String(init.body)); return Response.json({ user_token: token }, { status: 201 }); }) as unknown as typeof fetch;
  expect(await connectService(db, 'rebrickable', 'me', password, env(), fetchImpl)).toEqual({ ok: true });
  expect(seen[0]).toContain('username=me');
  const stored = (await db.select().from(settings).all()).map((r) => r.value);
  expect(stored).toContain(token);
  expect(stored.join()).not.toContain(password);
  expect(await connectService(db, 'brickset', 'me', password, {}, fetchImpl)).toEqual({ ok: false, error: 'Set BRICKSET_API_KEY first.' });
  expect(await syncLists(db, env())).toEqual([]); // connected, but the first sync hasn't run
  await connect().catch(() => {});
  await db.insert(syncLinks).values({ service: 'rebrickable', list: 'owned', setNo: '1-1', qty: 1 });
  await disconnectService(db, 'rebrickable');
  expect(await db.select().from(syncLinks).all()).toEqual([]);
  expect((await syncStatus(db, env()))[0]).toMatchObject({ connected: false, user: null });
});
