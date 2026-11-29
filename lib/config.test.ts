import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openNodeDb } from './db/node';
import type { DB } from './db/types';
import { REGISTRY, appEnv, checkValue, configInfo, refreshConfig, resetConfig, saveConfig } from './config';
import { offerMaxAgeDays } from './service/offers';
import { mcpWriteOn } from './mcp/write-tools';

let db: DB;
beforeEach(() => { db = openNodeDb(':memory:').db; resetConfig(); });
afterEach(() => { delete process.env.OFFER_MAX_AGE_DAYS; delete process.env.MCP_WRITE; resetConfig(); });

it('a saved value wins over the variable, and removing it brings the variable back', async () => {
  process.env.OFFER_MAX_AGE_DAYS = '5';
  await refreshConfig(db, true);
  expect(offerMaxAgeDays()).toBe(5);
  expect(await saveConfig(db, { OFFER_MAX_AGE_DAYS: '9' })).toEqual({ ok: true });
  expect(offerMaxAgeDays()).toBe(9);
  expect((await configInfo(db)).find((f) => f.env === 'OFFER_MAX_AGE_DAYS')).toMatchObject({ value: '9', source: 'saved' });
  await saveConfig(db, { OFFER_MAX_AGE_DAYS: '' });
  expect(offerMaxAgeDays()).toBe(5);
  expect((await configInfo(db)).find((f) => f.env === 'OFFER_MAX_AGE_DAYS')).toMatchObject({ source: 'variable' });
  delete process.env.OFFER_MAX_AGE_DAYS;
  expect((await configInfo(db)).find((f) => f.env === 'OFFER_MAX_AGE_DAYS')).toMatchObject({ value: '', source: 'default', defaultText: '3' });
});

it('switches keep the variable’s own words', async () => {
  expect(mcpWriteOn()).toBe(false);
  await saveConfig(db, { MCP_WRITE: 'on' });
  expect(mcpWriteOn()).toBe(true);
  expect(appEnv().MCP_WRITE).toBe('on');
});

it('checks values before saving anything', async () => {
  const e = (env: string) => REGISTRY.find((x) => x.env === env)!;
  expect(checkValue(e('PRICE_SWING_PCT'), '2000')).toMatchObject({ ok: false });
  expect(checkValue(e('SYNC_ALERT'), 'maybe')).toMatchObject({ ok: false });
  expect(checkValue(e('BARCODE_PROVIDERS'), 'BrickEconomy, comparethebricks')).toEqual({ ok: true, value: 'brickeconomy,comparethebricks' });
  expect(checkValue(e('BARCODE_PROVIDERS'), 'brickowl')).toMatchObject({ ok: false });
  expect(checkValue(e('ALERT_EMAIL_TO'), 'a@b.co,c@d.org')).toEqual({ ok: true, value: 'a@b.co, c@d.org' });
  expect(checkValue(e('ALERT_EMAIL_TO'), 'nope')).toMatchObject({ ok: false });
  expect(checkValue(e('APP_URL'), 'https://x.example/')).toEqual({ ok: true, value: 'https://x.example' });
  expect(checkValue(e('APP_URL'), 'javascript:alert(1)')).toMatchObject({ ok: false });
  expect(await saveConfig(db, { PRICE_SWING_PCT: '5', SYNC_ALERT: 'maybe' })).toMatchObject({ ok: false });
  expect(appEnv().PRICE_SWING_PCT).toBeUndefined(); // nothing was written
  expect(await saveConfig(db, { DATABASE_URL: 'x' })).toEqual({ ok: false, error: 'Unknown setting DATABASE_URL.' });
});

it('the code reads these settings through appEnv(), never straight from process.env', () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) { if (f !== 'node_modules') walk(p); } else if (/\.tsx?$/.test(f) && !/\.test\./.test(f)) files.push(p); } };
  walk('lib'); walk('app');
  const bad: string[] = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const { env } of REGISTRY) if (new RegExp(`process\\.env\\.${env}\\b|process\\.env\\[['"]${env}['"]\\]`).test(src)) bad.push(`${f}: ${env}`);
  }
  expect(bad).toEqual([]);
});

it('keys are saved encrypted, reach the clients, are never listed, and need SETTINGS_SECRET', async () => {
  const { settings } = await import('./db/schema');
  const { rebrickableFromEnv } = await import('./rebrickable/client');
  const { emailConfigured } = await import('./email');
  const key = crypto.randomUUID();
  delete process.env.SETTINGS_SECRET;
  expect(await saveConfig(db, { REBRICKABLE_API_KEY: key })).toMatchObject({ ok: false, error: expect.stringContaining('SETTINGS_SECRET') });
  process.env.SETTINGS_SECRET = crypto.randomUUID() + crypto.randomUUID();
  try {
    expect(rebrickableFromEnv()).toBeNull();
    expect(await saveConfig(db, { REBRICKABLE_API_KEY: key, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Brickfolio <a@b.co>', RESEND_API_KEY: crypto.randomUUID() })).toEqual({ ok: true });
    const stored = (await db.select().from(settings).all()).map((r) => r.value).join('\n');
    expect(stored).not.toContain(key);
    expect(stored).toMatch(/v1:/);
    expect(appEnv().REBRICKABLE_API_KEY).toBe(key);
    expect(rebrickableFromEnv()).not.toBeNull();
    expect(emailConfigured()).toBe(true);
    const info = (await configInfo(db)).find((f) => f.env === 'REBRICKABLE_API_KEY');
    expect(info).toMatchObject({ value: '', source: 'saved' });
    expect(JSON.stringify(await configInfo(db))).not.toContain(key);
    // Another SETTINGS_SECRET: the saved key can't be read, is ignored, and Settings says so.
    process.env.SETTINGS_SECRET = crypto.randomUUID() + crypto.randomUUID();
    await refreshConfig(db, true);
    expect(appEnv().REBRICKABLE_API_KEY).toBeUndefined();
    expect((await configInfo(db)).find((f) => f.env === 'REBRICKABLE_API_KEY')).toMatchObject({ unreadable: true });
    // Removing needs no key.
    expect(await saveConfig(db, { REBRICKABLE_API_KEY: '' })).toEqual({ ok: true });
  } finally {
    delete process.env.SETTINGS_SECRET;
  }
});
