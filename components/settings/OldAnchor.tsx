'use client';
// Links to the old one-page Settings (/settings#barcodes) still land on the right page.
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { OLD_ANCHORS } from '@/lib/settings-pages';

export function OldAnchor() {
  const router = useRouter();
  useEffect(() => {
    const to = OLD_ANCHORS[window.location.hash.slice(1)];
    if (to) router.replace(to);
  }, [router]);
  return null;
}
