// The build_sources migration (0042) on a database from before it: each build's set is copied in, and nothing is rebuilt.
import { afterEach, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { openNodeDb } from './node';
import * as schema from './schema';

vi.mock('server-only', () => ({}));

const BEFORE = '0041_collection_sync';
let dir = '';
afterEach(() => { vi.unstubAllEnvs(); if (dir) rmSync(dir, { recursive: true, force: true }); });

function oldMigrations(last: string): string {
  dir = mkdtempSync(join(tmpdir(), 'brickfolio-mig-build-sources-'));
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
  const keep = journal.entries.slice(0, journal.entries.findIndex((e: { tag: string }) => e.tag === last) + 1);
  for (const f of readdirSync('drizzle')) if (keep.some((e: { tag: string }) => f === `${e.tag}.sql`)) cpSync(join('drizzle', f), join(dir, f));
  cpSync('drizzle/meta', join(dir, 'meta'), { recursive: true });
  writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: keep }));
  return dir;
}

it('copies each alternate build’s set into build_sources without rebuilding a table', () => {
  const sql = readFileSync('drizzle/0042_build_sources.sql', 'utf8');
  expect(sql).not.toMatch(/__new_|DROP TABLE/i);
  vi.stubEnv('MIGRATIONS_DIR', oldMigrations(BEFORE));
  const { sqlite } = openNodeDb(':memory:');
  sqlite.prepare("INSERT INTO builds (moc_no, name, source_set_no, kind) VALUES ('MOC-1', 'Cart', '31120-1', 'alternate'), ('MOC-2', 'Mine', '', 'custom')").run();
  migrate(drizzle(sqlite, { schema }), { migrationsFolder: './drizzle' });
  expect(sqlite.prepare('SELECT moc_no, set_no FROM build_sources').all()).toEqual([{ moc_no: 'MOC-1', set_no: '31120-1' }]);
  expect(sqlite.prepare('SELECT count(*) AS n FROM builds').get()).toEqual({ n: 2 });
});
