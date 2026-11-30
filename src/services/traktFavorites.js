import { kvGet, kvSet, kvDelete } from '../db/kv.js';

const KEY = 'trakt.favoritesSync';
const titleKey = (key) => /^(movie|series):t[1-9]\d*$/.test(key);

/** Opt-in, per-profile/account alignment. First run merges; subsequent runs propagate changes to the last successful snapshot. */
export function createTraktFavorites({ db, trakt, favorites, onUpdated = () => {} }) {
  let pending = null;
  let again = false;
  let generation = 0;

  async function run() {
    const stamp = generation;
    const state = await kvGet(db, KEY, null);
    if (!state || !trakt.enabled || !(await trakt.isConnected())) return;
    if (state.account !== await trakt.account()) return;
    const local = new Set((await favorites.listTitles('')).map((item) => item.entryKey).filter(titleKey));
    const items = await trakt.watchlist();
    if (!items) throw new Error('Trakt watchlist unavailable');
    const remote = new Set(items.map(({ type, id }) => `${type}:t${id}`));
    const unmatched = new Set((state.unmatched || []).filter((key) => local.has(key) && !remote.has(key)));
    const baseline = state.baseline && new Set(state.baseline);
    const target = new Set();
    for (const key of new Set([...(baseline || []), ...local, ...remote])) {
      const keep = !baseline ? local.has(key) || remote.has(key) : local.has(key) !== baseline.has(key) ? local.has(key) : remote.has(key);
      if (keep) target.add(key);
    }
    // A failed batch keeps its intent, including local edits made before the retry.
    if (state.pending) {
      target.clear();
      state.pending.target.forEach((key) => target.add(key));
      const previous = new Set(state.pending.local);
      for (const key of new Set([...previous, ...local])) {
        if (local.has(key) === previous.has(key)) continue;
        if (local.has(key)) target.add(key);
        else target.delete(key);
      }
      // Preserve remote additions made since the failed attempt.
      const previousRemote = new Set(state.pending.remote);
      remote.forEach((key) => { if (!previousRemote.has(key) && !state.pending.target.includes(key)) target.add(key); });
    }
    unmatched.forEach((key) => target.add(key));
    const stillEnabled = async () => stamp === generation && (await kvGet(db, KEY, null))?.account === state.account;
    if (!(await stillEnabled()) || stamp !== generation) return;
    await kvSet(db, KEY, { ...state, pending: { local: Array.from(local), remote: Array.from(remote), target: Array.from(target) } });
    for (const remove of [false, true]) {
      const keys = Array.from(remove ? remote : target).filter((key) => !(remove ? target : remote).has(key) && !unmatched.has(key));
      for (let i = 0; i < keys.length; i += 100) {
        if (!(await stillEnabled())) return;
        const missing = await trakt.updateWatchlist(keys.slice(i, i + 100), remove);
        if (!remove) (missing || []).forEach((key) => unmatched.add(key));
      }
    }
    if (!(await stillEnabled())) return;
    await favorites.applyWatchlist(local, target);
    if (!(await stillEnabled()) || stamp !== generation) return;
    await kvSet(db, KEY, { account: state.account, baseline: Array.from(target), unmatched: Array.from(unmatched) });
    onUpdated();
  }

  const service = {
    async isEnabled() {
      return Boolean(await kvGet(db, KEY, null));
    },
    async setEnabled(enabled) {
      generation += 1;
      if (!enabled) { await kvDelete(db, KEY); return; }
      if (!trakt.enabled || !(await trakt.isConnected())) throw new Error('Connect Trakt first');
      const account = await trakt.account();
      if (!account) throw new Error('Trakt account unavailable');
      if (pending) await pending.catch(() => undefined);
      await kvSet(db, KEY, { account, baseline: null });
      await service.sync();
    },
    sync() {
      again = true;
      if (!pending) pending = (async () => {
        do { again = false; await run(); } while (again);
      })().finally(() => { pending = null; });
      return pending;
    },
  };
  return service;
}
