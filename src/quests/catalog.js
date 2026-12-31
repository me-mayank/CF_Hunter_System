import { fetchProblemset } from '../collector/fetchProblemset.js';
import { fetchACDLadders } from '../collector/fetchACDLadders.js';
import { loadQuestCatalog, saveQuestCatalog } from '../db/repositories/questCatalog.repository.js';
import { BUCKET_LIMIT, CF_FALLBACK_LIMIT, validRating, focusMask } from './policy.js';

export { MIN_RATING, MAX_RATING, BUCKET_LIMIT } from './policy.js';
export const CATALOG_TTL = 24 * 60 * 60 * 1000;
export const REFRESH_BACKOFF = 30 * 60 * 1000;
const validIndex = index => typeof index === 'string' && /^[A-Z][A-Z0-9]{0,15}$/.test(index);
const validContest = id => Number.isSafeInteger(id) && id > 0;
const key = (id, index) => id + ':' + index;
const tupleKey = tuple => key(tuple[0], tuple[1]);

export function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

function normalize(problem, rating, acd = false) {
  if (!problem || problem.rating !== rating || !validRating(rating) || problem.problemsetName) return null;
  // ACD's public v2 schema serializes contestId as a string.
  const contestId = acd && typeof problem.contestId === 'string' && /^\d+$/.test(problem.contestId)
    ? Number(problem.contestId) : problem.contestId;
  if (!validContest(contestId) || !validIndex(problem.index) ||
      typeof problem.name !== 'string' || !problem.name.trim()) return null;
  return [contestId, problem.index, problem.name.slice(0, 140), focusMask(problem.tags)];
}

function normalizeLadders(raw) {
  const result = {};
  for (const [key, rows] of Object.entries(raw || {})) {
    const rating = Number(key);
    if (!validRating(rating) || !Array.isArray(rows)) continue;
    const seen = new Set();
    const bucket = [];
    for (const row of rows.slice(0, BUCKET_LIMIT)) {
      const tuple = normalize(row, rating, true);
      if (!tuple || seen.has(tupleKey(tuple))) continue;
      seen.add(tupleKey(tuple));
      bucket.push(tuple);
    }
    // A successful empty ladder is meaningful; a nonempty but entirely
    // malformed response is not (retain the last valid bucket).
    if (bucket.length || rows.length === 0) result[rating] = bucket;
  }
  return result;
}

function cfCandidates(result, epoch) {
  if (!Array.isArray(result?.problems)) return null;
  const counts = new Map((Array.isArray(result.problemStatistics) ? result.problemStatistics : [])
    .map(p => [key(p.contestId, p.index), p.solvedCount || 0]));
  const buckets = {};
  const seen = new Set();
  for (const p of result.problems) {
    const tuple = normalize(p, p?.rating);
    if (!tuple) continue;
    const id = tupleKey(tuple);
    if (seen.has(id)) continue;
    seen.add(id);
    (buckets[p.rating] ||= []).push({ tuple, popularity: counts.get(id) || 0, rotation: hash(epoch + '/' + id) });
  }
  return Object.keys(buckets).length ? buckets : null;
}

function sample(items, limit) {
  if (limit <= 0) return [];
  const ranked = [...items].sort((a, b) => b.popularity - a.popularity || a.rotation - b.rotation);
  const popular = ranked.slice(0, Math.ceil(limit * .6));
  return [...popular, ...ranked.slice(popular.length).sort((a, b) => a.rotation - b.rotation).slice(0, limit - popular.length)];
}

function compactFallback(items, acd) {
  const exclude = new Set(acd.map(tupleKey));
  const eligible = items.filter(item => !exclude.has(tupleKey(item.tuple)));
  const focus = eligible.filter(item => item.tuple[3]);
  const rest = eligible.filter(item => !item.tuple[3]);
  const limit = acd.length ? CF_FALLBACK_LIMIT : BUCKET_LIMIT;
  const preferred = sample(focus, Math.ceil(limit * .8));
  const other = sample(rest, limit - preferred.length);
  const selected = new Set(preferred.map(item => tupleKey(item.tuple)));
  const extra = sample(focus.filter(item => !selected.has(tupleKey(item.tuple))), limit - preferred.length - other.length);
  return [...preferred, ...other, ...extra].map(item => item.tuple);
}

// Version 2 persists two bounded, disjoint pools per rating, with a 3-bit
// reasoning-tag mask. ACD is the curated primary and CF the backup. Successful
// buckets replace only their own source; partial failure preserves old data.
export function buildCatalog(cfResult, now = Date.now(), { ladderBuckets = {}, previous = null } = {}) {
  const ladders = normalizeLadders(ladderBuckets);
  const fallback = cfCandidates(cfResult, Math.floor(now / CATALOG_TTL));
  if (!fallback && !Object.keys(ladders).length) throw new Error('No valid quest catalogue source');
  const ratings = new Set([...Object.keys(ladders), ...Object.keys(fallback || {}), ...Object.keys(previous?.buckets || {})]);
  const buckets = {};
  for (const rating of ratings) {
    if (!validRating(Number(rating))) continue;
    const old = previous?.buckets?.[rating];
    const acd = ladders[rating] ?? old?.acd ?? [];
    const acdIds = new Set(acd.map(tupleKey));
    const cf = fallback
      ? compactFallback(fallback[rating] || [], acd)
      : (old?.cf || []).filter(row => !acdIds.has(tupleKey(row))).slice(0, acd.length ? CF_FALLBACK_LIMIT : BUCKET_LIMIT);
    if (acd.length || cf.length) buckets[rating] = { acd, cf };
  }
  if (!Object.keys(buckets).length) throw new Error('No rated problems in catalogue');
  return { version: 2, updatedAt: now, buckets };
}

const validTuple = row => Array.isArray(row) && validContest(row[0]) && validIndex(row[1]) &&
  typeof row[2] === 'string' && row[2].length <= 140 && Number.isInteger(row[3]) && row[3] >= 0 && row[3] <= 7;
const validPool = (rows, limit) => Array.isArray(rows) && rows.length <= limit && rows.every(validTuple);
function restoreSnapshot(snapshot) {
  if (!Number.isFinite(snapshot?.updatedAt) || !snapshot.buckets || typeof snapshot.buckets !== 'object') return null;
  if (snapshot.version === 1) {
    // Upgrade the existing one-document snapshot in place; keep usable CF
    // fallback while the primary ladder refreshes. Never serve old >2500 rows.
    const buckets = {};
    for (const [rating, rows] of Object.entries(snapshot.buckets)) {
      if (!validRating(Number(rating)) || !Array.isArray(rows)) continue;
      const cf = rows.map(row => Array.isArray(row) ? [...row.slice(0, 3), 0] : null).filter(validTuple).slice(0, BUCKET_LIMIT);
      if (cf.length) buckets[rating] = { acd: [], cf };
    }
    return Object.keys(buckets).length ? { version: 2, updatedAt: 0, buckets } : null;
  }
  return snapshot.version === 2 && Object.keys(snapshot.buckets).length > 0 &&
    Object.entries(snapshot.buckets).every(([rating, pool]) => validRating(Number(rating)) &&
      validPool(pool?.acd, BUCKET_LIMIT) && validPool(pool?.cf, pool.acd.length ? CF_FALLBACK_LIMIT : BUCKET_LIMIT)) ? snapshot : null;
}

// Single-flight, stale-while-revalidate. One ACD range sweep and one shared
// CF fallback fetch per 24-hour refresh (not per hunter), one compact write.
// Neither source can invalidate a good snapshot during an outage.
export function createCatalogCache({
  load = loadQuestCatalog, save = saveQuestCatalog, fetchCatalog = fetchProblemset, fetchLadders = fetchACDLadders,
  now = Date.now, warn = message => console.warn(message)
} = {}) {
  let snapshot = null;
  let hydration;
  let refreshing;
  let retryAt = 0;
  function hydrate() {
    hydration ||= Promise.resolve().then(load).then(value => {
      snapshot = restoreSnapshot(value);
    }).catch(error => warn('Quest catalogue restore deferred: ' + error.message));
    return hydration;
  }
  function refresh() {
    if (refreshing) return refreshing;
    if (now() < retryAt) return Promise.resolve(snapshot);
    refreshing = Promise.allSettled([Promise.resolve().then(fetchLadders), Promise.resolve().then(fetchCatalog)])
      .then(async ([ladder, cf]) => {
        if (ladder.status === 'rejected') warn('ACD ladder deferred: ' + ladder.reason?.message);
        if (cf.status === 'rejected') warn('Codeforces fallback deferred: ' + cf.reason?.message);
        const next = buildCatalog(cf.status === 'fulfilled' ? cf.value : null, now(), {
          ladderBuckets: ladder.status === 'fulfilled' ? ladder.value : {}, previous: snapshot
        });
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
      // An old CF-only schema is a disaster fallback, not the primary
      // catalogue: first try the new sources before assigning from it.
      if (!snapshot || snapshot.updatedAt === 0) return refresh();
      if (now() - snapshot.updatedAt >= CATALOG_TTL) void refresh();
      return snapshot;
    }
  };
}

export const questCatalog = createCatalogCache();
