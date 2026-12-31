import { MIN_RATING, MAX_RATING, BUCKET_LIMIT } from '../quests/policy.js';

const ENDPOINT = 'https://acodedaily.com/api/v2/ladder';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// ACD v2 publishes cached, half-open, 100-point ranges. The shared catalogue
// refresh is the only caller; no user handles and no user-specific requests.
// Keep the provider load modest: sequential requests, a short gap, a total
// deadline, immediate stop on rate limiting or two consecutive failures.
export async function fetchACDLadders({
  fetchImpl = globalThis.fetch, sleep = wait, now = Date.now,
  warn = message => console.warn(message), requestTimeout = 4000, totalTimeout = 25000,
  gap = 350
} = {}) {
  const buckets = {};
  const deadline = now() + totalTimeout;
  let consecutiveFailures = 0, failures = 0;
  const count = (MAX_RATING - MIN_RATING) / 100 + 1;
  // Rotate the starting band daily so slow partial sweeps do not always
  // starve the high-rated buckets. Complete sweeps still cover all bands.
  const first = Math.floor(now() / 86400000) % count;
  for (let slot = 0; slot < count; slot++) {
    const rating = MIN_RATING + ((first + slot) % count) * 100;
    if (deadline <= now()) break;
    const url = new URL(ENDPOINT);
    url.searchParams.set('startRating', String(rating));
    url.searchParams.set('endRating', String(rating + 100));
    try {
      const response = await fetchImpl(url.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeout, deadline - now())))
      });
      if (!response.ok) {
        if (response.status === 429) { failures++; break; }
        throw new Error('HTTP ' + response.status);
      }
      const body = await response.json();
      if (!Array.isArray(body?.data)) throw new Error('Invalid ACD response');
      buckets[rating] = body.data.slice(0, BUCKET_LIMIT);
      consecutiveFailures = 0;
    } catch {
      failures++;
      if (++consecutiveFailures >= 2) break;
    }
    if (slot < count - 1) {
      if (deadline - now() <= gap) break;
      await sleep(gap);
    }
  }
  const fetched = Object.keys(buckets).length;
  if (!fetched) throw new Error('ACD ladder unavailable');
  if (failures || fetched < count) {
    warn('ACD ladder refresh partial: ' + fetched + ' rating buckets received; cached/fallback buckets retained');
  }
  return buckets;
}
