// Database schema. Plain SQLite, so the same tables work in a local file (Docker) and in Cloudflare D1.
// After changing it, run `npm run db:generate` to write a migration into ./drizzle.
import { relations, sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { MODULE_KINDS } from '../layouts';

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

/** Where a set's parts list came from. */
export const PARTS_SOURCES = ['bricklink', 'rebrickable'] as const;

export const sets = sqliteTable(
  'sets',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    setNo: text('set_no').notNull(), // normalized, always with suffix: 10280-1
    name: text('name').notNull(),
    registered: text('registered'),
    notes: text('notes'),
    // Filled in by the BrickLink lookup
    blName: text('bl_name'),
    year: integer('year'),
    categoryId: integer('category_id'),
    imageUrl: text('image_url'),
    pieces: integer('pieces'),
    partLots: integer('part_lots'),
    partsSource: text('parts_source', { enum: PARTS_SOURCES }), // where the parts list came from; null = no list yet
    avgSold: real('avg_sold'),
    minSold: real('min_sold'),
    maxSold: real('max_sold'),
    qtySold: integer('qty_sold'),
    estValue: real('est_value'),
    blError: text('bl_error'),
    lastUpdated: text('last_updated'),
    // Filled in by the optional Rebrickable sync (catalog data only, never prices)
    themeId: integer('theme_id'),
    minifigs: integer('minifigs'),
    rbSyncedAt: text('rb_synced_at'),
    rbAlternatesAt: text('rb_alternates_at'), // when this set's alternate builds were fetched
    omrCheckedAt: text('omr_checked_at'), // when the LDraw OMR was last asked for this set's model
    // Filled in by the optional Brickset sync: original retail price and availability
    retailPrice: real('retail_price'),
    retailCurrency: text('retail_currency'),
    launchDate: text('launch_date'), // YYYY-MM-DD
    exitDate: text('exit_date'), // YYYY-MM-DD; past = retired, future = expected retirement
    retired: integer('retired', { mode: 'boolean' }),
    bricksetAt: text('brickset_at'), // when Brickset was last asked about this set
    // Alerts for this set you own (lib/service/owned-alerts.ts). Blank = the defaults in Settings → Alerts and sync.
    sellTarget: real('sell_target'), // alert when one copy is worth this much (collection currency)
    valueAlertPct: real('value_alert_pct'), // alert when its value moves this many percent; 0 = never
    alertsMuted: integer('alerts_muted', { mode: 'boolean' }), // no alerts for this set at all
    valueAlertBase: real('value_alert_base'), // the value each swing is measured from (per copy)
    valueAlertCurrency: text('value_alert_currency'),
    valueAlertAt: text('value_alert_at'), // when that base was set
    sellAlertedAt: text('sell_alerted_at'), // the sell-target alert went out (until the value drops under it again)
    retireAlertedAt: text('retire_alerted_at'), // the retiring alert went out (until it leaves the window)
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [uniqueIndex('sets_set_no').on(t.setNo)],
);

/**
 * One row per physical copy of a set: sealed, built, in progress or parted out, each with its own condition,
 * location, cost basis and value. `collection_id` has no FK on purpose: adding one later would rebuild the table.
 */
export const setCopies = sqliteTable(
  'set_copies',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    setId: integer('set_id').notNull().references(() => sets.id, { onDelete: 'cascade' }),
    collectionId: integer('collection_id'),
    status: text('status', { enum: ['sealed', 'built', 'in_progress', 'parted_out', 'sold'] }).notNull().default('built'),
    condition: text('condition', { enum: ['New', 'Used', 'Partial'] }).notNull().default('Used'),
    missingPct: real('missing_pct'),
    location: text('location'),
    acquiredDate: text('acquired_date'), // YYYY-MM-DD
    buildDate: text('build_date'), // YYYY-MM-DD
    pricePaid: real('price_paid'), // in the collection currency
    // When the price was paid in another currency: what was paid and in which (ISO 4217); price_paid holds it
    // converted at the ECB rate for the acquired date (lib/service/fx.ts), so cost basis and gain work as before.
    paidAmount: real('paid_amount'),
    paidCurrency: text('paid_currency'),
    // A sold copy (status 'sold'): when, for how much, what selling it cost (fees and postage), and where.
    soldDate: text('sold_date'), // YYYY-MM-DD
    salePrice: real('sale_price'), // in the collection currency
    saleFees: real('sale_fees'),
    soldVia: text('sold_via'),
    // What came with it, which matters for resale and insurance, and who sold it to you.
    hasBox: integer('has_box', { mode: 'boolean' }),
    hasInstructions: integer('has_instructions', { mode: 'boolean' }),
    stickers: text('stickers', { enum: ['applied', 'unapplied', 'none'] }),
    boughtFrom: text('bought_from'),
    tax: real('tax'),
    shipping: real('shipping'),
    gwp: integer('gwp', { mode: 'boolean' }).notNull().default(false), // gift with purchase: cost basis 0
    estValue: real('est_value'), // cached at the last price, like sets.est_value
    estGuide: text('est_guide', { enum: ['N', 'U'] }), // the guide est_value came from
    notes: text('notes'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [index('set_copies_set').on(t.setId), index('set_copies_collection').on(t.collectionId), index('set_copies_location').on(t.location)],
);

/**
 * Every price from every source, one row per item, source, type, condition, currency and day (a later write that day
 * replaces it). Keyed by the canonical BrickLink number, not a row id, so history survives removing and re-adding a
 * set, and nothing cascades. Parts stay in part_prices.
 */
export const priceObservations = sqliteTable(
  'price_observations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    itemKind: text('item_kind', { enum: ['set', 'minifig'] }).notNull(),
    itemId: text('item_id').notNull(), // 75192-1, sw0001
    source: text('source').notNull(), // bricklink, brickowl, brickeconomy, brickset, manual, retailer:<slug> (parseSource)
    type: text('type', { enum: ['sold_avg', 'asking', 'estimate', 'retail', 'offer'] }).notNull(),
    condition: text('condition', { enum: ['N', 'U'] }).notNull(),
    currency: text('currency').notNull(), // ISO 4217
    amount: real('amount'), // null: the source answered, with no sales
    low: real('low'),
    high: real('high'),
    sampleSize: integer('sample_size'), // sales, listings, …
    observedOn: text('observed_on').notNull(), // YYYY-MM-DD
    observedAt: text('observed_at').notNull(), // ISO time
    url: text('url'),
    sourceRef: text('source_ref'),
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => [
    uniqueIndex('price_obs_key').on(t.itemKind, t.itemId, t.source, t.type, t.condition, t.currency, t.observedOn),
    index('price_obs_item').on(t.itemKind, t.itemId, t.observedOn),
    index('price_obs_recent').on(t.type, t.observedOn),
  ],
);

/** Collection totals, one row per day, written after each sync. */
export const history = sqliteTable('history', {
  date: text('date').primaryKey(), // YYYY-MM-DD
  sets: integer('sets').notNull(),
  copies: integer('copies').notNull(),
  estValue: real('est_value').notNull(),
  avgSold: real('avg_sold').notNull(),
  pieces: integer('pieces').notNull(),
});

/** Named groups of copies and minifigures (#49): a shelf, a store's stock, each child's sets. Id 1 is the first one. */
export const collections = sqliteTable('collections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  sort: integer('sort').notNull().default(0),
  createdAt: text('created_at').notNull().default(now),
});

/** Per-collection totals, one row per collection per day, written with `history` (which stays the "All" series). */
export const collectionHistory = sqliteTable('collection_history', {
  date: text('date').notNull(),
  collectionId: integer('collection_id').notNull(),
  sets: integer('sets').notNull(),
  copies: integer('copies').notNull(),
  estValue: real('est_value').notNull(),
  avgSold: real('avg_sold').notNull(),
  pieces: integer('pieces').notNull(),
}, (t) => [uniqueIndex('collection_history_day').on(t.date, t.collectionId)]);

export const locations = sqliteTable('locations', {
  name: text('name').primaryKey(),
  sort: integer('sort').notNull().default(0),
});

/** One row per BrickLink sync. A row with no finishedAt is running; it doubles as the lock. */
export const syncRuns = sqliteTable(
  'sync_runs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    startedAt: text('started_at').notNull().default(now),
    finishedAt: text('finished_at'),
    status: text('status', { enum: ['running', 'done', 'failed'] }).notNull().default('running'),
    total: integer('total').notNull().default(0),
    processed: integer('processed').notNull().default(0),
    errors: integer('errors').notNull().default(0),
    message: text('message'),
  },
  (t) => [
    index('sync_runs_started').on(t.startedAt),
    // At most one running sync: starting a second one fails on this index.
    uniqueIndex('sync_runs_one_running').on(t.status).where(sql`status = 'running'`),
  ],
);

/** Tokens for the REST API (mobile app, scripts). Only a SHA-256 hash is stored. */
export const apiTokens = sqliteTable('api_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  hash: text('hash').notNull().unique(),
  prefix: text('prefix').notNull(), // first characters, so the user can tell tokens apart
  createdAt: text('created_at').notNull().default(now),
  lastUsedAt: text('last_used_at'),
  owner: text('owner'), // the login that created it (#50); the token acts with its permissions. Null (older tokens) = admin
});

/** People who have signed in, or that an admin added before their first visit (#50). */
export const users = sqliteTable('users', {
  login: text('login').primaryKey(), // lowercased Tailscale login or Access email; `local` with AUTH_MODE=none
  name: text('name'),
  admin: integer('admin', { mode: 'boolean' }).notNull().default(false), // on top of ADMIN_USERS
  createdAt: text('created_at').notNull().default(now),
  lastSeenAt: text('last_seen_at'),
});

export const ROLES = ['viewer', 'editor', 'owner'] as const;

/** Who can see or change a collection (#50). No FKs, so adding them never rebuilds a table; checked in the service. */
export const collectionMembers = sqliteTable('collection_members', {
  collectionId: integer('collection_id').notNull(),
  login: text('login').notNull(),
  role: text('role', { enum: ROLES }).notNull(),
}, (t) => [uniqueIndex('collection_members_login').on(t.collectionId, t.login), index('collection_members_by_login').on(t.login)]);

/** Key/value settings, e.g. currency. */
/** Read-only share links. Like API tokens, only the SHA-256 hash is stored; the link is shown once. Revoke = delete. */
export const shareLinks = sqliteTable('share_links', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  hash: text('hash').notNull().unique(),
  prefix: text('prefix').notNull(),
  showValues: integer('show_values', { mode: 'boolean' }).notNull().default(false),
  showLocations: integer('show_locations', { mode: 'boolean' }).notNull().default(false),
  showNotes: integer('show_notes', { mode: 'boolean' }).notNull().default(false),
  showMinifigs: integer('show_minifigs', { mode: 'boolean' }).notNull().default(true),
  collectionId: integer('collection_id'), // null = every collection (#49)
  expiresAt: text('expires_at'), // ISO time; null = never
  createdAt: text('created_at').notNull().default(now),
  lastViewedAt: text('last_viewed_at'),
  createdBy: text('created_by'), // the login that made it (#50)
  views: integer('views').notNull().default(0),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/** Your BrickLink store's lots, replaced on each sync (was the sheet's Inventory tab). */
export const storeInventory = sqliteTable('store_inventory', {
  inventoryId: integer('inventory_id').primaryKey(),
  itemNo: text('item_no').notNull(),
  name: text('name').notNull(),
  type: text('type').notNull(), // PART, SET, MINIFIG, …
  colorId: integer('color_id'),
  colorName: text('color_name'),
  qty: integer('qty').notNull(),
  condition: text('condition', { enum: ['N', 'U'] }).notNull(),
  unitPrice: real('unit_price'),
  description: text('description'),
  remarks: text('remarks'),
  syncedAt: text('synced_at').notNull(),
});

/** BrickLink orders, replaced on each sync (was the sheet's Orders tab). in = sold, out = bought. */
export const orders = sqliteTable(
  'orders',
  {
    orderId: integer('order_id').notNull(),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    dateOrdered: text('date_ordered'),
    status: text('status').notNull(),
    counterparty: text('counterparty'), // buyer for "in", seller for "out"
    items: integer('items'),
    lots: integer('lots'),
    currency: text('currency'),
    subtotal: real('subtotal'),
    grandTotal: real('grand_total'),
    syncedAt: text('synced_at').notNull(),
  },
  (t) => [uniqueIndex('orders_id_direction').on(t.orderId, t.direction), index('orders_date').on(t.dateOrdered)],
);

/** Each set's parts list from BrickLink (was the sheet's Parts tab). Deleted with its set. */
export const setParts = sqliteTable(
  'set_parts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    setId: integer('set_id').notNull().references(() => sets.id, { onDelete: 'cascade' }),
    matchNo: integer('match_no').notNull().default(0), // groups an alternate with the part it replaces
    partNo: text('part_no').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(), // PART, MINIFIG, GEAR, …
    colorId: integer('color_id'),
    qty: integer('qty').notNull(),
    extra: integer('extra').notNull().default(0),
    alternate: integer('alternate', { mode: 'boolean' }).notNull().default(false),
    counterpart: integer('counterpart', { mode: 'boolean' }).notNull().default(false),
    // Where the line came from, and whether its part and colour are BrickLink numbers. An unmapped line (from
    // Rebrickable, with no BrickLink match yet) keeps Rebrickable's numbers and is left out of pricing and Wanted Lists.
    source: text('source', { enum: PARTS_SOURCES }).notNull().default('bricklink'),
    mapped: integer('mapped', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('set_parts_set').on(t.setId), index('set_parts_part').on(t.partNo)],
);

/** Parts you've marked missing from a Partial set. Kept apart from set_parts, which is replaced on every refresh. */
export const setMissingParts = sqliteTable(
  'set_missing_parts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    setId: integer('set_id').notNull().references(() => sets.id, { onDelete: 'cascade' }),
    // The copy the parts are missing from. Nullable in SQL (added by ALTER TABLE), always set by the service.
    copyId: integer('copy_id').references(() => setCopies.id, { onDelete: 'cascade' }),
    partNo: text('part_no').notNull(),
    colorId: integer('color_id').notNull().default(-1), // -1 = no color (minifigs, gear), so the unique key works
    type: text('type').notNull(),
    qty: integer('qty').notNull(),
  },
  (t) => [uniqueIndex('set_missing_parts_copy_key').on(t.copyId, t.type, t.partNo, t.colorId)],
);

/** BrickLink color names (the parts list only gives an ID). Filled from GET /colors once. */
export const colors = sqliteTable('colors', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  rgb: text('rgb'),
});

/** Rebrickable themes. Nested: a subtheme points at its parent (e.g. Botanical Collection → Icons). */
export const themes = sqliteTable('themes', {
  id: integer('id').primaryKey(),
  parentId: integer('parent_id'),
  name: text('name').notNull(),
});

/** Sets you want, with the price you'd pay. BrickLink sold prices are refreshed by the daily sync. */
export const wishlist = sqliteTable(
  'wishlist',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    setNo: text('set_no').notNull(), // normalized, with suffix: 10316-1
    name: text('name'),
    condition: text('condition', { enum: ['New', 'Used'] }).notNull().default('New'),
    target: real('target'), // price you'd pay, in the collection currency
    notes: text('notes'),
    year: integer('year'),
    imageUrl: text('image_url'),
    avgSold: real('avg_sold'),
    minSold: real('min_sold'),
    qtySold: integer('qty_sold'),
    blError: text('bl_error'),
    lastUpdated: text('last_updated'),
    alertedAt: text('alerted_at'), // when an "under target" alert was sent; cleared when it goes back above
    offerAlertedAt: text('offer_alerted_at'), // the same for a retailer offer under target (POST /api/v1/prices)
    retireAlertedAt: text('retire_alerted_at'), // when a "retires soon" alert was sent; cleared if the date moves away
    // Price-swing alerts: the average sold price they measure from (the first price seen, then the price at each swing
    // alert), in `swingCurrency`; a currency change starts over from the new price.
    swingBase: real('swing_base'),
    swingCurrency: text('swing_currency'),
    swingBaseAt: text('swing_base_at'),
    // Filled in by the optional Brickset sync: original retail price and availability
    retailPrice: real('retail_price'),
    retailCurrency: text('retail_currency'),
    launchDate: text('launch_date'), // YYYY-MM-DD
    exitDate: text('exit_date'), // YYYY-MM-DD; past = retired, future = expected retirement
    retired: integer('retired', { mode: 'boolean' }),
    bricksetAt: text('brickset_at'), // when Brickset was last asked about this set
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('wishlist_set_no').on(t.setNo)],
);

/** An LDraw model (.ldr / .mpd) uploaded for a set, shown in the 3D view. One per set. */
export const setModels = sqliteTable('set_models', {
  setId: integer('set_id').primaryKey().references(() => sets.id, { onDelete: 'cascade' }),
  fileName: text('file_name').notNull(),
  content: text('content').notNull(),
  uploadedAt: text('uploaded_at').notNull().default(now),
});

/** Alternate builds (MOCs) of sets you own, from Rebrickable, for "What can I build?". */
export const builds = sqliteTable('builds', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mocNo: text('moc_no').notNull().unique(), // Rebrickable's number, e.g. MOC-12345; custom-<random> for your own builds
  name: text('name').notNull(),
  numParts: integer('num_parts'),
  imageUrl: text('image_url'),
  url: text('url'),
  designer: text('designer'),
  // The owned set it's an alternate build of. '' for MOCs and your own builds: kept not null because making it
  // nullable would rebuild the table, and on D1 that cascades and deletes every build_parts row (same idea as color_id -1).
  sourceSetNo: text('source_set_no').notNull(),
  partsFetchedAt: text('parts_fetched_at'),
  // Why there's no parts list: Rebrickable refused it ('forbidden', e.g. a private or paid MOC) or doesn't have it.
  // Such builds are skipped until partsCheckedAt is 90 days old (lib/service/builds.ts).
  partsError: text('parts_error', { enum: ['forbidden', 'not_found'] }),
  partsCheckedAt: text('parts_checked_at'),
  fetchedAt: text('fetched_at').notNull().default(now),
  // alternate: found by the sync for an owned set; moc: a Rebrickable MOC you added (the sync fetches its parts);
  // custom: your own build, with a parts list you upload.
  kind: text('kind', { enum: ['alternate', 'moc', 'custom'] }).notNull().default('alternate'),
});

/**
 * Which of your sets each alternate build can be made from: one row per build and set. A build several sets share
 * shows on each of them (builds.source_set_no keeps only the first set it was found for).
 */
export const buildSources = sqliteTable(
  'build_sources',
  {
    mocNo: text('moc_no').notNull(),
    setNo: text('set_no').notNull(),
  },
  (t) => [uniqueIndex('build_sources_key').on(t.mocNo, t.setNo), index('build_sources_set').on(t.setNo)],
);

/** A build's parts, in BrickLink numbers when Rebrickable maps them (`mapped`). */
export const buildParts = sqliteTable(
  'build_parts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    buildId: integer('build_id').notNull().references(() => builds.id, { onDelete: 'cascade' }),
    partNo: text('part_no').notNull(),
    colorId: integer('color_id'),
    qty: integer('qty').notNull(),
    mapped: integer('mapped', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('build_parts_build').on(t.buildId)],
);

/**
 * Minifigures you own as items of their own (not the ones inside a set). A figure has a BrickLink number
 * (sw0001), which prices it, or only a Rebrickable one (fig-000123) when ticked off the Collectible Minifigures checklist.
 */
export const minifigs = sqliteTable(
  'minifigs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    figNo: text('fig_no'), // BrickLink minifig number, lowercase: sw0001, col25-3
    rbFigNo: text('rb_fig_no'), // Rebrickable number: fig-000123
    name: text('name').notNull(),
    qty: integer('qty').notNull().default(1),
    condition: text('condition', { enum: ['New', 'Used'] }).notNull().default('Used'),
    location: text('location'),
    notes: text('notes'),
    // Filled in by the BrickLink lookup
    blName: text('bl_name'),
    year: integer('year'),
    categoryId: integer('category_id'),
    imageUrl: text('image_url'),
    avgSold: real('avg_sold'),
    minSold: real('min_sold'),
    maxSold: real('max_sold'),
    qtySold: integer('qty_sold'),
    blError: text('bl_error'),
    lastUpdated: text('last_updated'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
    // The collection (#49). No FK on purpose, like set_copies.collection_id. A figure has one row per collection.
    collectionId: integer('collection_id').notNull().default(1),
  },
  (t) => [
    uniqueIndex('minifigs_collection_fig_no').on(t.collectionId, t.figNo).where(sql`fig_no is not null`),
    uniqueIndex('minifigs_collection_rb_fig_no').on(t.collectionId, t.rbFigNo).where(sql`rb_fig_no is not null`),
    index('minifigs_fig_no_any').on(t.figNo),
    index('minifigs_rb_fig_no_any').on(t.rbFigNo),
  ],
);

/** Rebrickable's figures for each Collectible Minifigures series, cached for the checklist. */
export const cmfFigs = sqliteTable(
  'cmf_figs',
  {
    rbFigNo: text('rb_fig_no').notNull(),
    themeId: integer('theme_id').notNull(),
    name: text('name').notNull(),
    numParts: integer('num_parts'),
    imageUrl: text('image_url'),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [uniqueIndex('cmf_figs_key').on(t.themeId, t.rbFigNo)],
);

/**
 * BrickLink sold prices for single parts (and minifigs inside sets), shared by every set, for part-out value.
 * colorId -1 = no color. Refreshed after 30 days, a capped number per day (PARTOUT_DAILY_CALLS).
 */
export const partPrices = sqliteTable(
  'part_prices',
  {
    type: text('type').notNull(), // PART, MINIFIG, GEAR, …
    partNo: text('part_no').notNull(),
    colorId: integer('color_id').notNull().default(-1),
    guide: text('guide', { enum: ['N', 'U'] }).notNull(),
    currency: text('currency').notNull(),
    avgSold: real('avg_sold'), // null = nothing sold recently
    qtySold: integer('qty_sold'),
    error: text('error'),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [uniqueIndex('part_prices_key').on(t.type, t.partNo, t.colorId, t.guide, t.currency), index('part_prices_fetched').on(t.fetchedAt)],
);

/**
 * BrickLink Designer Program projects you're following: crowdfunding, then a pre-order window, then gone.
 * Entered by hand (or through the API, e.g. from n8n); BrickLink has no API for the program.
 */
export const designerProjects = sqliteTable('designer_projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  setNo: text('set_no'), // BrickLink set number once it has one, e.g. 910038-1
  series: text('series'), // e.g. Series 8
  designer: text('designer'),
  stage: text('stage', { enum: ['crowdfunding', 'selected', 'preorder', 'closed', 'not-made'] }).notNull().default('crowdfunding'),
  preorderStart: text('preorder_start'), // YYYY-MM-DD
  preorderEnd: text('preorder_end'), // YYYY-MM-DD
  price: real('price'), // pre-order price, collection currency
  pieces: integer('pieces'),
  url: text('url'),
  notes: text('notes'),
  watching: integer('watching', { mode: 'boolean' }).notNull().default(true),
  openAlertedAt: text('open_alerted_at'), // "pre-order opens soon" sent
  closeAlertedAt: text('close_alerted_at'), // "pre-order closes soon" sent
  createdAt: text('created_at').notNull().default(now),
  updatedAt: text('updated_at').notNull().default(now),
});

/** Kinds of item an ID can name, and the catalogs (schemes) that number them. See lib/identifiers. */
export const ID_KINDS = ['set', 'minifig', 'part', 'color', 'element'] as const;
export const ID_SCHEMES = ['lego', 'bricklink', 'rebrickable', 'brickset', 'brickowl', 'brickeconomy', 'ldraw', 'gtin', 'lego_element'] as const;

/**
 * Every ID from every catalog, mapped to one canonical key: the BrickLink ID (75192-1, sw0001, 3001, colour 5, and
 * "3001:5" for an element). Not one-to-one: a barcode can cover regional boxes, and BrickLink merges part molds that
 * Rebrickable splits, so the key includes the canonical ID and the source. Read and written only through lib/identifiers.
 */
export const identifiers = sqliteTable(
  'identifiers',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind', { enum: ID_KINDS }).notNull(),
    scheme: text('scheme', { enum: ID_SCHEMES }).notNull(),
    value: text('value').notNull(), // normalised by normalize() in lib/identifiers: GTIN lookup form, lowercase part numbers, set numbers with suffix
    canonical: text('canonical').notNull(), // the BrickLink ID
    source: text('source', { enum: ['user', 'community', 'rebrickable', 'brickset', 'brickowl', 'brickeconomy', 'comparethebricks', 'bricklink'] }).notNull(),
    verified: integer('verified', { mode: 'boolean' }).notNull().default(false), // you confirmed it
    region: text('region'),
    sourceRef: text('source_ref'), // the provider's id for the record
    firstSeenAt: text('first_seen_at').notNull().default(now),
    lastSeenAt: text('last_seen_at').notNull().default(now),
    verifiedAt: text('verified_at'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [
    uniqueIndex('identifiers_key').on(t.kind, t.scheme, t.value, t.canonical, t.source),
    index('identifiers_lookup').on(t.kind, t.scheme, t.value),
    index('identifiers_canonical').on(t.kind, t.canonical),
  ],
);

/** What a barcode provider said about a box (scheme 'gtin' rows only): the barcode as scanned, and the set's name and photo. */
export const barcodeDetails = sqliteTable('barcode_details', {
  identifierId: integer('identifier_id').primaryKey().references(() => identifiers.id, { onDelete: 'cascade' }),
  barcode: text('barcode').notNull(), // as scanned or typed, e.g. 673419264150
  format: text('format', { enum: ['UPC_A', 'EAN_13', 'EAN_8', 'UPC_E'] }).notNull(),
  name: text('name'), // what the provider called the set, until it's in the collection
  year: integer('year'),
  pieces: integer('pieces'),
  imageUrl: text('image_url'),
});

/**
 * Codes on Collectible Minifigures boxes (the square Data Matrix): a 7-digit code, plus the factory letter and year digit
 * from the production code, mapped to a figure. Holds yours ('user') and the shared list's ('community'); the fan-made
 * L-Scan table ships with the app (lib/barcode/data/cmf-codes.json) and isn't copied here.
 */
export const minifigCodes = sqliteTable(
  'minifig_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    code: text('code').notNull(), // 6472866
    factory: text('factory').notNull().default(''), // S (Czech Republic), R (Mexico); '' = any
    year: text('year').notNull().default(''), // production year digit; '' = any
    name: text('name').notNull(), // figure name, e.g. Film Noir Detective
    series: text('series').notNull(), // e.g. Series 25
    rbFigNo: text('rb_fig_no'), // Rebrickable number when known: fig-013525
    source: text('source', { enum: ['user', 'community'] }).notNull(),
    verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [uniqueIndex('minifig_codes_key').on(t.code, t.factory, t.year, t.source), index('minifig_codes_code').on(t.code)],
);

/** Barcodes no provider knew, so a box isn't looked up again on every scan. Kept 7 days (lib/barcode/resolve.ts). */
export const barcodeMisses = sqliteTable('barcode_misses', {
  gtin: text('gtin').primaryKey(),
  checkedAt: text('checked_at').notNull(),
});

/** Answers to requests sent with an idempotency key (scan batches), so a retried submit doesn't add sets twice. */
export const idempotencyKeys = sqliteTable(
  'idempotency_keys',
  {
    key: text('key').primaryKey(),
    result: text('result').notNull(), // JSON
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => [index('idempotency_keys_created').on(t.createdAt)],
);

/**
 * The set-list sync with Rebrickable and Brickset (lib/collection-sync): each set's quantity on both sides after the last
 * sync, per site and list ('owned' or 'wish'), so the next sync can tell what changed on which side. `unknown` marks a
 * set the other site doesn't have, so it isn't written there again every night. Losing these rows deletes nothing: the
 * next sync then just takes the larger quantity of each side.
 */
export const syncLinks = sqliteTable(
  'sync_links',
  {
    service: text('service', { enum: ['rebrickable', 'brickset'] }).notNull(),
    list: text('list', { enum: ['owned', 'wish'] }).notNull(),
    setNo: text('set_no').notNull(),
    qty: integer('qty').notNull(),
    unknown: integer('unknown', { mode: 'boolean' }).notNull().default(false),
    syncedAt: text('synced_at').notNull().default(now),
  },
  (t) => [uniqueIndex('sync_links_key').on(t.service, t.list, t.setNo)],
);

/** MILS layouts: a grid of cols × rows baseplate modules (32 × 32 studs each). See lib/layouts.ts. */
export const layouts = sqliteTable('layouts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  cols: integer('cols').notNull(), // 1–24 modules
  rows: integer('rows').notNull(),
  notes: text('notes'),
  createdAt: text('created_at').notNull().default(now),
  updatedAt: text('updated_at').notNull().default(now),
});

/**
 * A module placed on a layout: top-left cell (x, y), w × h modules before rotation. Overlap and bounds are checked in
 * lib/service/layouts.ts; the unique index only backs up the top-left corners.
 */
export const layoutModules = sqliteTable(
  'layout_modules',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    layoutId: integer('layout_id').notNull().references(() => layouts.id, { onDelete: 'cascade' }),
    x: integer('x').notNull(),
    y: integer('y').notNull(),
    w: integer('w').notNull().default(1),
    h: integer('h').notNull().default(1),
    rotation: integer('rotation').notNull().default(0), // 0, 90, 180 or 270
    kind: text('kind', { enum: MODULE_KINDS }).notNull().default('plain'),
    name: text('name'),
    notes: text('notes'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [index('layout_modules_layout').on(t.layoutId), uniqueIndex('layout_modules_cell').on(t.layoutId, t.x, t.y)],
);

/** What stands on a module: a set copy or a build, exactly one. Each copy or build is on at most one module (service). */
export const layoutModuleItems = sqliteTable(
  'layout_module_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    moduleId: integer('module_id').notNull().references(() => layoutModules.id, { onDelete: 'cascade' }),
    setCopyId: integer('set_copy_id').references(() => setCopies.id, { onDelete: 'cascade' }),
    buildId: integer('build_id').references(() => builds.id, { onDelete: 'cascade' }),
  },
  (t) => [
    uniqueIndex('layout_module_items_copy').on(t.moduleId, t.setCopyId),
    uniqueIndex('layout_module_items_build').on(t.moduleId, t.buildId),
    index('layout_module_items_set_copy').on(t.setCopyId),
    index('layout_module_items_build_id').on(t.buildId),
    check('layout_module_items_one', sql`(${t.setCopyId} is null) <> (${t.buildId} is null)`),
  ],
);

/**
 * Loose parts outside sets: a bin, a drawer, a bag, or a parted-out set copy. BrickLink part and colour numbers
 * (color_id -1 = none), or Rebrickable's when there's no match (`mapped` false). Not unique: one part can be in two bins.
 */
export const partLots = sqliteTable(
  'part_lots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type').notNull().default('PART'), // PART, MINIFIG, GEAR, …
    partNo: text('part_no').notNull(),
    colorId: integer('color_id').notNull().default(-1),
    name: text('name'), // display only
    qty: integer('qty').notNull(),
    condition: text('condition', { enum: ['N', 'U'] }),
    location: text('location'),
    source: text('source', { enum: ['bin', 'set_copy'] }).notNull().default('bin'),
    setCopyId: integer('set_copy_id').references(() => setCopies.id, { onDelete: 'set null' }),
    approximate: integer('approximate', { mode: 'boolean' }).notNull().default(false),
    mapped: integer('mapped', { mode: 'boolean' }).notNull().default(true),
    importBatch: text('import_batch'), // the import that created or last changed it
    importPrevQty: integer('import_prev_qty'), // its qty before that import; null when the import created it
    notes: text('notes'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => [index('part_lots_part').on(t.partNo, t.colorId), index('part_lots_location').on(t.location), index('part_lots_set_copy').on(t.setCopyId), index('part_lots_batch').on(t.importBatch)],
);

/** Imports into part_lots, for the list of recent imports and undo. */
export const partLotImports = sqliteTable('part_lot_imports', {
  id: text('id').primaryKey(), // the batch id on part_lots.import_batch
  kind: text('kind', { enum: ['bricklink_xml', 'rebrickable_csv'] }).notNull(),
  fileName: text('file_name'),
  location: text('location'),
  mode: text('mode', { enum: ['add', 'replace'] }).notNull(),
  lots: integer('lots').notNull(),
  pieces: integer('pieces').notNull(),
  undoneAt: text('undone_at'),
  createdAt: text('created_at').notNull().default(now),
});

/** Loose parts set aside for a build: they count as available for that build only. */
export const partAllocations = sqliteTable(
  'part_allocations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    buildId: integer('build_id').notNull().references(() => builds.id, { onDelete: 'cascade' }),
    lotId: integer('lot_id').notNull().references(() => partLots.id, { onDelete: 'cascade' }),
    qty: integer('qty').notNull(),
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('part_allocations_key').on(t.buildId, t.lotId), index('part_allocations_lot').on(t.lotId)],
);

// Rebrickable's daily catalog downloads (lib/service/rbcatalog.ts). Every ID here is Rebrickable's own; BrickLink IDs
// always come through `identifiers`. On Cloudflare D1 only themes, colours and your own sets are kept (see #37).

/** sets.csv: every set Rebrickable knows (on D1: only owned, wanted and alternate-build sets). */
export const rbSets = sqliteTable('rb_sets', {
  setNum: text('set_num').primaryKey(), // 10316-1
  name: text('name').notNull(),
  year: integer('year'),
  themeId: integer('theme_id'),
  numParts: integer('num_parts'),
  imgUrl: text('img_url'),
});

/** parts.csv */
export const rbParts = sqliteTable('rb_parts', {
  partNum: text('part_num').primaryKey(),
  name: text('name').notNull(),
  partCatId: integer('part_cat_id'),
  partMaterial: text('part_material'),
});

/** colors.csv. Separate from the BrickLink `colors` table: the numbers differ. */
export const rbColors = sqliteTable('rb_colors', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  rgb: text('rgb'),
  isTrans: integer('is_trans', { mode: 'boolean' }).notNull().default(false),
});

/** inventories.csv: one set version's inventory. `parts_hash` tells whether its parts changed since the last import. */
export const rbInventories = sqliteTable('rb_inventories', {
  id: integer('id').primaryKey(),
  version: integer('version').notNull(),
  setNum: text('set_num').notNull(),
  partsHash: text('parts_hash'),
}, (t) => [index('rb_inventories_set_num').on(t.setNum)]);

/** inventory_parts.csv (Docker only: over a million rows). No primary key, to keep it small. */
export const rbInventoryParts = sqliteTable('rb_inventory_parts', {
  inventoryId: integer('inventory_id').notNull(),
  partNum: text('part_num').notNull(),
  colorId: integer('color_id').notNull(),
  quantity: integer('quantity').notNull(),
  isSpare: integer('is_spare', { mode: 'boolean' }).notNull().default(false),
}, (t) => [index('rb_inventory_parts_inventory').on(t.inventoryId)]);

/** One row per downloaded file: what was last fetched, so unchanged files are skipped, and how the import went. */
export const catalogFiles = sqliteTable('catalog_files', {
  name: text('name').primaryKey(), // sets, parts, …
  etag: text('etag'),
  lastModified: text('last_modified'),
  rows: integer('rows'), // data rows in the file
  written: integer('written'), // rows added, changed or removed by the last import
  skipped: integer('skipped'), // elements: rows whose part or colour has no BrickLink mapping yet
  importedAt: text('imported_at'),
  checkedAt: text('checked_at'), // last download attempt, so a file is fetched at most once a day
  error: text('error'),
});

// ---- Better Auth (#90), AUTH_MODE=better-auth. Generated with `npx auth@1.7.27 generate` (lib/better-auth.ts), then
// renamed. Table names are Better Auth's defaults. New tables only: nothing here changes an existing table. ----
export const authUser = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" })
    .default(false)
    .notNull(),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  role: text("role"),
  banned: integer("banned", { mode: "boolean" }).default(false),
  banReason: text("ban_reason"),
  banExpires: integer("ban_expires", { mode: "timestamp_ms" }),
  lastSeenAt: text("last_seen_at"), // Brickfolio's: ISO time, at most once a minute (#50)
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).default(false), // twoFactor plugin (0036)
});

export const authSession = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    impersonatedBy: text("impersonated_by"),
    activeOrganizationId: text("active_organization_id"),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const authAccount = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const authVerification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const authOrganization = sqliteTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  metadata: text("metadata"),
  collectionId: integer("collection_id").notNull().unique(),
});

export const authMember = sqliteTable(
  "member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => authOrganization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    role: text("role").default("member").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("member_organizationId_idx").on(table.organizationId),
    index("member_userId_idx").on(table.userId),
    // Brickfolio's: one role per person per collection, so setRole can upsert.
    uniqueIndex("member_org_user").on(table.organizationId, table.userId),
  ],
);

export const authInvitation = sqliteTable(
  "invitation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => authOrganization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    status: text("status").default("pending").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("invitation_organizationId_idx").on(table.organizationId),
    index("invitation_email_idx").on(table.email),
  ],
);

export const authApiKey = sqliteTable(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").default("default").notNull(),
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id").notNull(),
    prefix: text("prefix"),
    key: text("key").notNull(),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: integer("last_refill_at", { mode: "timestamp_ms" }),
    enabled: integer("enabled", { mode: "boolean" }).default(true),
    rateLimitEnabled: integer("rate_limit_enabled", {
      mode: "boolean",
    }).default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window").default(86400000),
    rateLimitMax: integer("rate_limit_max").default(10),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: integer("last_request", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (table) => [
    index("apikey_configId_idx").on(table.configId),
    index("apikey_referenceId_idx").on(table.referenceId),
    index("apikey_key_idx").on(table.key),
  ],
);

// Passkeys and two-factor (#90 phase 2, migration 0036): generated the same way, for the passkey and twoFactor plugins.
export const authPasskey = sqliteTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    transports: text("transports"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("passkey_userId_idx").on(table.userId),
    index("passkey_credentialID_idx").on(table.credentialID),
  ],
);

// One row per person with TOTP set up. `secret` and `backup_codes` are encrypted with BETTER_AUTH_SECRET; the backup
// codes are one JSON list in one value, so using or regenerating them is a single-row update.
export const authTwoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    verified: integer("verified", { mode: "boolean" }).default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("twoFactor_secret_idx").on(table.secret),
    index("twoFactor_userId_idx").on(table.userId),
  ],
);

export const authUserRelations = relations(authUser, ({ many }) => ({
  sessions: many(authSession),
  accounts: many(authAccount),
  members: many(authMember),
  invitations: many(authInvitation),
  passkeys: many(authPasskey),
  twoFactors: many(authTwoFactor),
}));

export const authPasskeyRelations = relations(authPasskey, ({ one }) => ({
  user: one(authUser, { fields: [authPasskey.userId], references: [authUser.id] }),
}));

export const authTwoFactorRelations = relations(authTwoFactor, ({ one }) => ({
  user: one(authUser, { fields: [authTwoFactor.userId], references: [authUser.id] }),
}));

export const authSessionRelations = relations(authSession, ({ one }) => ({
  user: one(authUser, {
    fields: [authSession.userId],
    references: [authUser.id],
  }),
}));

export const authAccountRelations = relations(authAccount, ({ one }) => ({
  user: one(authUser, {
    fields: [authAccount.userId],
    references: [authUser.id],
  }),
}));

export const authOrganizationRelations = relations(authOrganization, ({ many }) => ({
  members: many(authMember),
  invitations: many(authInvitation),
}));

export const authMemberRelations = relations(authMember, ({ one }) => ({
  organization: one(authOrganization, {
    fields: [authMember.organizationId],
    references: [authOrganization.id],
  }),
  user: one(authUser, {
    fields: [authMember.userId],
    references: [authUser.id],
  }),
}));

export const authInvitationRelations = relations(authInvitation, ({ one }) => ({
  organization: one(authOrganization, {
    fields: [authInvitation.organizationId],
    references: [authOrganization.id],
  }),
  user: one(authUser, {
    fields: [authInvitation.inviterId],
    references: [authUser.id],
  }),
}));

// ---- OAuth for MCP clients (@better-auth/oauth-provider + the jwt plugin; AUTH_MODE=better-auth only) ----
// Lists (scopes, redirect URIs, resources) are stored as JSON text, as Better Auth does on SQLite.

export const authOAuthClient = sqliteTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: integer("disabled", { mode: "boolean" }).default(false),
    skipConsent: integer("skip_consent", { mode: "boolean" }),
    enableEndSession: integer("enable_end_session", { mode: "boolean" }),
    subjectType: text("subject_type"),
    scopes: text("scopes"),
    clientCredentialsScopes: text("client_credentials_scopes"),
    userId: text("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts"),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris"),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: integer("backchannel_logout_session_required", { mode: "boolean" }),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types"),
    responseTypes: text("response_types"),
    requirePKCE: integer("require_pkce", { mode: "boolean" }),
    dpopBoundAccessTokens: integer("dpop_bound_access_tokens", { mode: "boolean" }).default(false),
    referenceId: text("reference_id"),
    metadata: text("metadata"),
  },
  (table) => [index("oauth_client_userId_idx").on(table.userId)],
);

export const authOAuthResource = sqliteTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes"),
  customClaims: text("custom_claims"),
  dpopBoundAccessTokensRequired: integer("dpop_bound_access_tokens_required", { mode: "boolean" }).default(false),
  disabled: integer("disabled", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  policyVersion: integer("policy_version").default(1),
  metadata: text("metadata"),
});

export const authOAuthClientResource = sqliteTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().references(() => authOAuthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id").notNull().references(() => authOAuthResource.identifier, { onDelete: "cascade" }),
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("oauth_client_resource_clientId_idx").on(table.clientId),
    index("oauth_client_resource_resourceId_idx").on(table.resourceId),
    uniqueIndex("oauth_client_resource_pair").on(table.clientId, table.resourceId),
  ],
);

export const authOAuthRefreshToken = sqliteTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id").notNull().references(() => authOAuthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSession.id, { onDelete: "set null" }),
    userId: text("user_id").notNull().references(() => authUser.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    revoked: integer("revoked", { mode: "timestamp_ms" }),
    rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: integer("rotation_replay_expires_at", { mode: "timestamp_ms" }),
    authTime: integer("auth_time", { mode: "timestamp_ms" }),
    confirmation: text("confirmation"),
    scopes: text("scopes").notNull(),
  },
  (table) => [
    index("oauth_refresh_token_clientId_idx").on(table.clientId),
    index("oauth_refresh_token_sessionId_idx").on(table.sessionId),
    index("oauth_refresh_token_userId_idx").on(table.userId),
    index("oauth_refresh_token_codeId_idx").on(table.authorizationCodeId),
  ],
);

export const authOAuthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").unique(),
    clientId: text("client_id").notNull().references(() => authOAuthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSession.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    refreshId: text("refresh_id").references(() => authOAuthRefreshToken.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    revoked: integer("revoked", { mode: "timestamp_ms" }),
    confirmation: text("confirmation"),
    scopes: text("scopes").notNull(),
  },
  (table) => [
    index("oauth_access_token_clientId_idx").on(table.clientId),
    index("oauth_access_token_sessionId_idx").on(table.sessionId),
    index("oauth_access_token_userId_idx").on(table.userId),
    index("oauth_access_token_codeId_idx").on(table.authorizationCodeId),
    index("oauth_access_token_refreshId_idx").on(table.refreshId),
  ],
);

export const authOAuthConsent = sqliteTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().references(() => authOAuthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    scopes: text("scopes").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("oauth_consent_clientId_idx").on(table.clientId), index("oauth_consent_userId_idx").on(table.userId)],
);

export const authOAuthClientAssertion = sqliteTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

/** Signing keys for OAuth access tokens (the jwt plugin). */
export const authJwks = sqliteTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  alg: text("alg"),
  crv: text("crv"),
});
