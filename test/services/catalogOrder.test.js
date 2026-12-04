import { openProviderDb } from '../../src/db/providerDb.js';
import { dbPutMany, dbGet } from '../../src/core/idb.js';
import { syncType, rebuildEntries, runSync } from '../../src/services/catalogSync.js';
import { liveSequence, listCategories, setHidden } from '../../src/services/catalogQuery.js';
import { readGuideIndex } from '../../src/services/guideIndex.js';
import { compareCatalog, memberOrder } from '../../src/services/catalogOrder.js';
import { SettingsService } from '../../src/services/settings.js';
import { openAppDb } from '../../src/db/appDb.js';

let n = 0;
const grouping = { enabled: false, networks: { enabled: false } };
async function seed() {
  const db = await openProviderDb(`sort-${++n}`);
  const client = {
    getCategories: async () => [
      { category_id: '9', category_name: 'Zulu' },
      { category_id: '2', category_name: 'Alpha' },
      { category_id: '5', category_name: 'Beta' },
    ],
    getStreams: async () => [
      { stream_id: 90, name: 'Zulu', category_id: '9', added: '10', epg_channel_id: 'z' },
      { stream_id: 20, name: 'Alpha', category_id: '2', added: '20', epg_channel_id: 'a' },
      { stream_id: 50, name: 'Beta', category_id: '5', added: '30', epg_channel_id: 'b' },
      { stream_id: 91, name: 'Able', category_id: '9', added: '11', epg_channel_id: 'ab' },
    ],
  };
  await syncType({ db, client, type: 'live', grouping });
  return { db, client };
}

test('provider, alphabetical and newest orders survive import and rebuild, including guide and category streams', async () => {
  const { db } = await seed();
  for (let pass = 0; pass < 2; pass++) {
    expect(await liveSequence(db, 'provider')).toEqual(['live:i90', 'live:i20', 'live:i50', 'live:i91']);
    expect(await liveSequence(db, 'alphabetical')).toEqual(['live:i91', 'live:i20', 'live:i50', 'live:i90']);
    expect(await liveSequence(db, 'newest')).toEqual(['live:i50', 'live:i20', 'live:i91', 'live:i90']);
    expect(await liveSequence(db, 'provider', '9')).toEqual(['live:i90', 'live:i91']);
    expect(await liveSequence(db, 'alphabetical', '9')).toEqual(['live:i91', 'live:i90']);
    expect((await listCategories(db, 'live', { sort: 'provider' })).map((r) => r.id)).toEqual(['9', '2', '5']);
    expect((await listCategories(db, 'live', { sort: 'newest' })).map((r) => r.id)).toEqual(['5', '2', '9']);
    expect((await listCategories(db, 'live', { sort: 'alphabetical' })).map((r) => r.id)).toEqual(['2', '5', '9']);
    expect((await readGuideIndex(db, 'provider')).map((r) => r.key)).toEqual(await liveSequence(db, 'provider'));
    await rebuildEntries({ db, type: 'live', grouping });
  }
  db.close();
});

test('sort keeps parental exclusions and groups; network containers do not become channels', async () => {
  const { db } = await seed();
  await dbPutMany(db, 'entries', [{ ...(await dbGet(db, 'entries', 'live:i90')), groupKey: 'live:gZulu' }]);
  await dbPutMany(db, 'groups', [
    { key: 'live:gZulu', name: 'Zulu', providerOrder: 0, added: 10 },
    { key: 'live:nZulu', name: 'Zulu', isNetwork: true, memberKeys: ['live:gZulu'] },
  ]);
  setHidden({ keys: new Set(['live:i20']), categories: new Set(['live:2']) });
  try {
    expect(await liveSequence(db, 'provider')).toEqual(['live:gZulu', 'live:i50', 'live:i91']);
    expect((await listCategories(db, 'live', { sort: 'provider' })).map((r) => r.id)).toEqual(['9', '5']);
  } finally {
    setHidden(null);
    db.close();
  }
});

test('provider positions stay within their provider; a group uses the first member, old rows sort last', () => {
  const rows = [{ slot: 2, providerOrder: 0 }, { providerOrder: 3 }, { providerOrder: 1 }, { name: 'Old' }];
  expect(rows.slice().sort(compareCatalog('provider'))).toEqual([rows[2], rows[1], rows[3], rows[0]]);
  expect(memberOrder(rows.slice(0, 3).map((item) => ({ item })))).toEqual({ providerOrder: 1, slot: 0 });
});

test('a catalog without saved provider positions is downloaded once even if still fresh', async () => {
  const { db, client } = await seed();
  const meta = await dbGet(db, 'meta', 'sync:live');
  await dbPutMany(db, 'meta', [{ ...meta, providerOrder: false }]);
  const refreshed = await runSync({ db, client, types: ['live'], grouping });
  expect(refreshed[0].meta.providerOrder).toBe(true);
  expect((await runSync({ db, client, types: ['live'], grouping }))[0].skipped).toBe(true);
  db.close();
});

test('sort settings persist independently and reject unknown values', async () => {
  const db = await openAppDb();
  const settings = new SettingsService(db);
  await settings.update({ liveChannelSort: 'provider', liveCategorySort: 'newest' });
  expect(await settings.get()).toMatchObject({ liveChannelSort: 'provider', liveCategorySort: 'newest' });
  expect(await settings.update({ liveChannelSort: 'invalid' })).toMatchObject({ liveChannelSort: 'newest', liveCategorySort: 'newest' });
  db.close();
});

test('recent channels come first without duplicates; the remaining order, category and parental filters stay intact', async () => {
  const { db } = await seed();
  const recent = ['live:i20', 'live:i90', 'live:i999'];
  expect(await liveSequence(db, 'newest', null, recent)).toEqual(['live:i20', 'live:i90', 'live:i50', 'live:i91']);
  expect(await liveSequence(db, 'alphabetical', '9', recent)).toEqual(['live:i90', 'live:i91']);
  await dbPutMany(db, 'entries', [{ ...(await dbGet(db, 'entries', 'live:i20')), groupKey: 'live:gAlpha' }]);
  await dbPutMany(db, 'groups', [{ key: 'live:gAlpha', name: 'Alpha', added: 20, memberIds: [20, 21] }]);
  expect(await liveSequence(db, 'newest', null, ['live:i21', 'live:i20'])).toEqual(['live:gAlpha', 'live:i50', 'live:i91', 'live:i90']);
  setHidden({ keys: new Set(['live:gAlpha']) });
  try {
    expect(await liveSequence(db, 'newest', null, recent)).toEqual(['live:i90', 'live:i50', 'live:i91']);
  } finally { setHidden(null); db.close(); }
});
