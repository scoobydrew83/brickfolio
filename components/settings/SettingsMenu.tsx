'use client';
// The Settings pages' menu: a column beside the page on desktop, a list of pages at /settings on phones. The open page is
// Brick Yellow; About carries a dot when a newer release is out.
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronRight } from 'lucide-react';
import { PAGE_INFO, SETTINGS_PAGES } from '@/lib/settings-pages';
import { cx } from '../ui';

export function SettingsMenu({ update = false, list = false }: { update?: boolean; list?: boolean }) {
  const path = usePathname();
  const active = (p: string) => path === `/settings/${p}` || (p === 'general' && path === '/settings');
  if (list) {
    return (
      <nav aria-label="Settings pages">
        <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface ring-1 ring-line">
          {SETTINGS_PAGES.map((p) => (
            <li key={p}>
              <Link href={`/settings/${p}`} className="flex items-center gap-3 px-4 py-3 hover:bg-subtle">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 font-semibold">{PAGE_INFO[p].label}{p === 'about' && update && <span className="size-2 rounded-full bg-primary" aria-label="update available" />}</span>
                  <span className="block text-sm text-fg-3">{PAGE_INFO[p].blurb}</span>
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-fg-3" />
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    );
  }
  return (
    <nav aria-label="Settings pages" className="sticky top-20">
      <ul className="space-y-1">
        {SETTINGS_PAGES.map((p) => (
          <li key={p}>
            <Link href={`/settings/${p}`} aria-current={active(p) ? 'page' : undefined}
              className={cx('flex items-center justify-between gap-2 rounded-control px-3 py-2 text-sm', active(p) ? 'bg-primary font-semibold text-on-primary' : 'text-fg-2 hover:bg-subtle hover:text-fg')}>
              {PAGE_INFO[p].label}
              {p === 'about' && update && <span className="size-2 rounded-full bg-primary" aria-label="update available" />}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
