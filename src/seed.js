'use strict';
/**
 * Demo seed data — CLEARLY LABELLED (seed:true on every row, "demo-seed" key
 * names/projects). Exists so the dashboard isn't empty on first run. It is
 * synthetic history, never presented as real traffic; delete data/ to remove.
 */
function seedDemoData(store, config, count = 140) {
  // Deterministic PRNG so the seed looks the same on every machine.
  let s = 123456789;
  const rand = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const keyNames = ['demo-seed: web-app', 'demo-seed: batch-jobs', 'demo-seed: experiments'];
  const projects = ['demo-seed: support-bot', 'demo-seed: summarizer', 'demo-seed: code-review'];
  const models = [config.fastModel, config.fastModel, config.fastModel, config.smartModel];
  const now = Date.now();
  let created = 0;
  for (let i = 0; i < count; i++) {
    const daysAgo = Math.floor(rand() * 7);
    const ts = new Date(now - daysAgo * 864e5 - Math.floor(rand() * 864e5));
    const routedModel = models[Math.floor(rand() * models.length)];
    const promptTokens = 80 + Math.floor(rand() * 1400);
    const completionTokens = 40 + Math.floor(rand() * 700);
    const price = config.prices[routedModel] || { input: 0.15, output: 0.6 };
    const cacheHit = rand() < 0.28;
    const costUsd = cacheHit ? 0 : Number(((promptTokens / 1e6) * price.input + (completionTokens / 1e6) * price.output).toFixed(8));
    const ttftMs = cacheHit ? 4 + Math.floor(rand() * 20) : 180 + Math.floor(rand() * 900);
    const tokensPerSec = cacheHit ? 0 : Math.round(25 + rand() * 70);
    store.logRequest({
      id: 'req_seed_' + i, timestamp: ts.toISOString(), seed: true,
      keyId: 'seed', keyName: keyNames[Math.floor(rand() * keyNames.length)],
      project: projects[Math.floor(rand() * projects.length)],
      requestedModel: 'auto', routedModel, provider: 'mock',
      promptTokens, completionTokens, costUsd, ttftMs, tokensPerSec,
      cacheHit, status: 200, latencyMs: ttftMs + Math.round((completionTokens / Math.max(1, tokensPerSec)) * 1000),
      fallbackUsed: false,
    });
    created++;
  }
  // Keep chronological order in memory for charts.
  store.requests.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return created;
}
module.exports = { seedDemoData };
