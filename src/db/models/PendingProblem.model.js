import mongoose from 'mongoose';

// Shared metadata, not one copy of rating data per hunter. The hunter's
// checkpoint remains the durable authority for whether a reward is pending.
const schema = new mongoose.Schema({
  _id: String,
  rating: Number,
  tags: [String],
  observedAt: Number,
  nextCheckAt: Number,
  purgeAt: Date
}, { versionKey: false });
schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
export const PendingProblem = mongoose.model('PendingProblem', schema);
