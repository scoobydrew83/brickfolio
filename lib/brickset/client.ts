// Brickset API v3 client: original retail prices and launch/retirement dates. BrickLink stays the source of what
// sets sell for; Brickset adds what they cost new. Docs: https://brickset.com/article/52664/api-version-3-documentation
// Free key from brickset.com (Account → API key). Since API 1.10 (Nov 2026) every call counts against the key's daily
// limit (before, only getSets did), so set numbers are asked for in batches.

import { safeHttpsUrl } from '../safe-url';
import { appEnv } from '../config';

const BASE = 'https://brickset.com/api/v3.asmx';
const BATCH = 50;

export class BricksetError extends Error {}

/** Retail price by currency, from Brickset's LEGO.com regions. */
export type Retail = Partial<Record<'USD' | 'GBP' | 'CAD' | 'EUR', number>>;
export type BsSet = { setNo: string; retail: Retail; launchDate: string | null; exitDate: string | null; retired: boolean; ean?: string | null; upc?: string | null; /** Brickset's own id for the set (setID) */ bricksetId?: number | null };

export type RetailSource = {
  /** One call that throws a readable error when the key is wrong or Brickset is unreachable. */
  check(): Promise<void>;
  /**
   * Details for the sets Brickset knows, using at most `maxCalls` getSets calls. `asked` lists the numbers it got
   * an answer for (found or not), so the caller can tell unknown sets from ones it ran out of calls for.
   */
  sets(setNos: string[], opts?: { maxCalls?: number }): Promise<{ found: BsSet[]; asked: string[] }>;
  /** LEGO's building instruction PDFs for one set (getInstructions2). */
  instructions?(setNo: string): Promise<Instruction[]>;
};

/** One building instructions PDF: a lego.com (or brickset.com) https link and Brickset's description of it. */
export type Instruction = { url: string; description: string; /** "Book 1 of 2", when Brickset numbers the booklets. */ book?: string };

const REGIONS = { US: 'USD', UK: 'GBP', CA: 'CAD', DE: 'EUR' } as const;
type Region = { retailPrice?: number | null; dateFirstAvailable?: string | null; dateLastAvailable?: string | null };
export type ApiSet = {
  setID?: number; number: string; numberVariant?: number; availability?: string | null;
  launchDate?: string | null; exitDate?: string | null;
  LEGOCom?: Partial<Record<keyof typeof REGIONS, Region>>;
  barcode?: { EAN?: string | null; UPC?: string | null } | null; // the box's barcodes, saved for the scanner
};
type ApiReply = { status: string; message?: string; sets?: ApiSet[]; instructions?: { URL?: string | null; description?: string | null }[] };

/** Only https links to LEGO's or Brickset's own servers are shown. */
export function instructionLinks(list: ApiReply['instructions']): Instruction[] {
  const out: Instruction[] = [];
  for (const i of list ?? []) {
    const url = safeHttpsUrl(i.URL);
    if (!url) continue;
    const host = new URL(url).hostname.toLowerCase();
    if (!/(^|\.)(lego\.com|brickset\.com)$/.test(host) || out.some((o) => o.url === url)) continue;
    out.push({ url, description: (i.description ?? '').trim().slice(0, 200) || 'Instructions' });
  }
  return out;
}

/** A barcode as Brickset sent it, digits only, or null. Checked properly when saved (lib/barcode/gtin.ts). */
const code = (v?: string | null) => (v && /^\d{8,14}$/.test(v.trim()) ? v.trim() : null);
const day = (v?: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** Maps one Brickset set to what Brickfolio keeps. `today` is YYYY-MM-DD. */
export function toBsSet(s: ApiSet, today = new Date().toISOString().slice(0, 10)): BsSet {
  const retail: Retail = {};
  let lastAvailable: string | null = null;
  for (const [region, currency] of Object.entries(REGIONS) as [keyof typeof REGIONS, keyof Retail][]) {
    const r = s.LEGOCom?.[region];
    if (r?.retailPrice) retail[currency] = r.retailPrice;
    const last = day(r?.dateLastAvailable);
    if (last && (!lastAvailable || last > lastAvailable)) lastAvailable = last;
  }
  const exitDate = day(s.exitDate) ?? lastAvailable;
  return {
    setNo: `${s.number}-${s.numberVariant ?? 1}`,
    retail,
    launchDate: day(s.launchDate),
    exitDate,
    retired: /retired/i.test(s.availability ?? '') || (!!exitDate && exitDate < today),
    ean: code(s.barcode?.EAN),
    upc: code(s.barcode?.UPC),
    bricksetId: Number.isInteger(s.setID) && s.setID! > 0 ? s.setID! : null,
  };
}

export function createBrickset(key: string, fetchImpl: typeof fetch = fetch): RetailSource {
  let lists: boolean | undefined; // whether getSets accepts several set numbers at once; learned on first use
  async function call(method: string, query: Record<string, string>): Promise<ApiReply> {
    const url = `${BASE}/${method}?${new URLSearchParams({ apiKey: key, ...query })}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      const why = e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e);
      throw new BricksetError(`Couldn't reach brickset.com from the server (${why}). Check the server's internet access and DNS.`);
    }
    if (!res.ok) throw new BricksetError(`Brickset answered ${res.status} ${res.statusText}`.trim());
    const body = (await res.json().catch(() => null)) as ApiReply | null;
    if (!body) throw new BricksetError('Brickset sent a reply that is not JSON.');
    if (body.status !== 'success') throw new BricksetError(`Brickset: ${body.message || 'request failed'}`);
    return body;
  }
  async function getSets(numbers: string[]): Promise<BsSet[]> {
    const reply = await call('getSets', { userHash: '', params: JSON.stringify({ setNumber: numbers.join(','), pageSize: 500, extendedData: 0 }) });
    return (reply.sets ?? []).map((s) => toBsSet(s));
  }
  return {
    async check() {
      await call('checkKey', {});
    },
    async instructions(setNo) {
      return instructionLinks((await call('getInstructions2', { setNumber: setNo })).instructions);
    },
    async sets(setNos, opts = {}) {
      let calls = opts.maxCalls ?? Infinity;
      const found: BsSet[] = [];
      const asked: string[] = [];
      const one = async (n: string) => { calls--; found.push(...(await getSets([n]))); asked.push(n); };
      for (let i = 0; i < setNos.length && calls > 0; i += BATCH) {
        const batch = setNos.slice(i, i + BATCH);
        if (lists === false || batch.length === 1) {
          for (const n of batch) if (calls > 0) await one(n);
          continue;
        }
        calls--;
        const got = await getSets(batch);
        if (got.length || lists === true) {
          lists = true;
          found.push(...got);
          asked.push(...batch);
          continue;
        }
        // Nothing matched: either none of these are on Brickset, or it doesn't take a list. Ask for one to find out.
        if (calls <= 0) break;
        const before = found.length;
        await one(batch[0]);
        if (found.length > before) {
          lists = false; // single numbers work and lists don't: go one at a time from here
          for (const n of batch.slice(1)) if (calls > 0) await one(n);
        } else {
          asked.push(...batch.slice(1)); // the list answer was right: none of them are known
        }
      }
      return { found, asked };
    },
  };
}

/** Client from BRICKSET_API_KEY, or null when it isn't set (the feature is optional). */
export function bricksetFromEnv(): RetailSource | null {
  const key = appEnv().BRICKSET_API_KEY;
  return key ? createBrickset(key) : null;
}
