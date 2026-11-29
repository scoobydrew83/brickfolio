import { expect, it } from 'vitest';
import { SecretBoxError, open, seal, settingsSecret } from './secret-box';

it('seals and opens with the same key, with a fresh IV each time', async () => {
  const key = crypto.randomUUID() + crypto.randomUUID(), value = crypto.randomUUID();
  const a = await seal(value, key), b = await seal(value, key);
  expect(a).toMatch(/^v1:[^:]+:[^:]+$/);
  expect(a).not.toBe(b);
  expect(a).not.toContain(value);
  expect(await open(a, key)).toBe(value);
});

it('refuses another key, a tampered value, and plain text', async () => {
  const key = crypto.randomUUID() + crypto.randomUUID();
  const sealed = await seal('x', key);
  await expect(open(sealed, crypto.randomUUID() + crypto.randomUUID())).rejects.toBeInstanceOf(SecretBoxError);
  await expect(open(sealed.slice(0, -4) + 'AAAA', key)).rejects.toBeInstanceOf(SecretBoxError);
  await expect(open('plain', key)).rejects.toBeInstanceOf(SecretBoxError);
});

it('needs SETTINGS_SECRET of 32 or more characters', () => {
  expect(settingsSecret({})).toBeNull();
  expect(settingsSecret({ SETTINGS_SECRET: 'short' })).toBeNull();
  const k = crypto.randomUUID();
  expect(settingsSecret({ SETTINGS_SECRET: k })).toBe(k);
});
