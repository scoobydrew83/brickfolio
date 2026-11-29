// Loads what one Settings page shows, for admins; people who aren't admins get their own page (Personal) at /settings.
import { headers } from 'next/headers';
import { connection } from 'next/server';
import Settings from '@/components/Settings';
import PersonalSettings from '@/components/settings/Personal';
import { authMode } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { communityStatus } from '@/lib/barcode/community';
import { barcodeStats } from '@/lib/barcode/resolve';
import { emailConfigured } from '@/lib/email';
import { libraryStatus } from '@/lib/ldraw/download';
import { rebrickableRun } from '@/lib/rebrickable/run';
import { alertsFromEnv } from '@/lib/service/alerts';
import { rebrickableStats } from '@/lib/service/catalog';
import { collectionCounts, listCollections } from '@/lib/service/collections';
import { listInvites } from '@/lib/service/invitations';
import { adminList, listPeople, membersOf, type Access } from '@/lib/service/permissions';
import { primarySource, sourceLabel, valueSources } from '@/lib/service/prices';
import { retailStats } from '@/lib/service/retail';
import { getCurrency, listLocations } from '@/lib/service/sets';
import { listShareLinks } from '@/lib/service/share';
import { listTokens } from '@/lib/service/tokens';
import { cachedUpdateStatus } from '@/lib/service/updates';
import { barcodeCaps, bricklink, brickset, currentAccess, currentUser, rebrickable } from '@/lib/session';
import type { SettingsPage } from '@/lib/settings-pages';

/** Pending invitations for People (#90 phase 2), only with AUTH_MODE=better-auth. */
async function invitations(db: Awaited<ReturnType<typeof getDb>>, access: Access) {
  if (authMode() !== 'better-auth') return undefined;
  const h = await headers();
  const host = (h.get('x-forwarded-host') ?? h.get('host') ?? '').split(',')[0].trim();
  const base = process.env.BETTER_AUTH_URL || (host ? `${(h.get('x-forwarded-proto') ?? 'https').split(',')[0].trim()}://${host}` : '');
  return { list: await listInvites(db, access, base), mail: emailConfigured() };
}

/** Whether the person is an admin (null when not signed in), for the layout's menu. */
export async function settingsAccess(): Promise<Access | null> {
  await connection();
  return currentAccess();
}

/** One Settings page. `personal`: show the non-admin page instead of "admins only" (only at /settings). */
export async function SettingsContent({ page, personal = false }: { page: SettingsPage; personal?: boolean }) {
  await connection();
  const user = await currentUser();
  const access = await currentAccess();
  if (!user || !access) return <p className="py-24 text-center text-fg-3">Not signed in.</p>;
  const db = await getDb();
  if (!access.admin) {
    if (!personal) return <p className="py-24 text-center text-fg-3">Only admins can change these settings.</p>;
    // Someone who isn't an admin (#50): their collections and roles, what they own, and their own tokens.
    const counts = await collectionCounts(db);
    const all = (await listCollections(db)).map((c) => ({ id: c.id, name: c.name, ...(counts.get(c.id) ?? { copies: 0, minifigs: 0 }) }));
    const mine = all.filter((c) => access.roles.has(c.id)).map((c) => ({ ...c, role: access.roles.get(c.id)! }));
    const owned = mine.filter((c) => c.role === 'owner');
    const [members, shares, tokens] = await Promise.all([membersOf(db, owned.map((c) => c.id)), listShareLinks(db), listTokens(db, access.login)]);
    return <PersonalSettings me={access.login} mine={mine} owned={owned} members={members} shares={shares.filter((l) => l.collectionId != null && owned.some((c) => c.id === l.collectionId))} tokens={tokens} invitations={await invitations(db, access)} />;
  }
  const want = (...p: SettingsPage[]) => p.includes(page);
  const [locations, currency, tokens, shares, source, sources, counts, cols] = await Promise.all([listLocations(db), getCurrency(db), listTokens(db), listShareLinks(db), primarySource(db), valueSources(db), collectionCounts(db), listCollections(db)]);
  const collections = cols.map((c) => ({ id: c.id, name: c.name, ...(counts.get(c.id) ?? { copies: 0, minifigs: 0 }) }));
  const valueSource = { current: source, options: sources.map((s): [string, string] => [s, sourceLabel(s)]) };
  return (
    <Settings
      page={page}
      invitations={want('people') ? await invitations(db, access) : undefined}
      people={want('people') ? await listPeople(db) : []}
      me={access.login}
      envAdmins={adminList().length > 0 || authMode() === 'better-auth'}
      passwords={!!process.env.BETTER_AUTH_SECRET}
      collections={collections}
      version={want('about') ? await cachedUpdateStatus(db) : undefined}
      locations={locations} currency={currency} valueSource={valueSource} tokens={tokens} shares={shares}
      user={user.user} authMode={authMode()} priced={!!bricklink()} alerts={!!alertsFromEnv()}
      rebrickable={want('services', 'about') ? { key: !!rebrickable(), stats: await rebrickableStats(db), run: rebrickableRun() } : undefined}
      brickset={want('services', 'about') ? { key: !!brickset(), stats: await retailStats(db) } : undefined}
      ldraw={want('services') ? await libraryStatus() : undefined}
      barcodes={want('services') ? { caps: barcodeCaps(), saved: await barcodeStats(db), community: await communityStatus(db) } : undefined}
    />
  );
}
