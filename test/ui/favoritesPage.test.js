import { createFavoritesPage } from '../../src/ui/pages/favoritesPage.js';
import { visibleFavorites } from '../../src/services/favoriteEntries.js';
import { FocusManager, FocusZone } from '../../src/ui/focus/FocusManager.js';
import { ListModel } from '../../src/ui/focus/models.js';

jest.mock('../../src/services/favoriteEntries.js', () => ({ visibleFavorites: jest.fn() }));
beforeEach(() => jest.clearAllMocks());
const flush = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
const entry = (id) => ({ key: `movie:t${id}`, type: 'movie', name: `Movie ${id}` });
function setup() {
  let finish;
  const ctx = {
    active: { get: async () => ({ provider: { id: 'p' } }) },
    focus: new FocusManager(),
    openEntry: jest.fn(),
    syncFavorites: jest.fn(() => new Promise((resolve) => { finish = resolve; })),
  };
  visibleFavorites.mockResolvedValue([entry(1), entry(2)]);
  const page = createFavoritesPage(ctx);
  return { ctx, page, finish: () => finish() };
}

test('renders local favorites while sync is stalled, then preserves the selected title on refresh', async () => {
  const { ctx, page, finish } = setup();
  await page.mount();
  expect(page.el.textContent).toContain('Movie 1');
  expect(ctx.syncFavorites).toHaveBeenCalledTimes(1);
  ctx.focus.focus('favorites-movie', 1);
  visibleFavorites.mockResolvedValue([entry(3), entry(1), entry(2)]);
  finish();
  await flush();
  expect(page.el.textContent).toContain('Movie 3');
  expect(ctx.focus.activeId).toBe('favorites-movie');
  expect(ctx.focus.active.index).toBe(2);
  ctx.focus.active.onActivate(2);
  expect(ctx.openEntry).toHaveBeenCalledWith(entry(2), { section: 'favorites' });
  page.destroy();
});

test('a background refresh leaves focus on the top bar', async () => {
  const { ctx, page, finish } = setup();
  const button = document.createElement('button');
  ctx.focus.register(new FocusZone({ id: 'topbar', nodes: () => [button], model: new ListModel({ getCount: () => 1 }) }));
  await page.mount();
  ctx.focus.focus('topbar', 0);
  finish();
  await flush();
  expect(ctx.focus.activeId).toBe('topbar');
  page.destroy();
});

test('sync failure leaves local favorites usable; completed sync cannot refresh a destroyed page', async () => {
  const { page, finish } = setup();
  await page.mount();
  page.destroy();
  finish();
  await flush();
  expect(visibleFavorites).toHaveBeenCalledTimes(1);
  const next = setup();
  next.ctx.syncFavorites.mockRejectedValue(new Error('offline'));
  await next.page.mount();
  await flush();
  expect(next.page.el.textContent).toContain('Movie 1');
  next.page.destroy();
});

test('favorites work without a Trakt sync hook', async () => {
  const { ctx, page } = setup();
  delete ctx.syncFavorites;
  await page.mount();
  expect(page.el.textContent).toContain('Movie 1');
  page.destroy();
});
