// Building instruction PDFs for a set's page, from Brickset (getInstructions2; since Brickset API 1.10 it counts
// against the key's daily limit like every call). Kept in memory per server for a week (an hour after a failure), so
// opening a set page again costs nothing. Without BRICKSET_API_KEY, or when Brickset is slow or down, the page shows none.
//
// LEGO prints the same booklets for two regions: V29 (North America) and V39 (Europe and the rest of the world).
// INSTRUCTIONS_REGION (App settings → Brickset) shows one region's copies; the PDFs have no text, so this isn't a language.
import { bricksetFromEnv, type Instruction, type RetailSource } from '../brickset/client';
import { appEnv } from '../config';

export type Region = 'all' | 'v29' | 'v39';
export const regionSetting = (env = appEnv()): Region => {
  const v = env.INSTRUCTIONS_REGION?.trim().toLowerCase();
  return v === 'v29' || v === 'v39' ? v : 'all';
};

/**
 * One region's booklets ("… V39 1/2"), each labelled "Book 1 of 2" when Brickset numbers them. When none are marked
 * for that region, every booklet is kept, so a set never loses its instructions to the setting.
 */
export function forRegion(list: Instruction[], region: Region): Instruction[] {
  const ver = (i: Instruction) => /\bV(29|39)\b/i.exec(i.description)?.[1];
  const mine = region === 'all' ? list : list.filter((i) => ver(i) === region.slice(1));
  return (mine.length ? mine : list).map((i) => {
    const book = /(\d+)\s*\/\s*(\d+)\s*$/.exec(i.description);
    return book && Number(book[2]) > 1 && Number(book[1]) <= Number(book[2]) ? { ...i, book: `Book ${book[1]} of ${book[2]}` } : i;
  });
}

const WEEK = 7 * 86_400_000;
const HOUR = 3_600_000;
const cache = new Map<string, { at: number; ttl: number; list: Instruction[] }>();

/** The set's instruction PDFs, or [] (never throws). Waits at most `timeoutMs` so a slow Brickset can't hold the page. */
export async function setInstructions(setNo: string, opts: { source?: RetailSource | null; timeoutMs?: number; now?: number; region?: Region } = {}): Promise<Instruction[]> {
  return forRegion(await fetched(setNo, opts), opts.region ?? regionSetting());
}

async function fetched(setNo: string, opts: { source?: RetailSource | null; timeoutMs?: number; now?: number }): Promise<Instruction[]> {
  const src = opts.source === undefined ? bricksetFromEnv() : opts.source;
  if (!src?.instructions) return [];
  const now = opts.now ?? Date.now();
  const hit = cache.get(setNo);
  if (hit && now - hit.at < hit.ttl) return hit.list;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const list = await Promise.race([
      src.instructions(setNo),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), opts.timeoutMs ?? 4000); }),
    ]);
    cache.set(setNo, { at: now, ttl: WEEK, list });
    return list;
  } catch {
    cache.set(setNo, { at: now, ttl: HOUR, list: hit?.list ?? [] });
    return hit?.list ?? [];
  } finally {
    clearTimeout(timer);
  }
}

/** For tests. */
export const clearInstructionCache = () => cache.clear();
