import { openAppDb } from '../../src/db/appDb.js';
import { createFavoritesService } from '../../src/services/favorites.js';
import { createTraktFavorites } from '../../src/services/traktFavorites.js';
import { kvGet } from '../../src/db/kv.js';

let sequence = 0;
async function setup() {
  const db = await openAppDb(`trakt-favorites-${++sequence}`);
  let remote = new Set(['movie:t2', 'series:t3']);
  const trakt = {
    enabled: true,
    isConnected: jest.fn(async () => true),
    account: jest.fn(async () => 'alice'),
    watchlist: jest.fn(async () => [...remote].map((key) => ({ type: key.split(':')[0], id: Number(key.split(':t')[1]) }))),
    updateWatchlist: jest.fn(async (keys, remove) => keys.forEach((key) => remove ? remote.delete(key) : remote.add(key))),
  };
  const favorites = createFavoritesService({ db });
  const sync = createTraktFavorites({ db, trakt, favorites });
  return { db, trakt, favorites, sync, remote, keys: async () => (await favorites.listTitles('p')).map((item) => item.entryKey).sort() };
}

test('off by default: local favorites work and no watchlist is read or changed', async () => {
  const { sync, favorites, keys, trakt } = await setup();
  await favorites.toggle('p', 'movie:t1', 'movie');
  expect(await sync.isEnabled()).toBe(false);
  await sync.sync();
  expect(await keys()).toEqual(['movie:t1']);
  expect(trakt.watchlist).not.toHaveBeenCalled();
  expect(trakt.updateWatchlist).not.toHaveBeenCalled();
});

test('first sync merges; later additions and removals propagate both ways; other favorites stay local', async () => {
  const { sync, favorites, keys, remote, trakt } = await setup();
  await favorites.toggle('p', 'movie:t1', 'movie');
  await favorites.toggle('p', 'movie:i9', 'movie');
  await favorites.toggle('p', 'live:t8', 'live');
  await favorites.toggleFilter('p', { kind: 'genre', type: 'movie', id: 'drama', name: 'Drama' });
  await sync.setEnabled(true);
  expect(await keys()).toEqual(['live:t8', 'movie:i9', 'movie:t1', 'movie:t2', 'series:t3']);
  expect([...remote].sort()).toEqual(['movie:t1', 'movie:t2', 'series:t3']);
  await favorites.toggle('p', 'movie:t1', 'movie');
  await favorites.toggle('p', 'movie:t4', 'movie');
  remote.delete('movie:t2');
  remote.add('series:t5');
  await sync.sync();
  expect(await keys()).toEqual(['live:t8', 'movie:i9', 'movie:t4', 'series:t3', 'series:t5']);
  expect([...remote].sort()).toEqual(['movie:t4', 'series:t3', 'series:t5']);
  expect(await favorites.listFilters('p')).toHaveLength(1);
  trakt.updateWatchlist.mockClear();
  await sync.sync();
  expect(trakt.updateWatchlist).not.toHaveBeenCalled();
});

test('disable keeps lists; disconnected or different account does not sync', async () => {
  const { sync, favorites, keys, trakt, remote } = await setup();
  await sync.setEnabled(true);
  await sync.setEnabled(false);
  const saved = await keys();
  await favorites.toggle('p', 'movie:t4', 'movie');
  await sync.sync();
  expect(remote.has('movie:t4')).toBe(false);
  expect(await keys()).toEqual([...saved, 'movie:t4'].sort());
  await sync.setEnabled(true);
  trakt.watchlist.mockClear();
  trakt.account.mockResolvedValue('bob');
  await sync.sync();
  expect(trakt.watchlist).not.toHaveBeenCalled();
  trakt.isConnected.mockResolvedValue(false);
  await sync.sync();
  await expect(sync.setEnabled(true)).rejects.toThrow('Connect Trakt');
});

test('failed reads and writes preserve local favorites and the successful baseline for retry', async () => {
  const { sync, db, favorites, keys, trakt, remote } = await setup();
  await sync.setEnabled(true);
  const baseline = await kvGet(db, 'trakt.favoritesSync');
  trakt.watchlist.mockRejectedValueOnce(new Error('offline'));
  await expect(sync.sync()).rejects.toThrow('offline');
  expect(await keys()).toEqual(['movie:t2', 'series:t3']);
  await favorites.toggle('p', 'movie:t4', 'movie');
  trakt.updateWatchlist.mockRejectedValueOnce(new Error('rate limit'));
  await expect(sync.sync()).rejects.toThrow('rate limit');
  expect((await kvGet(db, 'trakt.favoritesSync')).baseline).toEqual(baseline.baseline);
  await sync.sync();
  expect(remote.has('movie:t4')).toBe(true);
});

test('a local edit during a request survives and is sent in the next sync', async () => {
  const { sync, favorites, keys, trakt, remote } = await setup();
  await sync.setEnabled(true);
  remote.delete('movie:t2');
  const read = trakt.watchlist.getMockImplementation();
  trakt.watchlist.mockImplementationOnce(async () => {
    await favorites.toggle('p', 'movie:t4', 'movie');
    return read();
  });
  await sync.sync();
  expect(await keys()).toEqual(['movie:t4', 'series:t3']);
  await sync.sync();
  expect(remote.has('movie:t4')).toBe(true);
});

test('disabling while reading prevents uploads and local mutations', async () => {
  const { sync, favorites, keys, trakt } = await setup();
  await sync.setEnabled(true);
  await favorites.toggle('p', 'movie:t4', 'movie');
  trakt.updateWatchlist.mockClear();
  trakt.watchlist.mockImplementationOnce(async () => {
    await sync.setEnabled(false);
    return [];
  });
  await sync.sync();
  expect(trakt.updateWatchlist).not.toHaveBeenCalled();
  expect(await keys()).toEqual(['movie:t2', 'movie:t4', 'series:t3']);
  expect(await sync.isEnabled()).toBe(false);
});


test('a failed first upload retains local removal intent across restart', async () => {
  const { sync, db, favorites, keys, trakt, remote } = await setup();
  await favorites.toggle('p', 'movie:t1', 'movie');
  trakt.updateWatchlist.mockImplementationOnce(async (items) => {
    items.forEach((key) => remote.add(key));
    throw new Error('response lost');
  });
  await expect(sync.setEnabled(true)).rejects.toThrow('response lost');
  await favorites.toggle('p', 'movie:t1', 'movie');
  const restarted = createTraktFavorites({ db, trakt, favorites });
  await restarted.sync();
  expect(remote.has('movie:t1')).toBe(false);
  expect(await keys()).toEqual(['movie:t2', 'series:t3']);
});

test('unmatched titles stay local without blocking other titles or repeated syncs', async () => {
  const { sync, db, favorites, keys, trakt, remote } = await setup();
  await favorites.toggle('p', 'movie:t9', 'movie');
  await favorites.toggle('p', 'movie:t4', 'movie');
  trakt.updateWatchlist.mockImplementation(async (items, remove) => {
    items.filter((key) => key !== 'movie:t9').forEach((key) => remove ? remote.delete(key) : remote.add(key));
    return items.filter((key) => key === 'movie:t9');
  });
  await sync.setEnabled(true);
  expect(await keys()).toEqual(['movie:t2', 'movie:t4', 'movie:t9', 'series:t3']);
  expect(remote.has('movie:t4')).toBe(true);
  remote.delete('movie:t2');
  remote.add('movie:t5');
  trakt.updateWatchlist.mockClear();
  const restarted = createTraktFavorites({ db, trakt, favorites });
  await restarted.sync();
  expect(await keys()).toEqual(['movie:t4', 'movie:t5', 'movie:t9', 'series:t3']);
  expect(trakt.updateWatchlist).not.toHaveBeenCalled();
  await favorites.toggle('p', 'movie:t9', 'movie');
  await restarted.sync();
  expect(await keys()).not.toContain('movie:t9');
  expect((await kvGet(db, 'trakt.favoritesSync')).unmatched).toEqual([]);
});
