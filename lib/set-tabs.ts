// The set page's tabs (components/SetDetail.tsx), shared with its server page, which reads ?tab=.
export const TABS = ['overview', 'parts', 'minifigs', 'builds', 'instructions'] as const;
export type Tab = (typeof TABS)[number];
export const TAB_LABEL: Record<Tab, string> = { overview: 'Overview', parts: 'Parts', minifigs: 'Minifigures', builds: 'Builds', instructions: 'Instructions' };
export const isTab = (v: unknown): v is Tab => typeof v === 'string' && (TABS as readonly string[]).includes(v);
