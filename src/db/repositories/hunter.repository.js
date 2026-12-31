import { Hunter } from '../models/Hunter.model.js';

export async function getHunterByHandle(handle) {
  const normalizedHandle = handle.toLowerCase();
  return Hunter.findById(normalizedHandle).lean();
}

export async function upsertHunter(profile) {
  const normalizedHandle = profile.handle.toLowerCase();
  
  // We use findOneAndUpdate with upsert to create or update the profile
  return Hunter.findOneAndUpdate(
    { _id: normalizedHandle },
    { $set: profile },
    { new: true, upsert: true, lean: true }
  );
}

export async function getOutdatedHunters(dateBefore, limit = 5) {
  return Hunter.find({ 'metadata.lastUpdated': { $lt: dateBefore } }).limit(limit).lean();
}

export async function updateLastManualRefresh(handle) {
  const normalizedHandle = handle.toLowerCase();
  return Hunter.updateOne(
    { _id: normalizedHandle },
    { $set: { 'metadata.lastManualRefreshAt': new Date() } }
  );
}

export function getHunterForSync(handle) {
  return Hunter.findById(handle.toLowerCase()).select('+progression +revision').lean();
}

// All worker writes compare the revision they read. A racing worker retries
// from the winner's checkpoint through BullMQ's normal retry path.
export async function saveCheckpoint(profile, previous) {
  const { metadata, ...fields } = profile;
  for (const [key, value] of Object.entries(metadata)) {
    if (key !== 'lastManualRefreshAt') fields['metadata.' + key] = value;
  }
  const result = await Hunter.updateOne(
    { _id: profile.handle, revision: previous?.revision ?? { $exists: false } },
    { $set: fields, $inc: { revision: 1 } },
    { upsert: !previous }
  );
  if (!result.matchedCount && !result.upsertedCount) throw new Error('Concurrent hunter update');
}

export async function getSubmissionState(handle) {
  const profile = await Hunter.findById(handle).select('progression.recent progression.pending progression.lastSubmissionId').lean();
  return profile ? profile.progression || {} : null;
}

// Reward preflight needs only a rating and the relevant solved-key checkpoint.
// Do not fetch the full profile, trigger a sync, or expose the solved masks.
export function getRewardPreviewState(handle, contestId, index) {
  const solvedField = /^[A-Z]$/.test(index) ? 'progression.solvedMasks.' + contestId : 'progression.otherProblems';
  return Hunter.findById(handle.toLowerCase()).select('currentRating progression.version ' + solvedField).lean();
}

// Read-only offline reward recovery. Client acknowledgement is local because
// the existing public handle API does not authenticate a hunter's identity.
export async function getDifficultyReceipts(handle, now = Math.floor(Date.now() / 1000)) {
  const profile = await Hunter.findById(handle.toLowerCase()).select('progression.difficultyReceipts').lean();
  if (!profile) return null;
  return (profile.progression?.difficultyReceipts || []).filter(r => r.at > now - 30 * 86400);
}

// Exactly one indexed, read-only query per quest; no registration/refresh or
// job creation. Only the compact solved checkpoint and current rating.
export function getDailyQuestState(handle) {
  return Hunter.findById(handle.toLowerCase())
    .select('currentRating progression.version progression.solvedMasks progression.otherProblems').lean();
}
