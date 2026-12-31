'use strict';
/** Cost from the configurable price table (USD per 1M tokens). Unknown models cost 0 and are flagged. */
function calculateCost(prices, model, promptTokens, completionTokens) {
  const p = prices[model];
  if (!p) return { costUsd: 0, priced: false };
  const costUsd = (promptTokens / 1e6) * p.input + (completionTokens / 1e6) * p.output;
  return { costUsd: Number(costUsd.toFixed(8)), priced: true };
}
module.exports = { calculateCost };
