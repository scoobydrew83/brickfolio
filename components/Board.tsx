'use client';
import Link from 'next/link';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ClipboardList, LayoutGrid, Plus, RefreshCw, Rows3, ScanBarcode } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { addSet, editSet, quickAddList, relookupSet, reload, removeSet, runSync, selectCollection, type Result } from '@/app/actions';
import type { SyncStatus } from '@/lib/service/sets';
import { dailyHistory, FACETS, filterSets, groupTotals, isSortKey, sortDir, SORT_KEYS, SORT_LABEL, STATUSES, STATUS_LABEL, totals, type Facet, type Filters, type HistoryRow, type SetRow } from '@/lib/sets';
import { availability, collectionGain, retirement } from '@/lib/retail';
import { SetCard } from './board/SetCard';
import { PartsDialog } from './board/PartsDialog';
import { SetForm } from './board/SetForm';
import { QuickAdd } from './board/QuickAdd';
import { SetTable } from './board/SetTable';
import { ValueChart } from './board/ValueChart';
import { FilterPanel, type FilterGroup } from './board/FilterPanel';
import { moneyIn } from './board/ui';
import { Banner, Button, EmptyState, IconButton, SearchInput, Segmented, Select, Tip, buttonClass, toast } from './ui';
import { PageHeader } from './shell/PageHeader';
import { CollectionTabs } from './shell/CollectionTabs';

// Filters and view live in the URL, so a reload or a shared link keeps them. Defaults are left out of the URL.
// `dir` is blank for a sort's natural direction (Est. Value high to low, Name A to Z) and only set to reverse it.
// A facet with several values repeats its parameter (?theme=Harry+Potter&theme=LEGO+Ideas), so older one-value links work.
const DEFAULTS = { q: '', sort: 'setNo', dir: '', view: 'cards' } as const;
const FACET_LABEL: Record<Facet, string> = { location: 'Location', condition: 'Condition', theme: 'Theme', availability: 'Availability', status: 'Status' };
const noFacets = Object.fromEntries(FACETS.map((k) => [k, []])) as unknown as Record<Facet, string[]>;
type View = 'cards' | 'table';
const noop = () => () => {};

/** `collections` (#49): with two or more and All selected, a Collection row shows each one's totals and switches to it. */
type Props = { sets: SetRow[]; history: HistoryRow[]; sync: SyncStatus; locations: string[]; currency: string; readAt: string; priced: boolean; collections?: { id: number; name: string }[]; collection?: number | 'all'; writable?: 'all' | number[] };

export default function Board({ sets, history, sync, locations, currency, readAt, priced, collections = [], collection = 'all', writable = 'all' }: Props) {
  // #50: what the viewer can change. Adding needs a collection they can add to; editing a set, every copy's collection.
  const canAdd = writable === 'all' || writable.length > 0;
  const canEdit = (s: SetRow) => writable === 'all' || s.copies.every((c) => writable.includes(c.collectionId ?? 1));
  const router = useRouter();
  const params = useSearchParams();
  const [filters, setFilters] = useState<Filters>(() => {
    const sort = params.get('sort');
    const dir = params.get('dir');
    const facets = Object.fromEntries(FACETS.map((k) => [k, [...new Set(params.getAll(k).filter(Boolean))]]));
    return { q: params.get('q') ?? '', ...facets, sort: isSortKey(sort) ? sort : 'setNo', dir: dir === 'asc' || dir === 'desc' ? dir : '' };
  });
  const [view, setView] = useState<View>(() => (params.get('view') === 'table' ? 'table' : 'cards'));
  const [editing, setEditing] = useState<SetRow | 'new' | null>(null);
  const [partsOf, setPartsOf] = useState<SetRow | null>(null);
  const [pasting, setPasting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [dupe, setDupe] = useState<{ form: Record<string, unknown>; name: string; qty: number } | null>(null);
  const [pending, startTransition] = useTransition();
  const dupeForm = useRef<Record<string, unknown>>({});
  // `?add=set` / `?add=list` (the command palette's Add set and Paste a list, #107) opens that form once.
  const add = params.get('add');
  const [addSeen, setAddSeen] = useState<string | null>(null);
  if (add !== addSeen) {
    setAddSeen(add);
    if (canAdd && add === 'set') setEditing('new');
    if (canAdd && add === 'list') setPasting(true);
  }
  useEffect(() => {
    if (!add) return;
    const p = new URLSearchParams(window.location.search);
    p.delete('add');
    window.history.replaceState(null, '', p.size ? `?${p}` : window.location.pathname);
  }, [add]);

  const money = useMemo(() => moneyIn(currency), [currency]);
  const shown = useMemo(() => filterSets(sets, filters), [sets, filters]);
  const all = useMemo(() => totals(sets), [sets]);
  const view_ = useMemo(() => totals(shown), [shown]);
  // Change since the first saved day, for the one-line value on phones (the chart shows it on wider screens).
  const trend = useMemo(() => {
    const d = dailyHistory(history);
    return d.length > 1 ? { change: d[d.length - 1].estValue - d[0].estValue, since: d[0].date } : null;
  }, [history]);
  const syncing = !!sync?.running;
  // The server renders in the container's timezone (UTC); only format times once in the browser.
  const inBrowser = useSyncExternalStore(noop, () => true, () => false);

  useEffect(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, view })) {
      if (Array.isArray(v)) for (const x of v) p.append(k, x);
      else if (v !== undefined && v !== DEFAULTS[k as keyof typeof DEFAULTS]) p.set(k, v);
    }
    window.history.replaceState(null, '', p.size ? `?${p}` : window.location.pathname);
  }, [filters, view]);

  // While a sync runs, pull fresh data every few seconds so progress and prices update.
  useEffect(() => {
    if (!syncing) return;
    const t = setInterval(() => startTransition(() => reload()), 3000);
    return () => clearInterval(t);
  }, [syncing]);

  const closeForm = () => { setEditing(null); setDupe(null); };
  const act = (fn: () => Promise<Result>, okText: string, after?: () => void) =>
    startTransition(async () => {
      const r = await fn();
      if (!r.ok && r.existing && editing === 'new') return setDupe({ form: dupeForm.current, ...r.existing }); // already in stock: ask
      if (!r.ok) return setMessage({ kind: 'error', text: r.error });
      setMessage(null);
      toast.success(okText);
      after?.();
    });

  const set = (k: keyof Filters) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setFilters({ ...filters, [k]: e.target.value });
  const toggle = (k: Facet, v: string) => { const on = filters[k] ?? []; setFilters({ ...filters, [k]: on.includes(v) ? on.filter((x) => x !== v) : [...on, v] }); };
  const clearFilters = () => setFilters({ ...filters, ...noFacets });
  const statusCounts = useMemo(() => STATUSES.map((st) => ({ status: st, n: sets.reduce((t, s) => t + s.copies.filter((c) => c.status === st).length, 0) })).filter((x) => x.n), [sets]);
  const themed = sets.some((s) => s.theme);
  const dated = sets.some((s) => availability(s));
  const gain = useMemo(() => collectionGain(sets, currency), [sets, currency]);
  const retiring = useMemo(() => sets.filter((s) => retirement(s)?.kind === 'retiring').length, [sets]);
  const remove = (s: SetRow) => act(() => removeSet(s.setNo), s.copies.length > 1 ? `Removed one ${s.name}. ${Math.max(0, s.qty - 1)} left.` : `Removed ${s.name}.`);
  const retry = (s: SetRow) => act(() => relookupSet(s.setNo), `Lookup worked for ${s.name}.`);
  const rowProps = { onEdit: setEditing, onParts: setPartsOf, onRemove: remove, onRetry: retry, pending, money, currency, canEdit };
  // One sort for both views (#106): the Sort select and its direction button here, and the table's column headers.
  const dir = sortDir(filters.sort, filters.dir);
  const reverse = () => { const d = dir === 'desc' ? 'asc' : 'desc'; setFilters({ ...filters, dir: d === sortDir(filters.sort) ? '' : d }); };

  const filterGroups = useMemo<FilterGroup[]>(() => {
    const detail = (count: number, estValue?: number) => <> · <span className="tabular-nums">{count}</span>{estValue !== undefined && <> · <span className="tabular-nums">{money(estValue)}</span></>}</>;
    const groups: FilterGroup[] = [];
    if (collections.length > 1 && collection === 'all') {
      groups.push({
        key: 'collection', label: 'Collection',
        options: groupTotals(sets, 'collection', new Map(collections.map((c) => [c.id, c.name]))).map((g) => ({ value: g.label, label: g.label, detail: detail(g.count, g.estValue) })),
        onPick: (name) => { const c = collections.find((x) => x.name === name); if (c) void selectCollection(c.id).then(() => router.refresh()); },
      });
    }
    for (const k of ['location', 'condition', ...(themed ? ['theme'] as const : []), ...(dated ? ['availability'] as const : [])] as const) {
      groups.push({ key: k, label: FACET_LABEL[k], options: groupTotals(sets, k).filter((g) => k !== 'availability' || g.label !== '(none)').map((g) => ({ value: g.label, label: g.label, detail: detail(g.count, g.estValue) })) });
    }
    if (statusCounts.length > 1) groups.push({ key: 'status', label: FACET_LABEL.status, options: statusCounts.map((x) => ({ value: x.status, label: STATUS_LABEL[x.status], detail: detail(x.n) })) });
    return groups;
  }, [sets, collections, collection, themed, dated, statusCounts, money, router]);

  return (
    <div className="space-y-6">
      <CollectionTabs />
      <PageHeader
        title="Sets"
        badge={<span className="text-sm text-fg-3 tabular-nums">{all.count} sets · {all.copies} copies{all.partedOut ? ` · parted out: ${all.partedOut}` : ''}{all.sold ? ` · sold: ${all.sold}` : ''}</span>}
        actions={
          <span className="flex flex-wrap items-center gap-2">
            {priced && (
              <Button icon={RefreshCw} loading={syncing} disabled={pending} onClick={() => act(runSync, 'Sync started. Prices update as it goes.')}>
                {syncing ? `Syncing… ${sync.processed}/${sync.total}` : 'Sync BrickLink'}
              </Button>
            )}
            {canAdd && <Link href="/scan" className={buttonClass()}><ScanBarcode aria-hidden className="size-4" />Scan</Link>}
            {canAdd && <Button icon={ClipboardList} onClick={() => setPasting(true)}>Paste a list</Button>}
            {canAdd && <Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>Add set</Button>}
          </span>
        }
      >
        <p>
          {priced ? 'Prices from BrickLink sold history. ' : ''}
          {themed && 'Themes and minifigs from Rebrickable. '}
          {dated && 'Retail prices and retirement dates from Brickset. '}
          Read {inBrowser ? new Date(readAt).toLocaleTimeString() : '…'}
          {sync && !syncing && sync.finishedAt && inBrowser && <> · Last sync {new Date(sync.finishedAt).toLocaleString()}{sync.errors ? ` (${sync.errors} errors)` : ''}</>}.
        </p>
        {sync && !syncing && sync.message && <p className="mt-1 text-danger">Last sync: {sync.message}</p>}
      </PageHeader>

      {message && <Banner kind={message.kind} onDismiss={() => setMessage(null)}>{message.text}</Banner>}
      {all.errors > 0 && <Banner kind="error">{all.errors} set{all.errors === 1 ? '' : 's'} could not be found on BrickLink. Use Retry lookup on the card, or in the ⋯ menu in the table.</Banner>}
      {retiring > 0 && (
        <p role="status" className="rounded-control bg-warn-soft px-4 py-3 text-sm text-warn">
          {retiring} of your sets {retiring === 1 ? 'is' : 'are'} expected to retire within six months (Brickset). <Link href="/radar" className="font-semibold underline">See the Retirement Radar</Link>
        </p>
      )}

      {/* Phones: one line, so search is reachable without scrolling. */}
      <p className="flex flex-wrap items-baseline gap-x-2 sm:hidden">
        <span className="text-sm text-fg-3">Est. Value</span>
        <span className="text-2xl font-extrabold tracking-tight tabular-nums [font-stretch:112%]">{money(all.estValue)}</span>
        {trend && (
          <span className="text-sm text-fg-3">
            <b className={trend.change >= 0 ? 'text-ok' : 'text-danger'}>{trend.change >= 0 ? '+' : '−'}{money(Math.abs(trend.change))}</b> since {trend.since}
          </span>
        )}
        {gain && <RetailGainLine gain={gain} money={money} className="basis-full text-sm" />}
      </p>
      <section aria-label="Collection value" className="hidden gap-8 sm:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
        <div>
          <p className="text-sm text-fg-3">Est. Value</p>
          <p className="text-6xl font-extrabold leading-none tracking-tight tabular-nums [font-stretch:115%]">{money(all.estValue)}</p>
          <p className="mt-3 max-w-sm text-sm text-fg-3">
            {priced
              ? 'BrickLink average sold price for each set’s condition, less missing pieces.'
              : 'From the BrickLink sold prices stored at the last sync, less missing pieces. Add BrickLink keys to keep them current.'}
          </p>
          {gain && <RetailGainLine gain={gain} money={money} className="mt-2 max-w-sm text-sm" />}
          {all.gain !== null && (
            <p className="mt-1 max-w-sm text-sm text-fg-3">
              Cost basis {money(all.costBasis)} · <b className={all.gain >= 0 ? 'text-ok' : 'text-danger'}>{all.gain >= 0 ? '+' : '−'}{money(Math.abs(all.gain))}</b> on the copies with a price paid and a value
            </p>
          )}
          {all.realised !== null && (
            <p className="mt-1 max-w-sm text-sm text-fg-3">
              Sold {all.sold} cop{all.sold === 1 ? 'y' : 'ies'} for {money(all.saleTotal)} after fees · <b className={all.realised >= 0 ? 'text-ok' : 'text-danger'}>{all.realised >= 0 ? '+' : '−'}{money(Math.abs(all.realised))}</b> realised
            </p>
          )}
        </div>
        <ValueChart history={history} money={money} />
      </section>

      <div className="flex flex-wrap gap-3">
        <SearchInput value={filters.q} onChange={set('q')} placeholder="Search name, set #, theme, location…" aria-label="Search sets" />
        <span className="flex items-center gap-1">
          <Select label="Sort" value={filters.sort} onChange={(e) => setFilters({ ...filters, sort: e.target.value as Filters['sort'], dir: '' })} options={SORT_KEYS.map((k) => [k, SORT_LABEL[k]])} />
          <IconButton icon={dir === 'desc' ? ArrowDownWideNarrow : ArrowUpNarrowWide} label={dir === 'desc' ? 'Descending: reverse the order' : 'Ascending: reverse the order'} onClick={reverse} />
        </span>
        <Segmented label="View" value={view} onChange={setView} options={[{ value: 'cards', label: 'Cards', icon: LayoutGrid }, { value: 'table', label: 'Table', icon: Rows3 }]} />
      </div>

      <FilterPanel groups={filterGroups} selected={filters} onToggle={toggle} onClear={clearFilters} shown={shown.length} />
      {shown.length < all.count && (
        <p className="text-sm text-fg-3">
          Showing <b className="text-fg">{shown.length}</b> of {all.count} sets · <b className="text-fg tabular-nums">{money(view_.estValue)}</b>
        </p>
      )}

      {filters.location?.length === 1 && filters.location[0] === 'Sell' && (
        <section className="rounded-card border border-warn-ring bg-warn-soft p-4 text-sm text-warn">
          <p className="font-semibold">Sell list: {view_.count} sets, {view_.copies} copies</p>
          <dl className="mt-2 grid grid-cols-2 gap-2 tabular-nums sm:grid-cols-4">
            <div><dt className="text-xs text-warn">At min sold</dt><dd className="font-semibold">{money(view_.minSold)}</dd></div>
            <div><dt className="text-xs text-warn">At avg sold</dt><dd className="font-semibold">{money(view_.avgSold)}</dd></div>
            <div><dt className="text-xs text-warn">At max sold</dt><dd className="font-semibold">{money(view_.maxSold)}</dd></div>
            <div><dt className="text-xs text-warn">Est. Value</dt><dd className="font-semibold">{money(view_.estValue)}</dd></div>
          </dl>
          <p className="mt-2 text-xs text-warn">Min/avg/max are full-set sold prices and ignore Missing %; Est. Value includes it.</p>
        </section>
      )}

      {sets.length === 0 && (
        <EmptyState title="Start your collection" action={<Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>Add your first set</Button>}>
          <ol className="mt-1 space-y-1 text-left">
            <li className={priced ? 'text-ok' : ''}>1. {priced ? 'BrickLink keys are set.' : 'Add BrickLink API keys to the server env (see docs/install.md) so prices fill in.'}</li>
            <li>2. Add a set, or import a CSV in <Link href="/settings/data" className="text-link underline">Settings → Import and export</Link>.</li>
            <li>3. Run <b>Sync BrickLink</b> to price everything. It also runs daily.</li>
          </ol>
        </EmptyState>
      )}

      {view === 'cards' ? (
        <section className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {shown.map((s) => <SetCard key={s.id} s={s} {...rowProps} />)}
        </section>
      ) : (
        <SetTable sets={shown} {...rowProps} sort={filters.sort} dir={filters.dir ?? ''} onSort={(next) => setFilters({ ...filters, ...next })} />
      )}

      {partsOf && <PartsDialog set={partsOf} priced={priced} onClose={() => { setPartsOf(null); startTransition(() => reload()); }} />}

      {pasting && (
        <QuickAdd
          locations={locations}
          pending={pending}
          onClose={() => setPasting(false)}
          onSubmit={(text, location, condition) => startTransition(async () => {
            const r = await quickAddList(text, location, condition);
            setMessage(r.ok ? { kind: 'ok', text: r.message ?? 'Added.' } : { kind: 'error', text: r.error });
            if (r.ok) setPasting(false);
          })}
        />
      )}

      {editing && (
        <SetForm
          set={editing === 'new' ? null : editing}
          locations={[...new Set([...locations, ...sets.flatMap((x) => x.copies.map((c) => c.location)).filter((l): l is string => !!l)])]}
          pending={pending}
          dupe={dupe}
          money={money}
          currency={currency}
          onClose={closeForm}
          onAddAnother={() => dupe && act(() => addSet(dupe.form, true), `Added another. You now have ${dupe.qty + 1} of ${dupe.name}.`, closeForm)}
          onSubmit={(form) => {
            if (editing !== 'new') return act(() => editSet(form), 'Saved.', closeForm);
            dupeForm.current = form;
            act(() => addSet(form), 'Added.', closeForm);
          }}
        />
      )}
    </div>
  );
}

/** "Up 23% on retail across 18 sets": the collection against original retail prices from Brickset. */
function RetailGainLine({ gain, money, className }: { gain: { sets: number; retail: number; value: number; gainPct: number }; money: (v: unknown) => string; className?: string }) {
  const up = gain.gainPct >= 0;
  return (
    <Tip label={`Retail ${money(gain.retail)} → now ${money(gain.value)} (Brickset retail prices, BrickLink values)`}>
    <span className={className}>
      <b className={up ? 'text-ok' : 'text-danger'}>{up ? 'Up' : 'Down'} {Math.abs(gain.gainPct)}%</b>
      <span className="text-fg-3"> on retail across {gain.sets} set{gain.sets === 1 ? '' : 's'} with a known retail price</span>
    </span>
    </Tip>
  );
}
