function problemKey({ contestId, problemsetName, index, name }) {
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

export function rewardXP(problemRating, hunterRating) {
  if (!problemRating) return 25;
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

export function advanceProgression(submissions, ratingHistory, previous) {
  const state = previous ? structuredClone(previous) : {
    version: 1, lastSubmissionId: 0, pending: [], solvedMasks: {}, otherProblems: [],
    dayMasks: {}, distribution: {}, tags: {}, totalXP: 0, recent: []
  };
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
    if (!sub.verdict || sub.verdict === 'TESTING' || (sub.verdict === 'OK' && blockedProblems.has(key))) {
      blockedProblems.add(key);
      state.pending.push(sub.id);
      continue;
    }
    let xp = 0;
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
        xp = rewardXP(sub.problem.rating, ratings[ratingIndex - 1]?.newRating);
        state.totalXP += xp;
      }
    }
    state.recent.push({ id: sub.id, verdict: sub.verdict, xp });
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
