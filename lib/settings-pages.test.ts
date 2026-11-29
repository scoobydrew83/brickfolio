import { expect, it } from 'vitest';
import { GROUPS, REGISTRY } from './config';
import { PAGE_GROUPS, SETTINGS_PAGES } from './settings-pages';

it('puts every App settings group, and so every option, on exactly one Settings page', () => {
  const placed = SETTINGS_PAGES.flatMap((p) => PAGE_GROUPS[p]);
  expect([...placed].sort()).toEqual(GROUPS.map(([g]) => g).sort());
  expect(new Set(placed).size).toBe(placed.length);
  for (const e of REGISTRY) expect(placed).toContain(e.group);
});
