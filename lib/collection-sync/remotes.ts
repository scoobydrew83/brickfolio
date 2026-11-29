// The other sites' side of the set-list sync: read a list's quantities and write one set's quantity.
//
// Rebrickable (https://rebrickable.com/api/v3/swagger/?format=openapi): the user token from POST /users/_token/ goes in
// the path of every call. Sets you own are the set list named "Brickfolio" and wishes the list named "Wishlist"; both are
// made when missing. Bodies are form-encoded. About one call a second.
// Brickset (https://brickset.com/article/52664/api-version-3-documentation): the userHash from login goes with every
// call. getSets with {"owned":1} or {"wanted":1} reads a list; setCollection writes one set by Brickset's setID. Since
// API 1.10 (Nov 2026) every call counts against the key's daily limit, so reads are 500 a page and setIDs are reused.

import { BricksetError, toBsSet, type ApiSet } from '../brickset/client';
import { RebrickableError } from '../rebrickable/client';
import type { Qty } from './reconcile';

export type List = 'owned' | 'wish';
export const LISTS: List[] = ['owned', 'wish'];
export type Service = 'rebrickable' | 'brickset';
export const SERVICES: Service[] = ['rebrickable', 'brickset'];
export const SERVICE_NAMES: Record<Service, string> = { rebrickable: 'Rebrickable', brickset: 'Brickset' };

/** The other site doesn't know this set, so it can't be written there. */
export class UnknownSet extends Error {}
/** The saved sign-in no longer works: connect again. */
export class SignedOut extends Error {}

/** One remote list. For sets you own Brickset also says how many are new and used. */
export type ListRead = { qty: Qty; condition?: Map<string, 'New' | 'Used'> };
export type ListRemote = {
  read(list: List): Promise<ListRead>;
  /** Sets `setNo`'s quantity on `list` to `qty` (0 removes it); `had` is what the read found there. */
  write(list: List, setNo: string, qty: number, had: number): Promise<void>;
};

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const why = (e: unknown) => (e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e));

// ---------------------------------------------------------------- Rebrickable

const RB = 'https://rebrickable.com/api/v3';
export const RB_LISTS: Record<List, string> = { owned: 'Brickfolio', wish: 'Wishlist' };

/** Exchanges a Rebrickable username (or email) and password for a user token. The password isn't kept. */
export async function rebrickableToken(key: string, username: string, password: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${RB}/users/_token/`, {
      method: 'POST', body: form({ username, password }), signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `key ${key}`, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch (e) {
    throw new RebrickableError(`Couldn't reach rebrickable.com from the server (${why(e)}).`);
  }
  const body = (await res.json().catch(() => null)) as { user_token?: string; detail?: string } | null;
  if (res.status === 401 || res.status === 403 || res.status === 400) throw new RebrickableError('Rebrickable didn\'t accept that username and password (or the API key).');
  if (!res.ok || !body?.user_token) throw new RebrickableError(`Rebrickable: ${body?.detail || res.statusText || res.status}`);
  return body.user_token;
}

type RbList = { id: number; name: string };
type RbListSet = { quantity: number; set: { set_num: string } };

export function rebrickableRemote(key: string, token: string, fetchImpl: typeof fetch = fetch, gapMs = 1100): ListRemote {
  let last = 0;
  const user = `${RB}/users/${encodeURIComponent(token)}`;
  async function call<T>(method: string, url: string, body?: Record<string, string>): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method, body: body && form(body), signal: AbortSignal.timeout(20_000),
          headers: { Authorization: `key ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        });
      } catch (e) {
        throw new RebrickableError(`Couldn't reach rebrickable.com from the server (${why(e)}).`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise((r) => setTimeout(r, gapMs * 2 * 2 ** attempt)); continue; }
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) throw new SignedOut('Rebrickable no longer accepts the saved sign-in. Connect again in Settings → Services.');
      if (!res.ok) {
        const b = (await res.json().catch(() => null)) as { detail?: string } | null;
        const msg = `Rebrickable: ${b?.detail || res.statusText || res.status}`;
        throw res.status === 400 && method === 'POST' ? new UnknownSet(msg) : new RebrickableError(msg);
      }
      return res.status === 204 ? null : ((await res.json().catch(() => null)) as T | null);
    }
  }
  async function all<T>(url: string): Promise<T[]> {
    const out: T[] = [];
    for (let next: string | null = url; next; ) {
      const page: { results: T[]; next: string | null } | null = await call('GET', next);
      if (!page) break;
      out.push(...page.results);
      next = page.next?.startsWith(RB + '/') ? page.next : null; // the token is only sent back to the API
    }
    return out;
  }
  const ids = new Map<List, number>();
  async function listId(list: List): Promise<number> {
    if (ids.has(list)) return ids.get(list)!;
    const name = RB_LISTS[list];
    const found = (await all<RbList>(`${user}/setlists/?page_size=1000`)).find((l) => l.name.trim().toLowerCase() === name.toLowerCase());
    const id = found?.id ?? (await call<RbList>('POST', `${user}/setlists/`, { name, is_buildable: list === 'owned' ? 'true' : 'false' }))?.id;
    if (!id) throw new RebrickableError(`Rebrickable didn't make the "${name}" set list.`);
    ids.set(list, id);
    return id;
  }
  return {
    async read(list) {
      const id = await listId(list);
      const qty: Qty = new Map();
      for (const s of await all<RbListSet>(`${user}/setlists/${id}/sets/?page_size=1000`)) qty.set(s.set.set_num, (qty.get(s.set.set_num) ?? 0) + (s.quantity || 1));
      return { qty };
    },
    async write(list, setNo, qty, had) {
      const id = await listId(list);
      const one = `${user}/setlists/${id}/sets/${encodeURIComponent(setNo)}/`;
      if (qty <= 0) await call('DELETE', one);
      else if (had <= 0) await call('POST', `${user}/setlists/${id}/sets/`, { set_num: setNo, quantity: String(qty), include_spares: 'true' });
      else await call('PUT', one, { quantity: String(qty), include_spares: 'true' });
    },
  };
}

// ---------------------------------------------------------------- Brickset

const BS = 'https://brickset.com/api/v3.asmx';
type BsCollection = { owned?: boolean | null; wanted?: boolean | null; qtyOwned?: number; qtyOwnedNew?: number; qtyOwnedUsed?: number; qtyOwnedLoose?: number };
type BsReply = { status: string; message?: string; hash?: string; matches?: number; sets?: (ApiSet & { collection?: BsCollection })[] };

async function bsCall(method: string, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<BsReply> {
  let res: Response;
  try {
    // A POSTed form, so a password or hash never sits in a URL.
    res = await fetchImpl(`${BS}/${method}`, {
      method: 'POST', body: form(fields), signal: AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch (e) {
    throw new BricksetError(`Couldn't reach brickset.com from the server (${why(e)}).`);
  }
  if (!res.ok) throw new BricksetError(`Brickset answered ${res.status} ${res.statusText}`.trim());
  const body = (await res.json().catch(() => null)) as BsReply | null;
  if (!body) throw new BricksetError('Brickset sent a reply that is not JSON.');
  if (body.status !== 'success') {
    if (/user hash/i.test(body.message ?? '')) throw new SignedOut('Brickset no longer accepts the saved sign-in. Connect again in Settings → Services.');
    throw new BricksetError(`Brickset: ${body.message || 'request failed'}`);
  }
  return body;
}

/** Exchanges a Brickset username and password for a user hash. The password isn't kept. */
export async function bricksetHash(key: string, username: string, password: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const r = await bsCall('login', { apiKey: key, username, password }, fetchImpl);
    if (!r.hash) throw new BricksetError('Brickset didn\'t send a sign-in.');
    return r.hash;
  } catch (e) {
    if (e instanceof BricksetError && /username|password/i.test(e.message)) throw new BricksetError('Brickset didn\'t accept that username and password.');
    throw e;
  }
}

/**
 * Brickset's side. `knownId` finds a set's Brickset setID that Brickfolio already saved (the retail sync keeps them);
 * the rest are looked up with getSets, 50 a call.
 */
export function bricksetRemote(key: string, hash: string, knownId: (setNo: string) => Promise<number | null> = async () => null, fetchImpl: typeof fetch = fetch): ListRemote {
  const ids = new Map<string, number>();
  const unknown = new Set<string>();
  const sets = async (params: Record<string, unknown>) => {
    const out: BsReply['sets'] = [];
    for (let page = 1; page <= 40; page++) {
      const r = await bsCall('getSets', { apiKey: key, userHash: hash, params: JSON.stringify({ ...params, pageSize: 500, pageNumber: page }) }, fetchImpl);
      out.push(...(r.sets ?? []));
      if ((r.sets ?? []).length < 500 || out.length >= (r.matches ?? 0)) break;
    }
    for (const s of out) {
      const b = toBsSet(s);
      if (b.bricksetId) ids.set(b.setNo, b.bricksetId);
    }
    return out;
  };
  async function idFor(setNo: string): Promise<number> {
    if (!ids.has(setNo) && !unknown.has(setNo)) {
      const saved = await knownId(setNo);
      if (saved) ids.set(setNo, saved);
      else {
        await sets({ setNumber: setNo });
        if (!ids.has(setNo)) unknown.add(setNo);
      }
    }
    const id = ids.get(setNo);
    if (!id) throw new UnknownSet(`Brickset doesn't know #${setNo}.`);
    return id;
  }
  return {
    async read(list) {
      const qty: Qty = new Map();
      const condition = new Map<string, 'New' | 'Used'>();
      for (const s of await sets(list === 'owned' ? { owned: 1 } : { wanted: 1 })) {
        const no = toBsSet(s).setNo, c = s.collection ?? {};
        if (list === 'wish') { qty.set(no, 1); continue; }
        const n = Math.max(c.qtyOwned ?? 0, c.owned ? 1 : 0);
        if (!n) continue;
        qty.set(no, n);
        const used = c.qtyOwnedUsed ?? c.qtyOwnedLoose ?? 0;
        condition.set(no, (c.qtyOwnedNew ?? 0) > used ? 'New' : 'Used');
      }
      return { qty, condition };
    },
    async write(list, setNo, qty) {
      const setID = String(await idFor(setNo));
      const params = list === 'owned' ? (qty > 0 ? { own: '1', qtyOwned: String(Math.min(qty, 999)) } : { own: '0' }) : { want: qty > 0 ? '1' : '0' };
      await bsCall('setCollection', { apiKey: key, userHash: hash, setID, params: JSON.stringify(params) }, fetchImpl);
    },
  };
}

