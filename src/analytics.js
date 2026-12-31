'use strict';
/** Aggregations over the request log for the dashboard. Pure functions, unit-testable. */
function aggregate(requests) {
  const ok = requests.filter((r) => r.status === 200);
  const totalCost = ok.reduce((s, r) => s + (r.costUsd || 0), 0);
  const cacheHits = ok.filter((r) => r.cacheHit).length;
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  const byDay = new Map(); const byKey = new Map(); const byProject = new Map(); const byModel = new Map();
  for (const r of requests) {
    const day = (r.timestamp || '').slice(0, 10);
    const d = byDay.get(day) || { day, costUsd: 0, requests: 0, cacheHits: 0, ttft: [], tps: [] };
    d.requests++; d.costUsd += r.costUsd || 0; if (r.cacheHit) d.cacheHits++;
    if (r.ttftMs != null) d.ttft.push(r.ttftMs);
    if (r.tokensPerSec) d.tps.push(r.tokensPerSec);
    byDay.set(day, d);
    for (const [map, k] of [[byKey, r.keyName || 'unknown'], [byProject, r.project || 'default'], [byModel, r.routedModel || 'unknown']]) {
      const e = map.get(k) || { name: k, costUsd: 0, requests: 0 };
      e.costUsd += r.costUsd || 0; e.requests++; map.set(k, e);
    }
  }
  const round = (n, p = 6) => Number(n.toFixed(p));
  return {
    totals: {
      requests: requests.length,
      successful: ok.length,
      errors: requests.length - ok.length,
      totalCostUsd: round(totalCost),
      cacheHitRate: ok.length ? round(cacheHits / ok.length, 4) : 0,
      cacheHits,
      avgTtftMs: Math.round(avg(ok.map((r) => r.ttftMs).filter((v) => v != null))),
      avgTokensPerSec: round(avg(ok.map((r) => r.tokensPerSec).filter(Boolean)), 1),
      promptTokens: ok.reduce((s, r) => s + (r.promptTokens || 0), 0),
      completionTokens: ok.reduce((s, r) => s + (r.completionTokens || 0), 0),
      seedRequests: requests.filter((r) => r.seed).length,
    },
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map((d) => ({
      day: d.day, costUsd: round(d.costUsd), requests: d.requests, cacheHits: d.cacheHits,
      avgTtftMs: Math.round(avg(d.ttft)), avgTokensPerSec: round(avg(d.tps), 1),
    })),
    byKey: [...byKey.values()].sort((a, b) => b.costUsd - a.costUsd).map((e) => ({ ...e, costUsd: round(e.costUsd) })),
    byProject: [...byProject.values()].sort((a, b) => b.costUsd - a.costUsd).map((e) => ({ ...e, costUsd: round(e.costUsd) })),
    byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd).map((e) => ({ ...e, costUsd: round(e.costUsd) })),
    recent: requests.slice(-50).reverse(),
  };
}
module.exports = { aggregate };
