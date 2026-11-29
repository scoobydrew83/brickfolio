import { beforeEach, describe, expect, it } from 'vitest';
import type { RetailSource } from '../brickset/client';
import { clearInstructionCache, forRegion, regionSetting, setInstructions } from './instructions';

const pdf = { url: 'https://www.lego.com/cdn/product-assets/product.bi.core.pdf/6362469.pdf', description: 'Book 1' };
const source = (fn: RetailSource['instructions']): RetailSource => ({ check: async () => {}, sets: async () => ({ found: [], asked: [] }), instructions: fn });
beforeEach(() => clearInstructionCache());

it('fetches once and serves the cached list for a week', async () => {
  let calls = 0;
  const src = source(async () => { calls++; return [pdf]; });
  expect(await setInstructions('10280-1', { source: src, now: 0 })).toEqual([pdf]);
  expect(await setInstructions('10280-1', { source: src, now: 6 * 86_400_000 })).toEqual([pdf]);
  expect(calls).toBe(1);
  await setInstructions('10280-1', { source: src, now: 8 * 86_400_000 });
  expect(calls).toBe(2);
});

it('shows nothing without a key, and keeps the last list when Brickset fails or is slow', async () => {
  expect(await setInstructions('10280-1', { source: null })).toEqual([]);
  expect(await setInstructions('1-1', { source: source(async () => { throw new Error('down'); }) })).toEqual([]);
  await setInstructions('2-1', { source: source(async () => [pdf]), now: 0 });
  const slow = source(() => new Promise(() => {}));
  expect(await setInstructions('2-1', { source: slow, now: 8 * 86_400_000, timeoutMs: 10 })).toEqual([pdf]);
});

describe('instructions by region', () => {
  const books = [
    { url: 'https://www.lego.com/a.pdf', description: 'BI 3004, 160/65+4 - 10280 V29 1/2' },
    { url: 'https://www.lego.com/b.pdf', description: 'BI 3004, 160/65+4 - 10280 V29 2/2' },
    { url: 'https://www.lego.com/c.pdf', description: 'BI 3004, 160/65+4 - 10280 V39 1/2' },
    { url: 'https://www.lego.com/d.pdf', description: 'BI 3004, 160/65+4 - 10280 V39 2/2' },
  ];
  it('keeps one region’s booklets and numbers them', () => {
    expect(forRegion(books, 'v39').map((b) => [b.url, b.book])).toEqual([['https://www.lego.com/c.pdf', 'Book 1 of 2'], ['https://www.lego.com/d.pdf', 'Book 2 of 2']]);
    expect(forRegion(books, 'all')).toHaveLength(4);
  });
  it('keeps them all when none are marked for the region, and leaves single booklets unnumbered', () => {
    const plain = [{ url: 'https://www.lego.com/e.pdf', description: 'Instructions' }];
    expect(forRegion(plain, 'v29')).toEqual(plain);
    expect(forRegion([{ url: 'https://www.lego.com/f.pdf', description: 'BI 3017 - 40500 V29 1/1' }], 'v29')[0].book).toBeUndefined();
  });
  it('reads the setting, defaulting to all', () => {
    expect(regionSetting({ INSTRUCTIONS_REGION: 'V39' })).toBe('v39');
    expect(regionSetting({ INSTRUCTIONS_REGION: 'fr' })).toBe('all');
    expect(regionSetting({})).toBe('all');
  });
});
