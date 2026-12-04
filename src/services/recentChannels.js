/** Live history uses the existing profile-local watch store; films and other providers never enter the list. */
export async function recentChannelKeys(watch, providerId) {
  if (!watch || !watch.all) return [];
  const records = await watch.all();
  return Array.from(new Set(records
    .filter((record) => record.type === 'live' && record.providerId === providerId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((record) => record.entryKey))).slice(0, 10);
}
