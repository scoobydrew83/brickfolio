import { Suspense } from 'react';
import { SettingsMenu } from '@/components/settings/SettingsMenu';
import { getDb } from '@/lib/db';
import { cachedUpdateStatus } from '@/lib/service/updates';
import { settingsAccess } from './load';

/** Settings: the pages' menu beside the page on desktop (admins only); phones get the menu at /settings. */
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-5xl lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-10">
      <aside className="hidden lg:block">
        <Suspense fallback={null}><Menu /></Suspense>
      </aside>
      <div className="min-w-0 max-w-3xl">{children}</div>
    </div>
  );
}

async function Menu() {
  const access = await settingsAccess();
  if (!access?.admin) return null;
  const update = (await cachedUpdateStatus(await getDb()).catch(() => null))?.updateAvailable ?? false;
  return <SettingsMenu update={update} />;
}
