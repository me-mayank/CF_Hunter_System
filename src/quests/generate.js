import { hash, MIN_RATING, MAX_RATING } from './catalog.js';

const clampRating = rating => Math.max(MIN_RATING, Math.min(MAX_RATING, rating));
const identity = (contestId, index) => contestId + ':' + index;
const DAY = 86400000;

// Any real local date at the time of the request is at most one calendar day
// from UTC. Reject arbitrary historical/future dates (and malformed dates).
export function validQuestDate(date, now = Date.now()) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return false;
  return Math.abs(timestamp - Math.floor(now / DAY) * DAY) <= DAY;
}

export function generateDailyQuest({ handle, date, profile, snapshot }) {
  const checkpoint = profile?.progression;
  if (checkpoint?.version !== 1) return null;
  const rating = Number.isFinite(profile.currentRating) && profile.currentRating > 0
    ? profile.currentRating : MIN_RATING;
  const base = clampRating(Math.round(rating / 100) * 100);
  const targets = [base - 100, base, base + 200].map(clampRating);
  const exceptions = new Set();
  for (const raw of checkpoint.otherProblems || []) {
    try {
      const [contestId, , index] = JSON.parse(raw);
      exceptions.add(identity(contestId, index));
    } catch { /* ignore malformed historical keys */ }
  }
  const masks = checkpoint.solvedMasks || {};
  const picked = new Set();
  const problems = [];
  // Never compensate for exhausted buckets by assigning wildly inappropriate
  // difficulty. Search the nearest bucket to each target within +/- 400 of
  // the hunter's rounded rating, then return fewer if there are no candidates.
  const available = Object.keys(snapshot.buckets).map(Number).filter(r => Math.abs(r - base) <= 400);
  for (const [slot, target] of targets.entries()) {
    const buckets = [...available].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
    for (const difficulty of buckets) {
      const rows = snapshot.buckets[difficulty];
      if (!rows.length) continue;
      const start = hash(handle.toLowerCase() + '/' + date + '/' + slot + '/' + difficulty) % rows.length;
      let chosen = false;
      for (let offset = 0; offset < rows.length; offset++) {
        const [contestId, index, name] = rows[(start + offset) % rows.length];
        const id = identity(contestId, index);
        const solved = /^[A-Z]$/.test(index)
          ? !!((masks[contestId] || 0) & (1 << (index.charCodeAt(0) - 65)))
          : exceptions.has(id);
        if (solved || picked.has(id)) continue;
        picked.add(id);
        problems.push({ contestId, index, name, rating: difficulty });
        chosen = true;
        break;
      }
      if (chosen) break;
    }
  }
  return { date, rating, problems, catalogUpdatedAt: snapshot.updatedAt };
}
