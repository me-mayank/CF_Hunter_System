import { hash } from './catalog.js';
import { MIN_RATING, MAX_RATING, validRating } from './policy.js';

const clampRating = rating => Math.max(MIN_RATING, Math.min(MAX_RATING, rating));
const rounded = rating => Math.round(rating / 100) * 100;
const identity = (contestId, index) => contestId + ':' + index;
const DAY = 86400000;

export function validQuestDate(date, now = Date.now()) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return false;
  return Math.abs(timestamp - Math.floor(now / DAY) * DAY) <= DAY;
}

export function questTargets(rating) {
  const baseline = Number.isFinite(rating) && rating > 0 ? rating : MIN_RATING;
  // Clamp each target individually, not R first: R=2600 must aim for
  // 2500 three times rather than lowering the first target to 2400.
  return [-100, 0, 200].map(delta => clampRating(rounded(baseline + delta)));
}

export function generateDailyQuest({ handle, date, profile, snapshot }) {
  const checkpoint = profile?.progression;
  if (checkpoint?.version !== 1) return null;
  const rating = Number.isFinite(profile.currentRating) && profile.currentRating > 0
    ? profile.currentRating : MIN_RATING;
  const targets = questTargets(rating);
  const base = clampRating(rounded(rating));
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
  let trainedTags = 0;
  // Never go below the clamped lower target or above the hard maximum.
  // Exact rating first; only if both sources exhaust it, widen to the closest
  // available rating within the bounded training range. Each rating uses ACD
  // before CF, and preferred tags before other problems within each source.
  const available = Object.keys(snapshot.buckets).map(Number).filter(r => validRating(r) && r >= targets[0] && r <= Math.min(MAX_RATING, base + 400));
  function select(rows, seed) {
    if (!rows?.length) return null;
    const start = hash(seed) % rows.length;
    let any, focused;
    for (let offset = 0; offset < rows.length; offset++) {
      const row = rows[(start + offset) % rows.length];
      const [contestId, index, , mask = 0] = row;
      const id = identity(contestId, index);
      const solved = /^[A-Z]$/.test(index)
        ? !!((masks[contestId] || 0) & (1 << (index.charCodeAt(0) - 65)))
        : exceptions.has(id);
      if (solved || picked.has(id)) continue;
      any ||= row;
      if (mask) focused ||= row;
      if (mask & ~trainedTags) return row; // Prefer diversity of reasoning skills.
    }
    return focused || any || null;
  }
  for (const [slot, target] of targets.entries()) {
    const buckets = [...available].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
    for (const difficulty of buckets) {
      const pool = snapshot.buckets[difficulty];
      const seed = handle.toLowerCase() + '/' + date + '/' + slot + '/' + difficulty;
      const row = select(pool.acd, seed + '/acd') || select(pool.cf, seed + '/cf');
      if (!row) continue;
      const [contestId, index, name, mask = 0] = row;
      trainedTags |= mask;
      picked.add(identity(contestId, index));
      problems.push({ contestId, index, name, rating: difficulty });
      break;
    }
  }
  return { date, rating, problems, catalogUpdatedAt: snapshot.updatedAt };
}
