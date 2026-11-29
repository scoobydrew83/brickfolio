import { expect, it } from 'vitest';
import { bricksetHash, bricksetRemote, rebrickableRemote, SignedOut, UnknownSet } from './remotes';

type Call = { method: string; url: string; body: string };
function server(answer: (c: Call) => { status?: number; json?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const c = { method: init.method ?? 'GET', url: String(url), body: String(init.body ?? '') };
    calls.push(c);
    const a = answer(c);
    return a.status === 204 ? new Response(null, { status: 204 }) : Response.json(a.json ?? {}, { status: a.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

it('Rebrickable: finds or makes the lists, reads quantities, and adds, changes and removes sets', async () => {
  const token = crypto.randomUUID();
  const s = server(({ method, url }) => {
    if (url.endsWith('/setlists/?page_size=1000')) return { json: { results: [{ id: 7, name: 'brickfolio' }], next: null } };
    if (method === 'POST' && url.endsWith('/setlists/')) return { status: 201, json: { id: 8, name: 'Wishlist' } };
    if (url.includes('/setlists/7/sets/?')) return { json: { results: [{ quantity: 2, set: { set_num: '10497-1' } }], next: null } };
    if (url.includes('/setlists/8/sets/?')) return { json: { results: [], next: null } };
    if (method === 'DELETE') return { status: 204 };
    return { status: 201, json: {} };
  });
  const r = rebrickableRemote('k', token, s.fetchImpl, 0);
  expect((await r.read('owned')).qty).toEqual(new Map([['10497-1', 2]]));
  expect((await r.read('wish')).qty).toEqual(new Map());
  await r.write('owned', '21318-1', 1, 0);
  await r.write('owned', '10497-1', 3, 2);
  await r.write('wish', '10316-1', 0, 1);
  const writes = s.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url.replace(/^.*\/users\/[^/]+/, '')} ${c.body}`);
  expect(writes).toEqual([
    'POST /setlists/ name=Wishlist&is_buildable=false',
    'POST /setlists/7/sets/ set_num=21318-1&quantity=1&include_spares=true',
    'PUT /setlists/7/sets/10497-1/ quantity=3&include_spares=true',
    'DELETE /setlists/8/sets/10316-1/ ',
  ]);
  expect(s.calls[0].url).toContain(`/users/${token}/`);
});

it('Rebrickable: a refused token asks you to connect again', async () => {
  const s = server(() => ({ status: 401, json: { detail: 'Invalid token' } }));
  await expect(rebrickableRemote('k', 't', s.fetchImpl, 0).read('owned')).rejects.toBeInstanceOf(SignedOut);
});

it('Brickset: signs in with a POSTed form, reads owned and wanted sets, and writes by setID', async () => {
  const hash = crypto.randomUUID(), password = crypto.randomUUID();
  const s = server(({ url, body }) => {
    if (url.endsWith('/login')) return { json: { status: 'success', hash } };
    const params = JSON.parse(new URLSearchParams(body).get('params') ?? '{}');
    if (url.endsWith('/getSets') && params.owned) return { json: { status: 'success', matches: 1, sets: [{ setID: 31, number: '10497', numberVariant: 1, collection: { owned: true, qtyOwned: 2, qtyOwnedNew: 2 } }] } };
    if (url.endsWith('/getSets') && params.wanted) return { json: { status: 'success', matches: 1, sets: [{ setID: 32, number: '10316', numberVariant: 1, collection: { wanted: true } }] } };
    if (url.endsWith('/getSets')) return { json: { status: 'success', matches: 0, sets: [] } };
    return { json: { status: 'success' } };
  });
  expect(await bricksetHash('k', 'me', password, s.fetchImpl)).toBe(hash);
  expect(s.calls[0]).toMatchObject({ method: 'POST', url: expect.not.stringContaining(password) });
  const b = bricksetRemote('k', hash, async (no) => (no === '21318-1' ? 99 : null), s.fetchImpl);
  expect(await b.read('owned')).toEqual({ qty: new Map([['10497-1', 2]]), condition: new Map([['10497-1', 'New']]) });
  expect((await b.read('wish')).qty).toEqual(new Map([['10316-1', 1]]));
  await b.write('owned', '10497-1', 0, 2);
  await b.write('owned', '21318-1', 3, 0);
  await b.write('wish', '10316-1', 0, 1);
  await expect(b.write('owned', '910001-1', 1, 0)).rejects.toBeInstanceOf(UnknownSet);
  const sets = s.calls.filter((c) => c.url.endsWith('/setCollection')).map((c) => { const f = new URLSearchParams(c.body); return `${f.get('setID')} ${f.get('params')}`; });
  expect(sets).toEqual(['31 {"own":"0"}', '99 {"own":"1","qtyOwned":"3"}', '32 {"want":"0"}']);
});

it('Brickset: a wrong password and a stale hash have their own messages', async () => {
  const bad = server(() => ({ json: { status: 'error', message: 'Invalid username or password' } }));
  await expect(bricksetHash('k', 'me', crypto.randomUUID(), bad.fetchImpl)).rejects.toThrow("didn't accept that username and password");
  const stale = server(() => ({ json: { status: 'error', message: 'Invalid user hash' } }));
  await expect(bricksetRemote('k', 'h', undefined, stale.fetchImpl).read('owned')).rejects.toBeInstanceOf(SignedOut);
});
