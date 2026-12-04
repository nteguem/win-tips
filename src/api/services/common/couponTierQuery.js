'use strict';

// An omitted public query means FREE. Unknown values must never mean all tiers.
// Keep this shared between the route gate and both content controllers.
function couponTierQuery(value) {
  if (value === undefined) return 'false';
  return value === 'true' || value === 'false' ? value : null;
}

module.exports = { couponTierQuery };
