/** Provider order is scoped to a provider; missing positions stay at the end until the next sync. */
export const SORT_OPTIONS = ['alphabetical', 'newest', 'provider'];
const position = (row) => Number.isFinite(row.providerOrder) ? row.providerOrder : Number.MAX_SAFE_INTEGER;
export const byProvider = (a, b) => (a.slot || 0) - (b.slot || 0) || position(a) - position(b);

export function compareCatalog(sort) {
  const name = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
  if (sort === 'provider') return (a, b) => byProvider(a, b) || name(a, b);
  if (sort === 'newest') return (a, b) => (b.added || 0) - (a.added || 0) || byProvider(a, b) || name(a, b);
  return name;
}

/** A grouped channel takes the position of its earliest provider member. */
export function memberOrder(members) {
  const first = members.map((m) => m.item).sort(byProvider)[0];
  return Number.isFinite(first.providerOrder) ? { providerOrder: first.providerOrder, slot: first.slot || 0 } : {};
}
