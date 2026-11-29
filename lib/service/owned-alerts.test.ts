import { beforeEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openNodeDb } from '../db/node';
import type { DB } from '../db/types';
import { setCopies, sets } from '../db/schema';
import type { Alert } from './alerts';
import { notifyOwnedAlerts, ownedAlertDefaults, parseSetAlerts, saveOwnedAlertDefaults, saveSetAlerts } from './owned-alerts';
import * as svc from './sets';

let db: DB;
let sent: Alert[];
const send = async (a: Alert) => { sent.push(a); };
const env = {}; // no env defaults: 15% / 5% / 60 days
const add = async (setNo: string, value: number, o: Partial<typeof sets.$inferInsert> = {}) => {
  await svc.addSet(db, { setNo, name: `Set ${setNo}`, condition: 'Used' }, { lookup: null });
  if (Object.keys(o).length) await db.update(sets).set(o).where(eq(sets.setNo, setNo));
  await price(setNo, value);
};
const price = async (setNo: string, value: number) => {
  const s = await db.select({ id: sets.id }).from(sets).where(eq(sets.setNo, setNo)).get();
  await db.update(setCopies).set({ estValue: value }).where(eq(setCopies.setId, s!.id));
};
const run = (date = '2026-12-01T09:00:00.000Z') => notifyOwnedAlerts(db, send, new Date(date), env);

beforeEach(() => { db = openNodeDb(':memory:').db; sent = []; });

it('alerts once when a set you own moves by the swing %, measured from the last alert', async () => {
  await saveOwnedAlertDefaults(db, { collectionPct: 0 }); // just this set's alerts here
  await add('10497-1', 100);
  await run(); // first sight: the base
  expect(sent).toHaveLength(0);
  await price('10497-1', 110); await run();
  expect(sent).toHaveLength(0); // +10% is under the default 15%
  await price('10497-1', 120); await run();
  expect(sent[0].title).toBe('Set 10497-1 is up +20.0%');
  await run();
  expect(sent).toHaveLength(1); // measured from 120 now
  await saveSetAlerts(db, '10497-1', { valueAlertPct: 5 }); // a new rule starts over
  await run(); await price('10497-1', 114); await run();
  expect(sent[1].title).toBe('Set 10497-1 is down −5.0%');
});

it('alerts once at the sell target, and again after the value dips under it', async () => {
  await add('75192-1', 700, { sellTarget: 750 });
  await run();
  expect(sent.filter((a) => a.title.includes('sell target'))).toHaveLength(0);
  await price('75192-1', 760); await run(); await run();
  expect(sent.filter((a) => a.title.includes('sell target'))).toHaveLength(1);
  await price('75192-1', 740); await run();
  await price('75192-1', 755); await run();
  expect(sent.filter((a) => a.title.includes('sell target'))).toHaveLength(2);
});

it('alerts when a set you own retires within the window, and stays quiet when muted', async () => {
  await add('10294-1', 600, { exitDate: '2026-12-20', retired: false });
  await add('10280-1', 50, { exitDate: '2026-12-15', retired: false, alertsMuted: true });
  await add('21318-1', 200, { exitDate: '2027-12-31', retired: false });
  await run('2026-12-01T09:00:00.000Z');
  const r = sent.filter((a) => a.title.includes('retire'));
  expect(r.map((a) => a.title)).toEqual(['Set 10294-1, which you own, retires soon']);
  await run('2026-12-02T09:00:00.000Z');
  expect(sent.filter((a) => a.title.includes('retire'))).toHaveLength(1);
});

it('alerts when the whole collection moves by the collection swing %', async () => {
  await add('1-1', 100, { valueAlertPct: 0 });
  await add('2-1', 100, { valueAlertPct: 0 });
  await run();
  await price('1-1', 106); await run();
  expect(sent.filter((a) => a.title.startsWith('Your collection'))).toHaveLength(0); // +3%
  await price('2-1', 106); await run();
  expect(sent.find((a) => a.title.startsWith('Your collection'))?.title).toBe('Your collection is up +6.0%');
});

it('keeps state when sending fails, so the next sync tries again', async () => {
  await add('10497-1', 100);
  await run();
  await price('10497-1', 150);
  const errs = await notifyOwnedAlerts(db, async () => { throw new Error('down'); }, new Date(), env);
  expect(errs).toEqual(['Set value alert not sent: down', 'Collection value alert not sent: down']);
  await run();
  expect(sent.map((a) => a.title)).toContain('Set 10497-1 is up +50.0%');
});

it('reads and saves the defaults, and parses per-set rules', async () => {
  expect(await ownedAlertDefaults(db, {})).toEqual({ setPct: 15, collectionPct: 5, retireDays: 60 });
  expect(await ownedAlertDefaults(db, { OWNED_SWING_PCT: '20', RETIRE_ALERT_DAYS: '0' })).toMatchObject({ setPct: 20, retireDays: 0 });
  await saveOwnedAlertDefaults(db, { setPct: 25, collectionPct: 0, retireDays: 90 });
  expect(await ownedAlertDefaults(db, { OWNED_SWING_PCT: '20' })).toEqual({ setPct: 25, collectionPct: 0, retireDays: 90 });
  expect(parseSetAlerts({ sellTarget: '750.555', valueAlertPct: '', alertsMuted: 'on' })).toEqual({ ok: true, value: { sellTarget: 750.56, valueAlertPct: null, alertsMuted: true } });
  expect(parseSetAlerts({ valueAlertPct: '-1' }).ok).toBe(false);
});
