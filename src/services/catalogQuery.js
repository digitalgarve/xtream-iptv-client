import { compareCatalog } from './catalogOrder.js';
import { requestToPromise } from '../core/idb.js';
import { isCompositeKey, NETWORK_PREFIX, LIVE_ALL } from './liveGrouping.js';
import { loadSearchRows, mergeCandidates } from './searchIndex.js';

export { LIVE_ALL };

/** Grouped live channels are in their own store; every other entry is in `entries`. */
const storeOf = (key) => (isCompositeKey(key) ? 'groups' : 'entries');

const MAX_ADDED = Number.MAX_SAFE_INTEGER;

/**
 * What this profile must not see (a kids profile: adult titles), applied by every read of the catalog below: the keys of the entries
 * (titles, channel groups, networks left without a channel) and the keys of the categories (`type:id`). Null: nothing hidden (no cost).
 */
let hidden = null;
let hiddenCategories = null;
export function setHidden(next) {
  hidden = next && next.keys && next.keys.size ? next.keys : null;
  hiddenCategories = next && next.categories && next.categories.size ? next.categories : null;
}
/** Is this entry key hidden from the profile? */
export const isHidden = (key) => Boolean(hidden && hidden.has(key));
/** The keys the profile may see. */
export const visibleKeys = (keys) => (hidden ? keys.filter((key) => !hidden.has(key)) : keys);
const categoryKey = (row) => row.key || `${row.type}:${row.id}`;

/** Categories of one type in the selected order (alphabetical by default). */
export async function listCategories(db, type, { all: everything = false, sort = 'alphabetical' } = {}) {
  const tx = db.transaction('categories', 'readonly');
  let all = await requestToPromise(tx.objectStore('categories').getAll(IDBKeyRange.bound(`${type}:`, `${type}:￿`)));
  if (hiddenCategories && !everything) all = all.filter((row) => !hiddenCategories.has(categoryKey(row)));
  return all.sort(compareCatalog(sort));
}

/**
 * One page of grid entries, newest first.
 * - without `categoryId`: walks `entries` by (type, added);
 * - with `categoryId`: walks `entry_cat` by (type, category, added) and joins the entries.
 * Reads `limit + 1` rows to know whether another page exists, without counting anything.
 */
export function pageEntries(db, { type, categoryId = null, offset = 0, limit = 21 }) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['entries', 'entry_cat'], 'readonly');
    const useCategory = categoryId !== null && categoryId !== undefined;
    const source = useCategory
      ? tx.objectStore('entry_cat').index('byCatAdded')
      : tx.objectStore('entries').index('byTypeAdded');
    const range = useCategory
      ? IDBKeyRange.bound([type, String(categoryId), 0], [type, String(categoryId), MAX_ADDED])
      : IDBKeyRange.bound([type, 0], [type, MAX_ADDED]);
    const rows = [];
    let skipped = offset === 0;
    let toSkip = offset; // with hidden entries the offset counts the visible rows only: walked one by one
    const request = source.openCursor(range, 'prev');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (hidden) {
        const key = useCategory ? cursor.value.entryKey : cursor.value.key;
        if (hidden.has(key)) {
          cursor.continue();
          return;
        }
        if (toSkip > 0) {
          toSkip -= 1;
          cursor.continue();
          return;
        }
        rows.push(cursor.value);
        if (rows.length <= limit) cursor.continue();
        return;
      }
      if (!skipped) {
        skipped = true;
        cursor.advance(offset);
        return;
      }
      rows.push(cursor.value);
      if (rows.length <= limit) cursor.continue();
    };
    tx.onerror = () => reject(tx.error);
    tx.oncomplete = async () => {
      try {
        const hasMore = rows.length > limit;
        const wanted = rows.slice(0, limit);
        if (!useCategory) {
          resolve({ entries: wanted, hasMore });
          return;
        }
        const readTx = db.transaction(['entries', 'groups'], 'readonly');
        const entries = await Promise.all(wanted.map((row) => requestToPromise(readTx.objectStore(storeOf(row.entryKey)).get(row.entryKey))));
        resolve({ entries: entries.filter(Boolean), hasMore });
      } catch (err) {
        reject(err);
      }
    };
  });
}

/**
 * Every channel / group of Live TV in the order of "show all" (networks first, then groups, then channels, newest first in each), each
 * network replaced by its channels and groups in its own order: the sequence the player's previous / next channel buttons walk.
 * An explicit sort orders channels and quality groups together; category views keep individual streams.
 * Without a sort, the legacy sequence reads only keys plus the network rows.
 */
export async function liveSequence(db, sort = null, categoryId = null, recentKeys = []) {
  if (sort) {
    const tx = db.transaction(['entries', 'groups'], 'readonly');
    const [entries, groups] = await Promise.all([
      requestToPromise(tx.objectStore('entries').index('byTypeAdded').getAll(IDBKeyRange.bound(['live', 0], ['live', MAX_ADDED]))),
      requestToPromise(tx.objectStore('groups').getAll()),
    ]);
    // Provider categories contain individual streams; Show all keeps quality groups, with networks opened up.
    const rows = categoryId !== null
      ? entries.filter((row) => (row.categoryIds || []).includes(String(categoryId)))
      : entries.filter((row) => !row.groupKey).concat(groups.filter((row) => !row.isNetwork));
    const recent = new Map(recentKeys.map((key, index) => [key, index]));
    const rank = (row) => Math.min(recent.get(row.key) ?? Infinity, ...(row.memberIds || []).map((id) => recent.get(`live:i${id}`) ?? Infinity));
    const compare = compareCatalog(sort);
    return rows.filter((row) => !isHidden(row.key)).sort((a, b) => {
      const aRank = rank(a);
      const bRank = rank(b);
      return aRank === bRank ? compare(a, b) : aRank - bRank;
    }).map((row) => row.key);
  }
  const keys = await new Promise((resolve, reject) => {
    const out = [];
    const tx = db.transaction('entry_cat', 'readonly');
    const request = tx.objectStore('entry_cat').index('byCatAdded').openCursor(IDBKeyRange.bound(['live', LIVE_ALL, 0], ['live', LIVE_ALL, MAX_ADDED]), 'prev');
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (!isHidden(cursor.value.entryKey)) out.push(cursor.value.entryKey);
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  });
  const sequence = [];
  for (const key of keys) {
    if (key.indexOf(NETWORK_PREFIX) !== 0) sequence.push(key);
    else {
      const network = await getEntry(db, key).catch(() => null);
      visibleKeys(network ? network.memberKeys || [] : []).forEach((member) => sequence.push(member));
    }
  }
  return sequence;
}

/** The key `delta` steps from `key` in a sequence (wrapping at the ends); a channel inside a group counts as its group. Null when not there. */
export function neighborKey(sequence, key, delta, groupKey = null) {
  if (!sequence.length) return null;
  let i = sequence.indexOf(key);
  if (i < 0 && groupKey) i = sequence.indexOf(groupKey);
  if (i < 0) return null;
  const n = sequence.length;
  return sequence[(((i + delta) % n) + n) % n];
}

/** The networks of Live TV, alphabetical: [{ key, name, icon, memberKeys, manualKeys, channelCount }]. */
export async function listNetworks(db) {
  let all = await requestToPromise(db.transaction('groups', 'readonly').objectStore('groups').getAll(IDBKeyRange.bound(NETWORK_PREFIX, `${NETWORK_PREFIX}\uffff`)));
  if (hidden) all = all.filter((n) => !hidden.has(n.key)).map((n) => ({ ...n, memberKeys: visibleKeys(n.memberKeys || []) }));
  return all.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/** One grid entry by key (`movie:t603`, `series:i12`...). */
export async function getEntry(db, key) {
  if (isHidden(key)) return undefined; // as if it were not in the catalog
  const store = storeOf(key);
  return requestToPromise(db.transaction(store, 'readonly').objectStore(store).get(key));
}

/**
 * Channels to merge with: the groups first (flagged `group`), then the channels that are in none.
 * `skipId` is the channel being merged. Returns [{ key, name, icon, group, memberId, count }].
 */
export function createMergeSearch(db, skipId, inWorker = null) {
  let cache = null;
  const load = () => {
    if (!cache) cache = loadSearchRows(db, ['live']);
    return cache;
  };
  return async (query, limit = 30) => {
    // The search worker already holds the rows: nothing is read on the UI thread. Without it (or when it fails) the rows are read here.
    const found = inWorker ? await inWorker(query, limit).catch(() => null) : null;
    if (found) return found;
    return mergeCandidates(await load(), query, { limit, skipId });
  };
}

const GENRE_STORES = ['entry_genre', 'entry_genre_tmdb'];

/** Distinct genres of one type present in the catalog (provider and TMDB spellings already merged): [{ key, name }]. */
export function listGenres(db, type) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(GENRE_STORES, 'readonly');
    const found = new Map();
    GENRE_STORES.forEach((storeName) => {
      const request = tx.objectStore(storeName).index('byGenreAdded').openCursor(IDBKeyRange.bound([type], [type, []]));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const row = cursor.value;
        if (row.genreKey && !found.has(row.genreKey)) found.set(row.genreKey, { key: row.genreKey, name: row.name });
        cursor.continue([type, `${row.genreKey}\u0000`]); // jump to the next genre
      };
    });
    tx.onerror = () => reject(tx.error);
    tx.oncomplete = () => resolve(Array.from(found.values()));
  });
}

/** Genres of one entry (provider and TMDB sources merged): [{ key, name }]. */
export async function entryGenres(db, entryKey) {
  const range = IDBKeyRange.bound(`${entryKey}|`, `${entryKey}|\uffff`);
  const lists = await Promise.all(GENRE_STORES.map((name) => requestToPromise(db.transaction(name, 'readonly').objectStore(name).getAll(range))));
  const out = new Map();
  lists.forEach((rows) => rows.forEach((row) => row.genreKey && !out.has(row.genreKey) && out.set(row.genreKey, { key: row.genreKey, name: row.name })));
  return Array.from(out.values());
}

/** Entry keys of a genre, newest first, from both sources without duplicates. */
export async function genreEntryKeys(db, type, genreKey) {
  const range = IDBKeyRange.bound([type, genreKey, 0], [type, genreKey, MAX_ADDED]);
  const lists = await Promise.all(
    GENRE_STORES.map((name) => requestToPromise(db.transaction(name, 'readonly').objectStore(name).index('byGenreAdded').getAll(range))),
  );
  const byKey = new Map();
  lists.forEach((rows) => rows.forEach((row) => byKey.set(row.entryKey, row.added)));
  return visibleKeys(Array.from(byKey.keys())).sort((a, b) => byKey.get(b) - byKey.get(a) || (a < b ? -1 : 1));
}

/** Titles per genre key of one type (both sources, no duplicates): Map(genreKey → count). */
export async function genreCounts(db, type) {
  const range = IDBKeyRange.bound([type], [type, []]);
  const lists = await Promise.all(GENRE_STORES.map((name) => requestToPromise(db.transaction(name, 'readonly').objectStore(name).index('byGenreAdded').getAll(range))));
  const sets = new Map();
  lists.forEach((rows) =>
    rows.forEach((row) => {
      if (!row.genreKey || isHidden(row.entryKey)) return;
      if (!sets.has(row.genreKey)) sets.set(row.genreKey, new Set());
      sets.get(row.genreKey).add(row.entryKey);
    }),
  );
  return new Map(Array.from(sets, ([key, set]) => [key, set.size]));
}

/** How many entries a browse view holds (for "page X of Y"): all of a type, or one category. */
export function countEntries(db, { type, categoryId = null }) {
  const useCategory = categoryId !== null && categoryId !== undefined;
  const store = useCategory ? 'entry_cat' : 'entries';
  const index = db.transaction(store, 'readonly').objectStore(store).index(useCategory ? 'byCatAdded' : 'byTypeAdded');
  const range = useCategory ? IDBKeyRange.bound([type, String(categoryId), 0], [type, String(categoryId), MAX_ADDED]) : IDBKeyRange.bound([type, 0], [type, MAX_ADDED]);
  if (!hidden) return requestToPromise(index.count(range));
  // Something hidden: the visible rows counted one by one.
  return new Promise((resolve, reject) => {
    let count = 0;
    const request = index.openCursor(range);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(count);
        return;
      }
      if (!hidden.has(useCategory ? cursor.value.entryKey : cursor.value.key)) count += 1;
      cursor.continue();
    };
  });
}

