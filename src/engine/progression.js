export function problemKey({ contestId, problemsetName, index, name }) {
  return JSON.stringify([contestId ?? null, problemsetName ?? null, index, contestId ? null : name]);
}

// A, A1 and A2 must remain distinct. Use exact keys outside the single-letter mask.
function rememberProblem(state, problem, otherProblems) {
  const { contestId, index } = problem;
  if (Number.isSafeInteger(contestId) && /^[A-Z]$/.test(index)) {
    const bit = 1 << (index.charCodeAt(0) - 65);
    const mask = state.solvedMasks[contestId] || 0;
    state.solvedMasks[contestId] = mask | bit;
    return !(mask & bit);
  }
  const key = problemKey(problem);
  if (otherProblems.has(key)) return false;
  otherProblems.add(key);
  state.otherProblems.push(key);
  return true;
}

// Read-only first-solve hint from the persisted checkpoint. Absence in a
// checkpoint is not final verification: new submissions may still be queued.
export function knownSolvedProblem(state, contestId, index) {
  if (state?.version !== 1) return null;
  if (/^[A-Z]$/.test(index)) {
    if (!state.solvedMasks) return null;
    return !!((state.solvedMasks[contestId] || 0) & (1 << (index.charCodeAt(0) - 65)));
  }
  if (!Array.isArray(state.otherProblems)) return null;
  return state.otherProblems.includes(problemKey({ contestId, index }));
}

// Catalog/result metadata can differ in optional problemsetName. The
// canonical contest identity is the same as the bitmask (contest, index).
export function difficultyKey(problem) {
  return problemKey({ contestId: problem.contestId, index: problem.index });
}
const NON_FINAL = new Set(['TESTING', 'QUEUED', 'IN_QUEUE', 'RUNNING', 'PENDING', 'PRETESTS_PASSED']);
export const DIFFICULTY_RETENTION_SECONDS = 30 * 86400;
export const PENDING_DIFFICULTY_XP = 10;
export const UNRATED_XP = 25;

export function rewardXP(problemRating, hunterRating) {
  if (!problemRating) return UNRATED_XP;
  return Math.round(Math.max(10, Math.min(500, 100 * 2 ** ((problemRating - (hunterRating || 800)) / 400))));
}

function addActiveDay(state, seconds) {
  if (!seconds) return;
  const day = Math.floor(seconds / 86400);
  const month = Math.floor(day / 30);
  state.dayMasks[month] = (state.dayMasks[month] || 0) | (1 << (day % 30));
}

export function streaksFromMasks(masks) {
  let previous = -2;
  let currentStreak = 0;
  let longestStreak = 0;
  let activeDays = 0;
  for (const block of Object.keys(masks).map(Number).sort((a, b) => a - b)) {
    for (let bit = 0; bit < 30; bit++) {
      if (!(masks[block] & (1 << bit))) continue;
      const day = block * 30 + bit;
      currentStreak = previous === day - 1 ? currentStreak + 1 : 1;
      longestStreak = Math.max(longestStreak, currentStreak);
      previous = day;
      activeDays++;
    }
  }
  return { currentStreak, longestStreak, activeDays };
}

export function fetchBoundary(state) {
  if (!state) return 0;
  return state.pending.reduce((boundary, id) => Math.min(boundary, id - 1), state.lastSubmissionId);
}

export function advanceProgression(submissions, ratingHistory, previous, now = Math.floor(Date.now() / 1000)) {
  const state = previous ? structuredClone(previous) : {
    version: 1, lastSubmissionId: 0, pending: [], solvedMasks: {}, otherProblems: [],
    dayMasks: {}, distribution: {}, tags: {}, totalXP: 0, recent: []
  };
  // Keep the v1 checkpoint compatible: old profiles acquire sparse fields only when needed.
  if (state.difficultyReceipts) state.difficultyReceipts = state.difficultyReceipts.filter(r => r.at > now - DIFFICULTY_RETENTION_SECONDS);
  const ratings = [...ratingHistory].sort((a, b) => a.ratingUpdateTimeSeconds - b.ratingUpdateTimeSeconds);
  const ordered = [...submissions].sort((a, b) => a.id - b.id);
  const otherProblems = new Set(state.otherProblems);
  const pending = new Set(state.pending);
  const blockedProblems = new Set();
  const lastId = state.lastSubmissionId;
  const seen = new Set();
  state.pending = [];
  let ratingIndex = 0;
  for (const sub of ordered) {
    if ((sub.id <= lastId && !pending.has(sub.id)) || seen.has(sub.id)) continue;
    seen.add(sub.id);
    state.lastSubmissionId = Math.max(state.lastSubmissionId, sub.id);
    const key = problemKey(sub.problem);
    // Defer only solves whose first-AC attribution could still change.
    if (!sub.verdict || NON_FINAL.has(sub.verdict) || (sub.verdict === 'OK' && blockedProblems.has(key))) {
      blockedProblems.add(key);
      state.pending.push(sub.id);
      continue;
    }
    let xp = 0;
    let difficultyPending = false;
    if (sub.verdict === 'OK') {
      addActiveDay(state, sub.creationTimeSeconds);
      if (rememberProblem(state, sub.problem, otherProblems)) {
        const bucket = sub.problem.rating || 'unrated';
        state.distribution[bucket] = (state.distribution[bucket] || 0) + 1;
        for (const tag of sub.problem.tags || []) {
          const key = tag.toLowerCase();
          state.tags[key] = (state.tags[key] || 0) + 1;
        }
        while (ratingIndex < ratings.length && ratings[ratingIndex].ratingUpdateTimeSeconds <= sub.creationTimeSeconds) {
          ratingIndex++;
        }
        const hunterRating = ratings[ratingIndex - 1]?.newRating || 800;
        const expiresAt = sub.creationTimeSeconds + DIFFICULTY_RETENTION_SECONDS;
        // Only recent contest problems are candidates for the public problemset
        // catalog. Historical/unidentifiable problems retain the fixed fallback.
        difficultyPending = !sub.problem.rating && Number.isSafeInteger(sub.problem.contestId) &&
          Number.isFinite(expiresAt) && expiresAt > now;
        if (difficultyPending) {
          xp = PENDING_DIFFICULTY_XP;
          (state.pendingDifficulties ||= []).push({
            key: difficultyKey(sub.problem), id: sub.id, hunterRating, expiresAt,
            tags: [...new Set((sub.problem.tags || []).map(tag => tag.toLowerCase()))]
          });
        } else {
          xp = rewardXP(sub.problem.rating, hunterRating);
        }
        state.totalXP += xp;
      }
    }
    state.recent.push({ id: sub.id, verdict: sub.verdict, xp, ...(difficultyPending ? { difficultyPending: true } : {}) });
  }
  state.recent = state.recent.sort((a, b) => a.id - b.id).slice(-64);
  return state;
}

export function submissionResult(state, id) {
  if (state?.pending?.includes(id)) return null;
  const receipt = state?.recent?.find(row => row.id === id);
  if (receipt) return { status: 'VERIFIED', ...receipt };
  if (state && id <= state.lastSubmissionId) return { status: 'OUTSIDE_RECENT_HISTORY' };
  return null;
}

// Atomic checkpoint transformation: remove the pending entry and add the
// difference in the same write. A replay cannot grant the difference again.
export function reconcileDifficulties(previous, metadataByKey, now = Math.floor(Date.now() / 1000)) {
  const state = structuredClone(previous);
  const receipts = [];
  const remaining = [];
  for (const pending of state.pendingDifficulties || []) {
    const metadata = metadataByKey.get(pending.key);
    const rated = Number.isFinite(metadata?.rating) && metadata.rating > 0 &&
      metadata.observedAt <= pending.expiresAt;
    if (!rated && pending.expiresAt > now) {
      remaining.push(pending);
      continue;
    }
    const rating = rated ? metadata.rating : null;
    const total = rewardXP(rating, pending.hunterRating);
    const xp = total - PENDING_DIFFICULTY_XP;
    state.totalXP += xp;
    if (rated) {
      state.distribution.unrated--;
      if (!state.distribution.unrated) delete state.distribution.unrated;
      state.distribution[rating] = (state.distribution[rating] || 0) + 1;
      if (Array.isArray(metadata.tags)) {
        const before = new Set(pending.tags || []);
        const after = new Set(metadata.tags.map(tag => tag.toLowerCase()));
        for (const tag of before) if (!after.has(tag)) {
          state.tags[tag]--;
          if (!state.tags[tag]) delete state.tags[tag];
        }
        for (const tag of after) if (!before.has(tag)) state.tags[tag] = (state.tags[tag] || 0) + 1;
      }
    }
    const original = state.recent.find(row => row.id === pending.id);
    if (original) {
      // The original award stays 10 XP; the supplemental receipt owns the rest.
      delete original.difficultyPending;
      original.finalXP = total;
    }
    receipts.push({ id: pending.id, key: pending.key, xp, totalXP: total, rating, at: now });
  }
  if (!receipts.length) return { state: previous, receipts };
  if (remaining.length) state.pendingDifficulties = remaining;
  else delete state.pendingDifficulties;
  state.difficultyReceipts = [...(state.difficultyReceipts || []).filter(r => r.at > now - DIFFICULTY_RETENTION_SECONDS), ...receipts.filter(r => r.xp > 0)];
  return { state, receipts };
}
