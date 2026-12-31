import { QuestCatalog } from '../models/QuestCatalog.model.js';

const ID = 'rated-problems-v1';

export async function loadQuestCatalog() {
  return (await QuestCatalog.findById(ID).select('snapshot').lean())?.snapshot ?? null;
}

export async function saveQuestCatalog(snapshot) {
  await QuestCatalog.updateOne({ _id: ID }, { $set: { snapshot } }, { upsert: true });
}
