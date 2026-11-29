import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { ChevronLeft } from 'lucide-react';
import { PageSkeleton } from '@/components/ui';
import { isSettingsPage, PAGE_INFO } from '@/lib/settings-pages';
import { SettingsContent } from '../load';

export async function generateMetadata({ params }: PageProps<'/settings/[page]'>) {
  const { page } = await params;
  return { title: isSettingsPage(page) ? `${PAGE_INFO[page].label} · Settings` : 'Settings' };
}

export default async function Page({ params }: PageProps<'/settings/[page]'>) {
  const { page } = await params;
  if (!isSettingsPage(page)) notFound();
  return (
    <>
      <Link href="/settings" className="mb-3 inline-flex items-center gap-1 text-sm text-link hover:underline lg:hidden"><ChevronLeft aria-hidden className="size-4" />Settings</Link>
      <Suspense fallback={<PageSkeleton />}>
        <SettingsContent page={page} />
      </Suspense>
    </>
  );
}
