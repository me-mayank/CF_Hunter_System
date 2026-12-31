import { Hunter } from '../db/models/Hunter.model.js';
import { PendingProblem } from '../db/models/PendingProblem.model.js';
import { saveCheckpoint } from '../db/repositories/hunter.repository.js';
import { getAllConfig } from '../db/repositories/systemConfig.repository.js';
import { fetchProblemset } from '../collector/fetchProblemset.js';
import { difficultyKey, reconcileDifficulties } from '../engine/progression.js';
import { profileAfterDifficultyReconciliation } from '../engine/index.js';
import { emitEvent } from '../realtime/sseHub.js';

const CHECK_INTERVAL = 4 * 3600;
const BATCH_SIZE = 50;
const QUERY_CHUNK = 500;
const chunks = function* (items, size) {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
};

// The indexed checkpoint is the source of truth. The separate shared catalog
// is a disposable cache that can always be reconstructed after a crash.
export async function processDifficultyJob({
  now = Math.floor(Date.now() / 1000), fetchCatalog = fetchProblemset
} = {}) {
  const keys = await Hunter.distinct('progression.pendingDifficulties.key', {
    'progression.pendingDifficulties.key': { $exists: true }
  });
  if (!keys.length) return { checked: 0, reconciled: 0 };
  const metadata = new Map();
  for (const group of chunks(keys, QUERY_CHUNK)) {
    for (const row of await PendingProblem.find({ _id: { $in: group } }).lean()) metadata.set(row._id, row);
  }
  const due = keys.filter(key => !metadata.has(key) || (!metadata.get(key).rating && metadata.get(key).nextCheckAt <= now));
  // At most one Codeforces problemset request per sweep, regardless of hunters.
  // A failed catalog lookup does not prevent applying cached ratings or the
  // explicit 30-day fallback policy.
  let checked = 0;

  if (due.length) {
    try {
      const catalog = await fetchCatalog();
      if (!Array.isArray(catalog?.problems)) throw new Error('Missing Codeforces problem catalog');
      const wanted = new Set(due);
      const found = new Map();
      for (const problem of catalog.problems) {
        if (!Number.isFinite(problem.rating) || problem.rating <= 0) continue;
        const key = difficultyKey(problem);
        if (wanted.has(key)) found.set(key, problem);
      }
      for (const group of chunks(due, QUERY_CHUNK)) {
        const writes = group.map(key => {
          const problem = found.get(key);
          const row = {
            rating: problem?.rating ?? null, tags: problem?.tags || [],
            observedAt: now, nextCheckAt: now + CHECK_INTERVAL,
            // Positive cached metadata may have pending fan-out longer than
            // a sweep; refresh its life when still needed below.
            purgeAt: new Date((now + 7 * 86400) * 1000)
          };
          metadata.set(key, row);
          return { updateOne: { filter: { _id: key }, update: { $set: row }, upsert: true } };
        });
        await PendingProblem.bulkWrite(writes, { ordered: false });
      }
      checked = due.length;
    } catch (error) {
      console.warn('Difficulty catalog check deferred:', error.message);
    }
  }
  const ratedKeys = [...metadata.entries()].filter(([, row]) => row.rating > 0).map(([key]) => key);
  const conditions = [];
  if (ratedKeys.length) conditions.push({ 'progression.pendingDifficulties.key': { $in: ratedKeys } });
  // The 30-day cutoff is a retention policy, including during outages.
  conditions.push({ 'progression.pendingDifficulties.expiresAt': { $lte: now } });
  const hunters = await Hunter.find({ $or: conditions }).sort({ _id: 1 }).limit(BATCH_SIZE)
    .select('+progression +revision').lean();
  const config = hunters.length ? await getAllConfig() : {};
  let reconciled = 0;
  for (const hunter of hunters) {
    // Reconcile one hunter's entire currently resolvable set in one CAS.
    const result = reconcileDifficulties(hunter.progression, metadata, now);
    if (!result.receipts.length) continue;
    const computed = profileAfterDifficultyReconciliation(hunter, result.state, config);
    try {
      await saveCheckpoint(computed, hunter);
    } catch (err) {
      if (err.message === 'Concurrent hunter update') continue;
      throw err;
    }
    reconciled += result.receipts.length;
    for (const receipt of result.receipts) if (receipt.xp > 0) emitEvent(hunter.handle, 'DIFFICULTY_XP_AWARDED', receipt);
    const { progression, ...profile } = computed;
    emitEvent(hunter.handle, 'PROFILE_UPDATED', profile);
  }
  // Remove resolved shared entries once no hunter references them. They can be
  // recreated from the index if a concurrent new solve arrives.
  if (reconciled) for (const group of chunks(keys, QUERY_CHUNK)) {
    const stillPending = new Set(await Hunter.distinct('progression.pendingDifficulties.key', {
      'progression.pendingDifficulties.key': { $in: group }
    }));
    const resolved = group.filter(key => !stillPending.has(key));
    if (resolved.length) await PendingProblem.deleteMany({ _id: { $in: resolved } });
  }
  return { checked, reconciled };
}
