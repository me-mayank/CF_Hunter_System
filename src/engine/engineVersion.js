export const CURRENT_ENGINE_VERSION = '1.2.2';

// 1.2.1 recalibrates only Mana Power. It uses the same level model and
// checkpoint format as 1.2.0, so existing levels and verified XP are retained.
export function isCompatibleProgressionEngine(version) {
  return version === '1.2.0' || version === '1.2.1' || version === CURRENT_ENGINE_VERSION;
}
