// The Settings sub-pages (/settings/<page>), their menu labels, and which App settings groups (lib/config.ts) each one
// shows next to its features. Every config group is on exactly one page (lib/settings-pages.test.ts).
import type { Group } from './config';

export const SETTINGS_PAGES = ['general', 'people', 'data', 'services', 'alerts', 'advanced', 'about'] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];
export const isSettingsPage = (v: unknown): v is SettingsPage => typeof v === 'string' && (SETTINGS_PAGES as readonly string[]).includes(v);

export const PAGE_INFO: Record<SettingsPage, { label: string; blurb: string }> = {
  general: { label: 'General', blurb: 'Collections, locations, currency and value source' },
  people: { label: 'People and sharing', blurb: 'People, invitations, share links and API tokens' },
  data: { label: 'Import and export', blurb: 'CSV import and export, valuation report' },
  services: { label: 'Services', blurb: 'BrickLink, Rebrickable, Brickset, set-list sync, barcodes, 3D models and photos' },
  alerts: { label: 'Alerts and email', blurb: 'Alert channels, email, thresholds and recent syncs' },
  advanced: { label: 'Advanced', blurb: 'Sync budgets, MCP, sign-up, links, backups and updates' },
  about: { label: 'About', blurb: 'Version, this server and credits' },
};

/** Which App settings groups each page shows. */
export const PAGE_GROUPS: Record<SettingsPage, Group[]> = {
  general: [], people: [], data: [], about: [],
  services: ['keys', 'rebrickable', 'brickset', 'barcodes', 'downloads'],
  alerts: ['channels', 'email', 'alerts'],
  advanced: ['budgets', 'access', 'links', 'backups'],
};

/** Old one-page anchors (/settings#barcodes) and where they live now. */
export const OLD_ANCHORS: Record<string, string> = {
  barcodes: '/settings/services#barcodes',
  'collections-title': '/settings/general',
  'share-title': '/settings/people',
  'list-sync-title': '/settings/services#list-sync-title',
  'app-settings-title': '/settings/advanced',
  'credits-title': '/settings/about',
};
