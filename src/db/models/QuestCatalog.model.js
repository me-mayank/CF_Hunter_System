import mongoose from 'mongoose';

// One shared document, independent of Hunter and SystemConfig (the latter is
// read on every progression job). No per-user entries or secondary indexes.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  snapshot: { type: mongoose.Schema.Types.Mixed, required: true }
}, { versionKey: false, minimize: false });

export const QuestCatalog = mongoose.model('QuestCatalog', schema);
