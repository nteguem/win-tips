'use strict';

// The BO owns the offers. Validate their counters rather than silently
// converting malformed policies into an unprotected editorial category.
function validateRewardedGate(gate) {
  if (gate == null) return gate;
  if (!gate || typeof gate !== 'object' || Array.isArray(gate) || gate.type !== 'ad_reward' ||
      !Array.isArray(gate.options) || gate.options.length < 1 || gate.options.length > 10) {
    throw new Error('Offres de deblocage invalides');
  }
  const durations = new Set();
  for (const option of gate.options) {
    const duration = option?.durationMinutes ?? null;
    if (!option || typeof option !== 'object' || Array.isArray(option) ||
        !Number.isSafeInteger(option.adsRequired) || option.adsRequired < 1 ||
        duration !== null && (!Number.isSafeInteger(duration) || duration < 1) ||
        durations.has(duration)) throw new Error('Offres de deblocage invalides');
    durations.add(duration);
  }
  return gate;
}

module.exports = { validateRewardedGate };
