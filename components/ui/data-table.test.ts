// Guards the TanStack Table v9 wiring (#153): the features object must still sort, page and count rows. Rendered on
// the server, so no DOM library is needed; interaction (typing in search, clicking headers) is not covered here.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DataTable, type ColumnDef } from './data-table';

type Row = { id: string; name: string; n: number };
const rows: Row[] = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, name: `Set ${String(i).padStart(2, '0')}`, n: i }));
const columns: ColumnDef<Row>[] = [
  { id: 'name', header: 'Name', accessorFn: (r) => r.name, cell: ({ row }) => row.original.name },
  { id: 'n', header: 'N', accessorFn: (r) => r.n, cell: ({ row }) => String(row.original.n) },
];
const render = (props: Partial<Parameters<typeof DataTable<Row>>[0]> = {}) =>
  renderToStaticMarkup(createElement(DataTable<Row>, { columns, data: rows, rowId: (r) => r.id, label: 'Sets', ...props }));
const names = (html: string) => [...html.matchAll(/Set \d\d/g)].map((m) => m[0]);

describe('DataTable', () => {
  it('pages rows and counts them', () => {
    const html = render({ pageSize: 20 });
    expect(names(html)).toHaveLength(20);
    expect(html).toContain('1–20 of 25');
  });

  it('shows every row when paging is off', () => {
    expect(names(render({ pageSize: 0 }))).toHaveLength(25);
  });

  it('sorts by the initial sort', () => {
    expect(names(render({ initialSort: [{ id: 'n', desc: true }], pageSize: 3 }))).toEqual(['Set 24', 'Set 23', 'Set 22']);
  });

  it('leaves rows in order when sorting is controlled', () => {
    const html = render({ sorting: [{ id: 'n', desc: true }], onSortingChange: () => {}, pageSize: 3 });
    expect(names(html)).toEqual(['Set 00', 'Set 01', 'Set 02']);
    expect(html).toContain('aria-sort="descending"');
  });

  it('shows the empty message with no rows', () => {
    expect(render({ data: [], empty: 'No sets yet.' })).toContain('No sets yet.');
  });
});
