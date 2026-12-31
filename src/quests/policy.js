export const MIN_RATING = 800;
export const MAX_RATING = 2500;
export const BUCKET_LIMIT = 100;
export const CF_FALLBACK_LIMIT = 50;

// Compact metadata: no complete tag arrays or educational hints in the API.
export const FOCUS_TAGS = Object.freeze({ 'constructive algorithms': 1, math: 2, 'number theory': 4 });
export function focusMask(tags) {
  let mask = 0;
  for (const tag of Array.isArray(tags) ? tags : []) {
    const normalized = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    if (normalized === 'constructive') mask |= FOCUS_TAGS['constructive algorithms'];
    else mask |= FOCUS_TAGS[normalized] || 0;
  }
  return mask & 7;
}
export const validRating = rating => Number.isInteger(rating) && rating >= MIN_RATING && rating <= MAX_RATING && rating % 100 === 0;
