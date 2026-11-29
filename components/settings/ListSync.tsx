'use client';
// Settings → Sync with Rebrickable and Brickset: sign in to each site once (only its token is kept), see what a sync would
// change, run it, or disconnect. The first sync is run here after its preview; then the nightly sync includes the site.
import { useEffect, useState, useTransition } from 'react';
import { connectListSync, disconnectListSync, listSyncStatus, previewListSync, runListSync, type ListSyncStatus } from '@/app/actions';
import { Banner, Button, Confirm, field, toast } from '../ui';

const h2 = 'text-lg font-extrabold [font-stretch:110%]';
const section = 'space-y-3 border-t border-line pt-6';
const code = (s: string) => <code className="rounded-chip bg-muted px-1">{s}</code>;
/** A preview's line as a sentence. */
const previewText = (m: string | undefined, first: boolean) =>
  !m || m === 'Already in step' ? 'Already in step: a sync now would change nothing.' : `${first ? 'The first sync' : 'A sync now'} would make these changes: ${m}.`;
const LISTS: Record<ListSyncStatus['service'], string> = {
  rebrickable: 'your set lists named “Brickfolio” (sets you own) and “Wishlist”, made if you don’t have them',
  brickset: 'the sets you own and want',
};

function Site({ st, reload }: { st: ListSyncStatus; reload: () => void }) {
  const [pending, start] = useTransition();
  const [note, setNote] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const act = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, done: (m?: string) => void) => start(async () => {
    const r = await fn();
    if (!r.ok) setNote({ kind: 'error', text: r.error });
    else done(r.message);
    reload();
  });
  const connect = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget, data = Object.fromEntries(new FormData(f));
    act(() => connectListSync(st.service, data), () => {
      f.reset();
      setNote(null);
      toast.success(`Connected to ${st.name}.`);
      // Show what the first sync would do straight away.
      act(() => previewListSync(st.service), (m) => setNote({ kind: 'ok', text: previewText(m, true) }));
    });
  };
  const id = `sync-${st.service}`;
  return (
    <div className="space-y-2" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-sm font-semibold text-fg">{st.name}</h3>
      {!st.available ? (
        <p className="text-sm text-fg-3">Needs {code(st.service === 'rebrickable' ? 'REBRICKABLE_API_KEY' : 'BRICKSET_API_KEY')} on the server.</p>
      ) : !st.connected ? (
        <form onSubmit={connect} className="space-y-2">
          <p className="text-sm text-fg-3">Sign in once. Brickfolio keeps only {st.name}’s sign-in token, never your password.</p>
          <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="block text-sm">Username or email
              <input name="username" required autoComplete="off" maxLength={200} className={field} />
            </label>
            <label className="block text-sm">Password
              <input name="password" type="password" required autoComplete="off" className={field} />
            </label>
            <Button type="submit" variant="primary" loading={pending}>Connect</Button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-sm text-fg-3">
            Connected as <b className="text-fg">{st.user}</b>.{' '}
            {st.auto ? 'Synced every night with the rest' : 'Check what the first sync would change, then run it; after that it runs every night'}.
            {st.at && <> Last sync {new Date(st.at).toLocaleString()}: {st.result}.</>}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={pending} onClick={() => act(() => runListSync(st.service), (m) => { setNote(null); toast.success(m ?? 'Synced.'); })}>Sync now</Button>
            <Button disabled={pending} onClick={() => act(() => previewListSync(st.service), (m) => setNote({ kind: 'ok', text: previewText(m, !st.auto) }))}>Preview</Button>
            <Confirm
              title={`Disconnect ${st.name}?`} confirmLabel="Disconnect"
              body={`Brickfolio forgets the sign-in and what was synced. Nothing is removed here or on ${st.name}.`}
              onConfirm={() => act(() => disconnectListSync(st.service), () => { setNote(null); toast.success(`Disconnected from ${st.name}.`); })}
            >
              <Button variant="link" disabled={pending}>Disconnect</Button>
            </Confirm>
          </div>
        </>
      )}
      {note && <Banner kind={note.kind} onDismiss={() => setNote(null)}>{note.text}</Banner>}
    </div>
  );
}

export function ListSyncSection() {
  const [sites, setSites] = useState<ListSyncStatus[] | null | undefined>(undefined); // null: not an admin
  const reload = () => { listSyncStatus().then(setSites, () => {}); };
  useEffect(reload, []);
  if (sites === null) return null;
  return (
    <section className={section} aria-live="polite" aria-labelledby="list-sync-title">
      <h2 id="list-sync-title" className={h2}>Sync with Rebrickable and Brickset</h2>
      <p className="text-sm text-fg-3">
        Keeps the sets you own and your wishlist the same here and there. Sets added on either side are added to the other (here, to the
        default collection); a set you remove, sell or part out here is removed there too, and one removed only there is put back.
        On Rebrickable that’s {LISTS.rebrickable}; on Brickset, {LISTS.brickset}.
      </p>
      {sites ? sites.map((st) => <Site key={st.service} st={st} reload={reload} />) : <p className="text-sm text-fg-3">Reading…</p>}
    </section>
  );
}
