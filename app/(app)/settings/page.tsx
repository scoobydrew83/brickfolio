import { Suspense } from 'react';
import { PageSkeleton } from '@/components/ui';
import { OldAnchor } from '@/components/settings/OldAnchor';
import { SettingsMenu } from '@/components/settings/SettingsMenu';
import { getDb } from '@/lib/db';
import { cachedUpdateStatus } from '@/lib/service/updates';
import { SettingsContent, settingsAccess } from './load';

export const metadata = { title: 'Settings' };

/** /settings: on phones the list of Settings pages; on desktop the General page (the menu is beside it). People who aren't admins see their own page. */
export default function Page() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <OldAnchor />
      <Index />
    </Suspense>
  );
}

async function Index() {
  const access = await settingsAccess();
  if (!access?.admin) return <SettingsContent page="general" personal />;
  const update = (await cachedUpdateStatus(await getDb()).catch(() => null))?.updateAvailable ?? false;
  return (
    <>
      <div className="space-y-4 lg:hidden">
        <h1 className="text-3xl font-extrabold [font-stretch:110%]">Settings</h1>
        <SettingsMenu list update={update} />
      </div>
      <div className="hidden lg:block">
        <SettingsContent page="general" />
      </div>
    </>
  );
}
