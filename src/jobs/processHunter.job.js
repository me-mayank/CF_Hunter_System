import { fetchUserInfo } from '../collector/fetchUserInfo.js';
import { fetchUserStatus } from '../collector/fetchUserStatus.js';
import { fetchUserRating } from '../collector/fetchUserRating.js';
import { computeHunterProfile } from '../engine/index.js';
import { getHunterForSync, saveCheckpoint } from '../db/repositories/hunter.repository.js';
import { updateJobStatus } from '../db/repositories/hunterJob.repository.js';
import { getAllConfig } from '../db/repositories/systemConfig.repository.js';
import { emitEvent } from '../realtime/sseHub.js';
import { HunterNotFoundError } from '../collector/codeforcesClient.js';

import { fetchBoundary } from '../engine/progression.js';
import { isCompatibleProgressionEngine } from '../engine/engineVersion.js';

async function updateStage(jobId, handle, stage, payload = null) {
  if (!jobId) return;
  await updateJobStatus(jobId, { stage });
  emitEvent(handle, stage, payload);
}

export async function processHunterJob(job) {
  const { jobId, handle } = job.data;
  
  try {
    const previous = await getHunterForSync(handle);
    const compatible = isCompatibleProgressionEngine(previous?.metadata?.engineVersion) && previous.progression?.version === 1;
    const checkpoint = compatible && !job.data.rebuild ? previous.progression : null;
    const config = await getAllConfig();

    await updateStage(jobId, handle, 'SYNCHRONIZING');
    const userInfo = await fetchUserInfo(handle);

    await updateStage(jobId, handle, 'COLLECTING_BATTLE_RECORDS');
    const userStatus = await fetchUserStatus(handle, fetchBoundary(checkpoint));

    await updateStage(jobId, handle, 'ANALYZING_COMBAT_HISTORY');
    const userRating = await fetchUserRating(handle);

    // Engine computation is fast, but we'll emit stages for UX as per PRD
    await updateStage(jobId, handle, 'COMPUTING_WEIGHTAGE');
    await updateStage(jobId, handle, 'COMPUTING_HUNTER_LEVEL');
    await updateStage(jobId, handle, 'COMPUTING_MANA');
    await updateStage(jobId, handle, 'BUILDING_SKILL_PROFILE');

    const computed = computeHunterProfile({ userInfo, userStatus, userRating }, previous, config, checkpoint);

    await updateStage(jobId, handle, 'REGISTERING_HUNTER');
    await saveCheckpoint(computed, previous);
    const { progression, ...profile } = computed;
    if (previous && checkpoint) {
      for (const receipt of progression.recent) {
        if ((receipt.id > checkpoint.lastSubmissionId || checkpoint.pending.includes(receipt.id)) && receipt.xp > 0) {
          emitEvent(handle, 'MONSTER_DEFEATED', { submissionId: receipt.id });
          emitEvent(handle, 'XP_AWARDED', { submissionId: receipt.id, xp: receipt.xp });
        }
      }
      if (profile.hunterLevel > previous.hunterLevel) emitEvent(handle, 'LEVEL_UP', { level: profile.hunterLevel });
    }
    emitEvent(handle, 'PROFILE_UPDATED', profile);

    // Mark READY
    if (jobId) await updateJobStatus(jobId, { status: 'READY', stage: 'READY' });
    emitEvent(handle, 'READY', profile);

    return profile;
  } catch (error) {
    if (error instanceof HunterNotFoundError) {
      if (jobId) await updateJobStatus(jobId, { status: 'NOT_FOUND', error: error.message });
      emitEvent(handle, 'FAILED', { error: 'NOT_FOUND' });
    } else {
      console.error(`Hunter sync for ${handle} failed:`, error);
      if (jobId) await updateJobStatus(jobId, { status: 'FAILED', error: error.message });
      emitEvent(handle, 'FAILED', { error: 'INTERNAL_ERROR' });
    }
    throw error;
  }
}
