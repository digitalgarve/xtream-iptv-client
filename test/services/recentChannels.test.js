import { recentChannelKeys } from '../../src/services/recentChannels.js';
import { WatchStore, watchKey } from '../../src/services/watchStore.js';
import { openAppDb } from '../../src/db/appDb.js';

test('history is newest first, limited to ten, and isolated by profile and provider', async () => {
  const db = await openAppDb('recent-channel-history');
  const store = new WatchStore(db);
  for (let id = 1; id <= 12; id++) {
    const entryKey = `live:i${id}`;
    await store.save({ key: watchKey('p', entryKey), entryKey, providerId: 'p', type: 'live', position: 0, duration: 0 }, id);
  }
  await store.save({ key: 'other', entryKey: 'live:i99', providerId: 'other', type: 'live' }, 100);
  await store.save({ key: 'movie', entryKey: 'movie:i1', providerId: 'p', type: 'movie' }, 101);
  expect(await recentChannelKeys(store, 'p')).toEqual(Array.from({ length: 10 }, (_, i) => `live:i${12 - i}`));
  expect(await store.recent({ providerId: 'p', onlyUnfinished: true })).toEqual([]);
  const otherDb = await openAppDb('recent-channel-other-profile');
  expect(await recentChannelKeys(new WatchStore(otherDb), 'p')).toEqual([]);
  expect(await recentChannelKeys(null, 'p')).toEqual([]);
  db.close(); otherDb.close();
});
