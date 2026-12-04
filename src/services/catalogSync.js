import {
  dbGet,
  dbPut,
  dbPutMany,
  dbGetAllKeys,
  dbGetAllRange,
  dbDeleteMany,
  dbDelete,
  requestToPromise,
} from '../core/idb.js';
import { openProviderDb } from '../db/providerDb.js';
import { bumpCatalogRev } from './derivedStore.js';
import { unavailableKeys } from './unavailable.js';
import { buildGuideIndex, writeGuideIndex, GUIDE_INDEX_KEY } from './guideIndex.js';
import { AppError, ErrorCode, Severity, toAppError } from '../core/errors.js';
import { MediaType } from './mediaType.js';
import { createProviderClient } from './providerTypes.js';
import { projectItem } from './itemProjector.js';
import { buildEntries, buildEntryCategoryRows, buildEntryGenreRows } from './grouping.js';
import { LIVE_LAYOUT, DEFAULT_GROUPING, groupLiveItems, annotateGroupKeys, buildLiveAllRows, cleanChannelNames, compileTerms } from './liveGrouping.js';
import { buildNetworks, annotateNetworkKeys, networkCounts } from './liveNetworks.js';
import { applyEnrichment } from './catalogEnrich.js';
import { SYNC_ORDER, syncMetaKey as metaKey, getSyncMeta, getSyncStatus } from './syncMeta.js';
import { readUnion, isMember, sourceLists, ownCategories } from './catalogUnion.js';

export const LIST_TTL_MS = 12 * 60 * 60 * 1000;
export const BATCH_SIZE = 2000;
export { SYNC_ORDER, getSyncMeta, getSyncStatus };

/** Pauses (ms) before the two new attempts at a download that failed or came back empty: each one longer. Tests set it to zero. */
export const retryPolicy = { delays: [3000, 8000] };
const RETRYABLE = new Set([ErrorCode.HTTP, ErrorCode.NETWORK, ErrorCode.TIMEOUT, ErrorCode.BAD_RESPONSE]);

/** Waits `ms`, ending early (with the abort error) when the sync is cancelled. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new AppError(ErrorCode.ABORTED, 'Aborted'));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new AppError(ErrorCode.ABORTED, 'Aborted'));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    return undefined;
  });
}

/**
 * Runs `load()` and tries again, after a longer pause each time (`delays`), when the provider fails (network, timeout, HTTP error,
 * unreadable answer) or answers with nothing. After the last attempt the failure is thrown, or the empty answer is returned.
 */
async function loadWithRetries(load, { delays = retryPolicy.delays, signal, gate = () => Promise.resolve(), onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let failure = null;
    let result = null;
    try {
      result = await load();
    } catch (err) {
      if (!RETRYABLE.has(toAppError(err).code)) throw err;
      failure = err;
    }
    if (!failure && result.length > 0) return result;
    if (attempt >= delays.length) {
      if (failure) throw failure;
      return result;
    }
    onRetry(attempt + 1, delays.length);
    await pause(delays[attempt], signal);
    await gate();
  }
}

/** Meta row with how the Live networks were found (read by the Diagnostics page). */
export const NETWORK_REPORT_KEY = 'networkReport';

export function shouldSync(meta, now = Date.now(), ttlMs = LIST_TTL_MS) {
  return !meta || !meta.lastSync || !meta.genres || now - meta.lastSync > ttlMs; // `genres`: lists synced before genres existed are refreshed once
}

/** Movies / series shown as one card for several versions: { versionGroups, versionedCount } (cards with more than one, their versions). */
function entryGroupCounts(entries) {
  let versionGroups = 0;
  let versionedCount = 0;
  entries.forEach((entry) => {
    const n = entry.members ? entry.members.length : 0;
    if (n > 1) {
      versionGroups += 1;
      versionedCount += n;
    }
  });
  return { versionGroups, versionedCount };
}

/** How many channels are in groups, how many groups there are and how many channels stand alone. */
function groupCounts(entries, groups, networks = []) {
  const grouped = groups.reduce((sum, group) => sum + group.memberIds.length, 0);
  return { groupCount: groups.length, groupedCount: grouped, singleCount: entries.length - grouped, ...networkCounts(networks) };
}

/** Groups, networks and the marks on the channels for a live list: { groups, networks }. */
function buildLiveComposites(entries, items, excludedCategories, grouping) {
  const g = grouping || DEFAULT_GROUPING;
  // The words to remove (tags included) are taken out of the channel names whenever channels are grouped or gathered in networks.
  if (g.enabled || (g.networks && g.networks.enabled)) cleanChannelNames(entries, compileTerms(g.terms));
  const groups = groupLiveItems(items, { excludedCategories, grouping });
  annotateGroupKeys(entries, groups);
  const report = {};
  const networks = buildNetworks(entries, groups, { ...(g.networks || { enabled: false, links: [] }), report }); // a config without `networks` leaves them off
  annotateNetworkKeys(entries, groups, networks);
  return { groups, networks, report };
}

/** Makes the next sync of a type download it again (a hidden category was shown again: its items were never kept). */
export async function markStale(db, type) {
  const meta = await getSyncMeta(db, type);
  if (meta) await dbPut(db, 'meta', { ...meta, lastSync: 0 });
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new AppError(ErrorCode.ABORTED, 'Sync cancelled');
}

// Key ranges covering every row of one media type in each store.
const ranges = {
  // Keys are `${type}:${id}`, so a primary-key range selects one type without needing an index.
  items: (type) => ({ range: IDBKeyRange.bound(`${type}:`, `${type}:\uffff`) }),
  entries: (type) => ({ index: 'byTypeAdded', range: IDBKeyRange.bound([type, -Infinity], [type, Infinity]) }),
  entry_cat: (type) => ({ index: 'byCatAdded', range: IDBKeyRange.bound([type], [type, []]) }),
  entry_genre: (type) => ({ index: 'byGenreAdded', range: IDBKeyRange.bound([type], [type, []]) }),
  entry_genre_tmdb: (type) => ({ index: 'byGenreAdded', range: IDBKeyRange.bound([type], [type, []]) }),
  groups: (type) => ({ range: IDBKeyRange.bound(`${type}:`, `${type}:\uffff`) }),
  categories: (type) => ({ range: IDBKeyRange.bound(`${type}:`, `${type}:￿`) }),
};

/** Every row of one type in a store, as key → serialized row: what the store holds now, to write only what changed. */
async function snapshot(db, store, type) {
  const { index, range } = ranges[store](type);
  const os = db.transaction(store).objectStore(store);
  const rows = await requestToPromise((index ? os.index(index) : os).getAll(range));
  const out = new Map();
  rows.forEach((row) => out.set(row.key, JSON.stringify(row)));
  return out;
}

/**
 * Writes the rows of one type, then deletes the rows of that type that are no longer present (readers never see an empty catalog).
 * Only new or changed rows are written (`full`: all of them, the forced update from Settings): a sync of an unchanged catalog writes
 * next to nothing, where it used to rewrite every row (most of the sync time, minutes on a TV).
 */
async function replaceRows(db, store, type, rows, { onBatch, full = false } = {}) {
  const before = full ? null : await snapshot(db, store, type);
  const changed = before ? rows.filter((row) => before.get(row.key) !== JSON.stringify(row)) : rows;
  await dbPutMany(db, store, changed, BATCH_SIZE, onBatch);
  if (onBatch && !changed.length) await onBatch(rows.length, rows.length);
  const fresh = new Set(rows.map((row) => row.key));
  const existing = before ? Array.from(before.keys()) : await dbGetAllKeys(db, store, ranges[store](type));
  const gone = existing.filter((key) => !fresh.has(key));
  await dbDeleteMany(db, store, gone);
  return changed.length + gone.length; // rows written or deleted
}

/**
 * Like `replaceRows`, but the rows are made `chunk` entries at a time (`makeRows(slice)`), written, and dropped: only the keys are
 * kept (to know what to delete afterwards). The row lists of a big catalog (one per entry and category, one per entry and genre)
 * never exist as one array. `extra` rows (few) are written at the end.
 */
async function replaceRowsChunked(db, store, type, entries, makeRows, { extra = [], chunk = BATCH_SIZE, full = false } = {}) {
  const before = full ? null : await snapshot(db, store, type);
  const fresh = new Set();
  let changes = 0;
  const write = (rows) => {
    const changed = before ? rows.filter((row) => before.get(row.key) !== JSON.stringify(row)) : rows;
    changes += changed.length;
    return dbPutMany(db, store, changed, BATCH_SIZE);
  };
  for (let i = 0; i < entries.length; i += chunk) {
    const rows = makeRows(entries.slice(i, i + chunk));
    rows.forEach((row) => fresh.add(row.key));
    await write(rows);
  }
  if (extra.length) {
    extra.forEach((row) => fresh.add(row.key));
    await write(extra);
  }
  const existing = before ? Array.from(before.keys()) : await dbGetAllKeys(db, store, ranges[store](type));
  const gone = existing.filter((key) => !fresh.has(key));
  await dbDeleteMany(db, store, gone);
  return changes + gone.length;
}

/** Entries + their per-category rows. Shared by the sync and by "exclusions changed". */
export async function writeEntries(db, type, all, { onBatch, groups = [], networks = [], full = false } = {}) {
  // Titles the provider lists but no longer serves (see unavailable.js) stay out of the catalog for a while.
  const unavailable = type === MediaType.SERIES ? await unavailableKeys(db) : new Set();
  const entries = unavailable.size ? all.filter((entry) => !unavailable.has(entry.key)) : all;
  let changes = await replaceRows(db, 'entries', type, entries, { onBatch, full });
  let liveAllRows = [];
  if (type === MediaType.LIVE) {
    // Live TV "show all": the groups plus the channels that are in none (they live in a pseudo category).
    liveAllRows = buildLiveAllRows(entries, groups, networks);
    changes += await replaceRows(db, 'groups', type, groups.concat(networks), { full }); // networks sit in the same store, keys `live:n…`
    await writeGuideIndex(db, buildGuideIndex(entries, groups)); // the rows of the programme guide, read by the guide page without the entries
  }
  changes += await replaceRowsChunked(db, 'entry_cat', type, entries, buildEntryCategoryRows, { extra: liveAllRows, full });
  // The provider's genres are not written for titles that already have TMDB's (they replace them).
  const tmdbKeys = await dbGetAllKeys(db, 'entry_genre_tmdb', ranges.entry_genre_tmdb(type));
  const withTmdb = new Set(tmdbKeys.filter((key) => key.endsWith('|tmdb')).map((key) => key.slice(0, key.indexOf('|'))));
  const tmdbOnly = Boolean(await dbGet(db, 'meta', 'genres:source')); // every title went through TMDB: the provider's genres are not kept
  changes += await replaceRowsChunked(db, 'entry_genre', type, entries, (batch) => (tmdbOnly ? [] : buildEntryGenreRows(withTmdb.size ? batch.filter((entry) => !withTmdb.has(entry.key)) : batch)), { full });
  // TMDB genres follow the metadata, not the sync: only forget the ones of titles that left the catalog.
  const present = new Set(entries.map((entry) => entry.key));
  const known = await dbGetAllKeys(db, 'entry_genre_tmdb', ranges.entry_genre_tmdb(type));
  const gone = known.filter((key) => !present.has(key.slice(0, key.indexOf('|'))));
  await dbDeleteMany(db, 'entry_genre_tmdb', gone);
  changes += gone.length;
  // Derived data (sidebar, search rows...) built on the old entries is no longer valid; with nothing changed it stays valid.
  if (changes || full) await bumpCatalogRev(db);
  return changes;
}

/** Deletes everything stored for one media type: the downloaded lists and categories, what is worked out from them, and the sync record. */
export async function removeCatalogType(db, type) {
  for (const store of ['items', 'entries', 'entry_cat', 'entry_genre', 'entry_genre_tmdb', 'groups', 'categories']) {
    await dbDeleteMany(db, store, await dbGetAllKeys(db, store, ranges[store](type)));
  }
  await dbDelete(db, 'meta', metaKey(type));
  if (type === MediaType.LIVE) await dbDelete(db, 'meta', GUIDE_INDEX_KEY);
  await bumpCatalogRev(db);
}

/**
 * Removes the unified catalog (what the app shows, catalogUnion.js): entries, their categories and genres, channel groups and networks,
 * the guide rows, the categories of the other providers. The downloaded lists stay: "work it out again" makes it from them, no download.
 */
export async function removeUnifiedCatalog(db) {
  for (const type of SYNC_ORDER) {
    for (const store of ['entries', 'entry_cat', 'entry_genre', 'entry_genre_tmdb', 'groups']) await dbDeleteMany(db, store, await dbGetAllKeys(db, store, ranges[store](type)));
    const categories = await dbGetAllRange(db, 'categories', ranges.categories(type).range);
    await dbDeleteMany(db, 'categories', categories.filter((row) => !ownCategories([row]).length).map((row) => row.key));
    const meta = await getSyncMeta(db, type);
    if (meta) await dbPut(db, 'meta', { ...meta, entryCount: 0, versionGroups: 0, versionedCount: 0, groupCount: 0, groupedCount: 0, networkCount: 0, networkedCount: 0 });
  }
  await dbDelete(db, 'meta', GUIDE_INDEX_KEY);
  await bumpCatalogRev(db);
}

/** Rebuilds the grid entries from the stored items (used when the excluded categories change). */
export async function rebuildEntries({ db, type, excludedCategories = new Set(), cleanTitles = true, grouping = DEFAULT_GROUPING, emit = () => {} }) {
  let items = await dbGetAllRange(db, 'items', IDBKeyRange.bound(`${type}:`, `${type}:\uffff`));
  if (excludedCategories.size) {
    // Hidden categories are not kept: drop what was stored for them before they were hidden.
    await dbDeleteMany(db, 'items', items.filter((item) => excludedCategories.has(item.categoryId)).map((item) => item.key));
    items = items.filter((item) => !excludedCategories.has(item.categoryId));
  }
  const union = await readUnion(db);
  if (isMember(union)) return 0; // a provider whose lists go into another one's catalog: no entries of its own
  // With other providers active, their lists join this one's (see catalogUnion.js); their categories are written with it.
  const others = await sourceLists(db, type);
  const all = others.items.length ? items.concat(others.items) : items;
  const entries = buildEntries(type, all, { excludedCategories, cleanTitles });
  const { groups, networks, report } = type === MediaType.LIVE ? buildLiveComposites(entries, all, excludedCategories, grouping) : { groups: [], networks: [], report: null };
  await writeEntries(db, type, entries, { groups, networks });
  if (report) await dbPut(db, 'meta', { key: NETWORK_REPORT_KEY, type, report });
  const own = ownCategories(await dbGetAllRange(db, 'categories', IDBKeyRange.bound(`${type}:`, `${type}:\uffff`)));
  await replaceRows(db, 'categories', type, own.concat(others.categories));
  const previous = (await getSyncMeta(db, type)) || { key: metaKey(type), type };
  await dbPut(db, 'meta', { ...previous, itemCount: items.length, unionItemCount: all.length, entryCount: entries.length, ...entryGroupCounts(entries), ...(type === MediaType.LIVE ? { layout: LIVE_LAYOUT, ...groupCounts(entries, groups, networks) } : {}) });
  await bumpCatalogRev(db);
  emit({ event: 'progress', mediaType: type, phase: 'rebuilt', done: entries.length, total: entries.length });
  return entries.length;
}

function categoryRows(type, categories) {
  return categories
    .filter((c) => c && c.category_id !== undefined && c.category_id !== null)
    .map((c, providerOrder) => ({
      providerOrder,
      key: `${type}:${c.category_id}`,
      type,
      id: String(c.category_id),
      name: String(c.category_name ?? ''),
      parentId: c.parent_id ? String(c.parent_id) : null,
    }));
}

/** Downloads, projects and stores one media type. */
export async function syncType({
  db,
  client,
  type,
  excludedCategories = new Set(),
  cleanTitles = true,
  grouping = DEFAULT_GROUPING,
  signal,
  emit = () => {},
  gate = () => Promise.resolve(),
  now = Date.now,
  retryDelays = retryPolicy.delays,
  full = false,
  search = null,
}) {
  const progress = (phase, extra = {}) => emit({ event: 'progress', mediaType: type, phase, ...extra });
  const started = now();

  throwIfAborted(signal);
  progress('categories');
  const retry = { delays: retryDelays, signal, gate, onRetry: (attempt, attempts) => progress('retry', { attempt, attempts }) };
  const categories = categoryRows(type, await loadWithRetries(() => client.getCategories(type, { signal }), retry));

  await gate();
  throwIfAborted(signal);
  progress('download');
  const downloadStart = now();
  const raw = await loadWithRetries(() => client.getStreams(type, { signal }), retry);
  const fetchMs = now() - downloadStart;

  const byKey = new Map();
  raw.forEach((row, providerOrder) => {
    const item = projectItem(type, row);
    if (item) byKey.set(item.key, { ...item, providerOrder });
  });
  const projected = Array.from(byKey.values());
  const categoryAdded = new Map();
  projected.forEach((item) => categoryAdded.set(item.categoryId, Math.max(categoryAdded.get(item.categoryId) || 0, item.added || 0)));
  categories.forEach((category) => { category.added = categoryAdded.get(category.id) || 0; });
  byKey.clear(); // the map and the list held every item twice
  const rawCount = raw.length;
  raw.length = 0; // let the big raw list be collected before the heavy writes

  // Never let a glitchy empty answer wipe a catalog we already have.
  const previous = await getSyncMeta(db, type);
  if (projected.length === 0 && previous && previous.itemCount > 0) {
    throw new AppError(ErrorCode.BAD_RESPONSE, 'The provider returned an empty list', { details: { rawCount } });
  }
  // Channels / titles of the categories the user hid are not kept at all: they do not count and cost no space.
  const items = excludedCategories.size ? projected.filter((item) => !excludedCategories.has(item.categoryId)) : projected;
  // What the details of titles listed without a TMDB id gave in earlier scans (catalogEnrich.js): applied before writing, so an unchanged
  // list stays unchanged.
  await applyEnrichment(db, type, items, { titleSearch: Boolean(search && search.tmdbKey) });

  const writeStart = now();
  const onBatch = async (done, total) => {
    progress('write', { done, total });
    throwIfAborted(signal);
    await gate();
  };
  const itemChanges = await replaceRows(db, 'items', type, items, { onBatch, full });
  const itemsMs = now() - writeStart;

  throwIfAborted(signal);
  progress('entries');
  const entriesStart = now();
  // A provider whose lists go into another one's catalog (catalogUnion.js) keeps only its lists: no entries, groups or genres here.
  const union = await readUnion(db);
  const member = isMember(union);
  const others = member ? { items: [], categories: [] } : await sourceLists(db, type);
  const all = others.items.length ? items.concat(others.items) : items;
  const entries = member ? [] : buildEntries(type, all, { excludedCategories, cleanTitles });
  const { groups, networks, report } = type === MediaType.LIVE && !member ? buildLiveComposites(entries, all, excludedCategories, grouping) : { groups: [], networks: [], report: null };
  const buildMs = now() - entriesStart;
  const itemCount = items.length;
  const unionItemCount = all.length;
  items.length = 0; // the entries hold what the grids need: the items are not kept in memory while the rows are written
  all.length = 0;
  projected.length = 0;
  // New or changed titles have only the provider's genres until TMDB has been through them; an unchanged list keeps TMDB's.
  if (itemChanges) await dbDelete(db, 'meta', 'genres:source');
  const entryChanges = member ? 0 : await writeEntries(db, type, entries, { groups, networks, full });
  if (report) await dbPut(db, 'meta', { key: NETWORK_REPORT_KEY, type, report });
  const entriesMs = now() - entriesStart;
  // A category list that came back empty while the titles did not (a glitch of the panel) keeps the categories we have: the titles still
  // point at them, and the sidebar would lose every category until the next sync.
  const keepCategories = categories.length === 0 && itemCount > 0 && previous && previous.categoryCount > 0;
  const categoryChanges = keepCategories ? 0 : await replaceRows(db, 'categories', type, categories.concat(others.categories), { full });
  const writeMs = now() - writeStart;

  const meta = {
    key: metaKey(type),
    type,
    lastSync: now(),
    genres: true,
    providerOrder: true,
    itemCount,
    unionItemCount,
    entryCount: entries.length,
    ...entryGroupCounts(entries),
    ...(type === MediaType.LIVE ? { layout: LIVE_LAYOUT, ...groupCounts(entries, groups, networks) } : {}),
    categoryCount: keepCategories ? previous.categoryCount : categories.length,
    excludedCount: excludedCategories.size,
    fetchMs,
    writeMs,
    itemsMs,
    entriesMs,
    buildMs,
    durationMs: now() - started,
    changes: itemChanges + entryChanges + categoryChanges, // rows written or deleted (0: the list did not change)
  };
  await dbPut(db, 'meta', meta);
  if (meta.changes || full) await bumpCatalogRev(db);
  progress('done', { done: itemCount, total: itemCount, meta });
  return meta;
}

/** Syncs several media types in order. A failing type does not stop the others, except auth/abort errors. */
export async function runSync({ db, client, types = SYNC_ORDER, excluded = {}, cleanTitles = true, grouping = DEFAULT_GROUPING, force = false, rewrite = false, rebuildTypes = [], signal, emit = () => {}, gate, now = Date.now, retryDelays, search = null }) {
  const results = [];
  for (const type of types) {
    try {
      throwIfAborted(signal);
      const stored = await getSyncMeta(db, type);
      const oldLayout = type === MediaType.LIVE && stored && stored.layout !== LIVE_LAYOUT; // lists of an older layout are downloaded again once
      const oldOrder = type === MediaType.LIVE && stored && !stored.providerOrder;
      if (!force && !oldLayout && !oldOrder && !shouldSync(stored, now())) {
        // The lists are fresh, but the catalog must be worked out again (another active provider's list changed, or the active ones).
        if (stored && rebuildTypes.includes(type)) {
          await rebuildEntries({ db, type, excludedCategories: excluded[type] || new Set(), cleanTitles, grouping: type === MediaType.LIVE ? grouping : undefined, emit });
          results.push({ type, rebuilt: true });
          continue;
        }
        emit({ event: 'progress', mediaType: type, phase: 'skipped' });
        results.push({ type, skipped: true });
        continue;
      }
      const meta = await syncType({ db, client, type, excludedCategories: excluded[type] || new Set(), cleanTitles, grouping, signal, emit, gate, now, retryDelays, full: rewrite, search });
      results.push({ type, meta });
    } catch (err) {
      const error = toAppError(err);
      emit({ event: 'progress', mediaType: type, phase: 'error', code: error.code, message: error.message });
      results.push({ type, error: error.code });
      if (error.code === ErrorCode.ABORTED || error.severity === Severity.BLOCKING) break;
    }
  }
  return results;
}

/**
 * Entry point shared by the Web Worker and the main-thread fallback:
 * opens the provider database, checks the account, syncs, and always ends with a `done` event.
 */
export async function runSyncForProvider({ provider, types, excluded, cleanTitles = true, grouping = DEFAULT_GROUPING, force, rewrite = false, rebuildTypes = [], signal, emit = () => {}, gate, openDb = openProviderDb, makeClient, search = null }) {
  let db = null;
  let results = [];
  let failure = null;
  try {
    const client = makeClient ? makeClient(provider) : createProviderClient(provider);
    emit({ event: 'progress', mediaType: null, phase: 'auth' });
    const auth = await client.authenticate();
    emit({ event: 'account', expiresAt: (auth && auth.user && auth.user.expiresAt) || null, allowedFormats: (auth && auth.user && auth.user.allowedFormats) || [] });
    db = await openDb(provider.id);
    results = await runSync({ db, client, types, excluded, cleanTitles, grouping, force, rewrite, rebuildTypes, signal, emit, gate, search });
  } catch (err) {
    const error = toAppError(err);
    failure = { code: error.code, message: error.message };
    if (error.details && error.details.expiresAt) emit({ event: 'account', expiresAt: error.details.expiresAt }); // expired account: still show the date
    emit({ event: 'progress', mediaType: null, phase: 'error', code: error.code, message: error.message });
  } finally {
    if (db) db.close();
  }
  const outcome = { event: 'done', results, error: failure };
  emit(outcome);
  return outcome;
}
