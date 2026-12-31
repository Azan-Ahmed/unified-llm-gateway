'use strict';
/**
 * Configuration from environment. No secrets in code: provider keys and the
 * admin token come from env only. Defaults make the local mock demo run with
 * zero setup; the demo admin token must be changed before any real deployment.
 *
 * Prices are USD per 1M tokens {input, output}. Override/extend with
 * PRICE_TABLE_JSON, e.g. '{"my-model":{"input":1,"output":2}}'.
 */
const DEFAULT_PRICES = {
  'mock-fast': { input: 0.15, output: 0.60 },
  'mock-smart': { input: 2.50, output: 10.00 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4o': { input: 2.50, output: 10.00 },
  'gpt-4.1-mini': { input: 0.40, output: 1.60 },
  'gpt-4.1': { input: 2.00, output: 8.00 },
};

function parsePrices(env) {
  const table = { ...DEFAULT_PRICES };
  if (env.PRICE_TABLE_JSON) {
    try {
      const extra = JSON.parse(env.PRICE_TABLE_JSON);
      for (const [model, p] of Object.entries(extra)) {
        if (p && Number.isFinite(p.input) && Number.isFinite(p.output)) {
          table[model] = { input: p.input, output: p.output };
        }
      }
    } catch {
      console.error('[config] PRICE_TABLE_JSON is not valid JSON; ignoring it.');
    }
  }
  return table;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadConfig(env = process.env) {
  const realProvider = Boolean(env.OPENAI_API_KEY);
  return {
    port: num(env.PORT, 8787),
    host: env.HOST || '127.0.0.1',
    adminToken: env.ADMIN_TOKEN || 'admin-demo',
    adminTokenIsDefault: !env.ADMIN_TOKEN,
    dataDir: env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'),
    // Real provider (any OpenAI-compatible endpoint). Unset => mock demo mode.
    providerBaseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    providerApiKey: env.OPENAI_API_KEY || '',
    realProvider,
    fastModel: env.FAST_MODEL || (realProvider ? 'gpt-4o-mini' : 'mock-fast'),
    smartModel: env.SMART_MODEL || (realProvider ? 'gpt-4o' : 'mock-smart'),
    providerTimeoutMs: num(env.PROVIDER_TIMEOUT_MS, 30000),
    mockTokenDelayMs: env.MOCK_TOKEN_DELAY_MS === undefined ? 12 : Math.max(0, Number(env.MOCK_TOKEN_DELAY_MS) || 0),
    cacheEnabled: env.CACHE_ENABLED !== 'false',
    cacheThreshold: Math.min(1, Math.max(0, Number(env.CACHE_THRESHOLD) || 0.85)),
    cacheMaxEntries: num(env.CACHE_MAX_ENTRIES, 500),
    maxBodyBytes: num(env.MAX_BODY_BYTES, 256 * 1024),
    prices: parsePrices(env),
    // Optional shared rate limiter: REDIS_URL=redis://[:password@]host:port[/db]
    // Unset => in-memory token bucket (single instance). See src/ratelimit-redis.js.
    redisUrl: env.REDIS_URL || null,
  };
}

module.exports = { loadConfig, DEFAULT_PRICES };
