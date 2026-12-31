import { fetchProblemset } from '../collector/fetchProblemset.js';
import { loadQuestCatalog, saveQuestCatalog } from '../db/repositories/questCatalog.repository.js';

export const CATALOG_TTL = 24 * 60 * 60 * 1000;
export const REFRESH_BACKOFF = 5 * 60 * 1000;
export const MIN_RATING = 800;
export const MAX_RATING = 3500;
export const BUCKET_LIMIT = 100;
const validIndex = index => typeof index === 'string' && /^[A-Z][A-Z0-9]{0,15}$/.test(index);
const validContest = id => Number.isSafeInteger(id) && id > 0;
const key = (id, index) => id + ':' + index;

export function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}
const validRating = rating => Number.isInteger(rating) && rating >= MIN_RATING && rating <= MAX_RATING && rating % 100 === 0;

// Popular practice problems plus a rotating sample of the rest. The snapshot
// contains only compact tuples (contest, index, name); no tags/statistics or
// raw Codeforces catalog are retained. Never include unrated/Gym-only entries.
export function buildCatalog(result, now = Date.now()) {
  if (!Array.isArray(result?.problems)) throw new Error('Invalid Codeforces problem catalogue');
  const solvedCounts = new Map((result.problemStatistics || []).map(p => [key(p.contestId, p.index), p.solvedCount || 0]));
  const buckets = new Map();
  const seen = new Set();
  const epoch = Math.floor(now / CATALOG_TTL);
  for (const p of result.problems) {
    if (!validContest(p.contestId) || !validIndex(p.index) || !validRating(p.rating) ||
        typeof p.name !== 'string' || !p.name.trim() || p.problemsetName) continue;
    const id = key(p.contestId, p.index);
    if (seen.has(id)) continue;
    seen.add(id);
    if (!buckets.has(p.rating)) buckets.set(p.rating, []);
    buckets.get(p.rating).push({ tuple: [p.contestId, p.index, p.name.slice(0, 140)], popularity: solvedCounts.get(id) || 0,
      rotation: hash(epoch + '/' + id) });
  }
  const compact = {};
  for (const [rating, items] of buckets) {
    items.sort((a, b) => b.popularity - a.popularity || a.rotation - b.rotation);
    const popular = items.slice(0, 60);
    const rotating = items.slice(60).sort((a, b) => a.rotation - b.rotation).slice(0, BUCKET_LIMIT - popular.length);
    compact[rating] = [...popular, ...rotating].map(item => item.tuple);
  }
  if (!Object.keys(compact).length) throw new Error('No rated problems in catalogue');
  return { version: 1, updatedAt: now, buckets: compact };
}

function usable(snapshot) {
  return snapshot?.version === 1 && Number.isFinite(snapshot.updatedAt) && snapshot.buckets &&
    Object.keys(snapshot.buckets).length > 0 && Object.entries(snapshot.buckets).every(([rating, rows]) =>
      validRating(Number(rating)) && Array.isArray(rows) && rows.length <= BUCKET_LIMIT &&
      rows.every(row => Array.isArray(row) && validContest(row[0]) && validIndex(row[1]) &&
        typeof row[2] === 'string' && row[2].length <= 140));
}

// Single-flight initial read and refresh. When stale, immediately serve the
// last valid snapshot; replace it atomically in memory only after construction.
// A failing API/DB is retried no more than once per backoff window. No timers,
// Redis, BullMQ, or per-user state. An idle engine performs no refresh work.
export function createCatalogCache({
  load = loadQuestCatalog, save = saveQuestCatalog, fetchCatalog = fetchProblemset,
  now = Date.now, warn = message => console.warn(message)
} = {}) {
  let snapshot = null;
  let hydration;
  let refreshing;
  let retryAt = 0;
  function hydrate() {
    hydration ||= Promise.resolve().then(load).then(value => {
      if (usable(value)) snapshot = value;
    }).catch(error => warn('Quest catalogue restore deferred: ' + error.message));
    return hydration;
  }
  function refresh() {
    if (refreshing) return refreshing;
    if (now() < retryAt) return Promise.resolve(snapshot);
    refreshing = Promise.resolve().then(fetchCatalog).then(async result => {
      const next = buildCatalog(result, now());
      snapshot = next;
      try { await save(next); }
      catch (error) { warn('Quest catalogue persistence deferred: ' + error.message); }
      retryAt = 0;
      return snapshot;
    }).catch(error => {
      retryAt = now() + REFRESH_BACKOFF;
      warn('Quest catalogue refresh deferred: ' + error.message);
      return snapshot;
    }).finally(() => { refreshing = null; });
    return refreshing;
  }
  return {
    async get() {
      await hydrate();
      if (!snapshot) return refresh();
      if (now() - snapshot.updatedAt >= CATALOG_TTL) void refresh();
      return snapshot;
    }
  };
}

export const questCatalog = createCatalogCache();
