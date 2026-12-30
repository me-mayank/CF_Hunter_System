import { cfFetch } from './codeforcesClient.js';

export async function fetchUserStatus(handle, checkpoint = 0, fetchPage = cfFetch) {
  if (!checkpoint) return fetchPage('user.status', { handle });
  const rows = [];
  const count = 100;
  for (let from = 1; ; from += count) {
    const page = await fetchPage('user.status', { handle, from, count });
    for (const row of page) {
      if (row.id <= checkpoint) return rows;
      rows.push(row);
    }
    if (page.length < count) return rows;
  }
}
