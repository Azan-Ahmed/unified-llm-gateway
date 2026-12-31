'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('./store');
const { TokenBucketLimiter } = require('./ratelimit');
const { RedisTokenBucketLimiter } = require('./ratelimit-redis');
const { SemanticCache } = require('./cache');
const { route, SIGNALS, SMART_THRESHOLD, promptText } = require('./router');
const { calculateCost } = require('./cost');
const { MockProvider, OpenAICompatibleProvider, providerFor } = require('./providers');
const { aggregate } = require('./analytics');
const { seedDemoData } = require('./seed');

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body);
}
function sendError(res, status, message, code, headers = {}) {
  sendJson(res, status, { error: { message, type: code, code } }, headers);
}
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function validateChat(body) {
  if (!body || typeof body !== 'object') return 'Body must be a JSON object.';
  if (!Array.isArray(body.messages) || body.messages.length === 0) return '"messages" must be a non-empty array.';
  if (body.messages.length > 100) return '"messages" is limited to 100 entries.';
  for (const m of body.messages) {
    if (!m || !['system', 'user', 'assistant', 'tool'].includes(m.role)) return 'Each message needs role system|user|assistant|tool.';
    if (typeof m.content !== 'string' || m.content.length === 0) return 'Each message needs non-empty string content.';
    if (m.content.length > 100000) return 'Message content too long (100k chars max).';
  }
  if (body.model !== undefined && typeof body.model !== 'string') return '"model" must be a string.';
  if (body.temperature !== undefined && (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) return '"temperature" must be 0–2.';
  if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 128000)) return '"max_tokens" must be an integer 1–128000.';
  if (body.stream !== undefined && typeof body.stream !== 'boolean') return '"stream" must be a boolean.';
  return null;
}

function createApp(config) {
  const store = new Store(config.dataDir);
  // Rate limiter: injected (tests) > Redis (REDIS_URL, shared across replicas)
  // > in-memory (single instance default).
  const limiter = config.limiter
    || (config.redisUrl ? new RedisTokenBucketLimiter({ url: config.redisUrl }) : new TokenBucketLimiter());
  const cache = new SemanticCache({ threshold: config.cacheThreshold, maxEntries: config.cacheMaxEntries });
  const providers = { mock: new MockProvider(config), real: new OpenAICompatibleProvider(config) };
  const publicDir = path.join(__dirname, '..', 'public');

  const isAdmin = (req) => {
    const token = req.headers['x-admin-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return token && token === config.adminToken;
  };

  async function handleChat(req, res) {
    const started = Date.now();
    const requestId = 'req_' + crypto.randomBytes(8).toString('hex');
    // --- auth: virtual key ---
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const key = store.findKeyByPlaintext(bearer);
    if (!key) return sendError(res, 401, 'Invalid or revoked virtual API key. Create one in the dashboard or via POST /admin/keys.', 'invalid_api_key', { 'x-request-id': requestId });
    // --- spend limit ---
    if (key.spendLimitUsd !== null && key.spentUsd >= key.spendLimitUsd) {
      return sendError(res, 402, `Spend limit reached for key "${key.name}" ($${key.spentUsd.toFixed(6)} / $${key.spendLimitUsd}).`, 'spend_limit_exceeded', { 'x-request-id': requestId });
    }
    // --- rate limit ---
    let rl;
    try {
      rl = await limiter.tryConsume(key.id, key.rpm); // sync in-memory or async Redis
    } catch (err) {
      // Fail closed: silently falling back to per-process limits would break
      // the shared-limit guarantee Redis was configured for.
      console.error('[gateway] rate limiter unavailable:', err.message);
      return sendError(res, 503, 'Rate limiter unavailable. Retry shortly.', 'rate_limiter_unavailable', { 'x-request-id': requestId, 'retry-after': '1' });
    }
    if (!rl.allowed) {
      return sendError(res, 429, `Rate limit exceeded (${key.rpm} RPM for key "${key.name}"). Retry after ${rl.retryAfterMs}ms.`, 'rate_limit_exceeded',
        { 'x-request-id': requestId, 'retry-after': String(Math.ceil(rl.retryAfterMs / 1000)) });
    }
    // --- body + validation ---
    let body;
    try {
      const raw = await readBody(req, config.maxBodyBytes);
      body = JSON.parse(raw || '{}');
    } catch (err) {
      return sendError(res, err.status || 400, err.status === 413 ? err.message : 'Body is not valid JSON.', 'invalid_request', { 'x-request-id': requestId });
    }
    const invalid = validateChat(body);
    if (invalid) return sendError(res, 400, invalid, 'invalid_request', { 'x-request-id': requestId });

    const project = String(req.headers['x-project'] || body.project || 'default').slice(0, 80);
    const routing = route(body.model || 'auto', body.messages, config);
    const prompt = promptText(body.messages);
    const stream = body.stream === true;
    const baseHeaders = {
      'x-request-id': requestId,
      'x-requested-model': routing.requestedModel,
      'x-routed-model': routing.routedModel,
    };

    const finish = ({ status, routedModel, provider, usage, costUsd, ttftMs, cacheHit, similarity, fallbackUsed }) => {
      const latencyMs = Date.now() - started;
      // Streaming: generation time excludes TTFT. Non-streaming: TTFT == latency,
      // so TPS is measured over the whole request instead.
      const genMs = Math.max(1, stream ? latencyMs - (ttftMs || 0) : latencyMs);
      const tokensPerSec = usage && !cacheHit ? Number((usage.completion_tokens / (genMs / 1000)).toFixed(1)) : 0;
      if (status === 200 && costUsd > 0) store.recordSpend(key, costUsd);
      store.logRequest({
        id: requestId, timestamp: new Date().toISOString(), seed: false,
        keyId: key.id, keyName: key.name, project,
        requestedModel: routing.requestedModel, routedModel, provider,
        promptTokens: usage?.prompt_tokens ?? 0, completionTokens: usage?.completion_tokens ?? 0,
        costUsd, ttftMs, tokensPerSec, cacheHit, cacheSimilarity: similarity ?? null,
        status, latencyMs, fallbackUsed: Boolean(fallbackUsed),
      });
      return { latencyMs, tokensPerSec };
    };

    // --- semantic cache lookup (namespace = routed model) ---
    let cacheMissSimilarity = null; // best-candidate similarity on a miss (observability)
    if (config.cacheEnabled) {
      const hit = cache.lookup(routing.routedModel, prompt);
      if (!hit.hit) cacheMissSimilarity = hit.similarity;
      if (hit.hit) {
        const { content, usage } = hit.response;
        const ttftMs = Date.now() - started;
        const meta = { cache: 'hit', similarity: Number(hit.similarity.toFixed(4)), routed_model: routing.routedModel, cost_usd: 0, request_id: requestId };
        finish({ status: 200, routedModel: routing.routedModel, provider: 'cache', usage, costUsd: 0, ttftMs, cacheHit: true, similarity: hit.similarity });
        const headers = { ...baseHeaders, 'x-cache': 'HIT', 'x-cache-similarity': meta.similarity.toFixed(4), 'x-cost-usd': '0' };
        if (!stream) {
          return sendJson(res, 200, completionObject(requestId, routing.routedModel, content, usage, meta), headers);
        }
        // Replay cached answer as an SSE stream (documented choice).
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', ...headers });
        for (const w of content.split(/(?<=\s)/)) res.write(sseChunk(requestId, routing.routedModel, w));
        res.write(sseFinal(requestId, routing.routedModel, usage, meta));
        return res.end('data: [DONE]\n\n');
      }
    }

    // --- provider call with fallback chain ---
    const candidates = [routing.routedModel, ...routing.fallbackChain.filter((m) => m !== routing.routedModel)];
    let lastError = null;

    if (!stream) {
      for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        try {
          const provider = providerFor(model, config, providers);
          const t0 = Date.now();
          const result = await provider.complete({ model, messages: body.messages, temperature: body.temperature, maxTokens: body.max_tokens });
          const ttftMs = Date.now() - t0; // non-streaming: TTFT == full latency (documented)
          const { costUsd } = calculateCost(config.prices, model, result.usage.prompt_tokens, result.usage.completion_tokens);
          if (config.cacheEnabled) cache.store(routing.routedModel, prompt, { content: result.content, usage: result.usage });
          const meta = gatewayMeta(requestId, routing, model, costUsd, i > 0);
          finish({ status: 200, routedModel: model, provider: result.provider, usage: result.usage, costUsd, ttftMs, cacheHit: false, fallbackUsed: i > 0 });
          return sendJson(res, 200, completionObject(requestId, model, result.content, result.usage, meta),
            { ...baseHeaders, 'x-routed-model': model, 'x-cache': 'MISS', ...(cacheMissSimilarity !== null ? { 'x-cache-similarity': cacheMissSimilarity.toFixed(4) } : {}), 'x-cost-usd': String(costUsd), 'x-fallback-used': String(i > 0) });
        } catch (err) { lastError = err; }
      }
      finish({ status: lastError?.status || 502, routedModel: routing.routedModel, provider: 'none', usage: null, costUsd: 0, ttftMs: null, cacheHit: false });
      return sendError(res, lastError?.status || 502, `All providers failed. Last error: ${lastError?.message}`, 'provider_error', baseHeaders);
    }

    // Streaming: try candidates until one yields its first token; after that
    // the stream is committed (cannot fall back mid-stream — documented).
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const provider = providerFor(model, config, providers);
      const iterator = provider.stream({ model, messages: body.messages, temperature: body.temperature, maxTokens: body.max_tokens })[Symbol.asyncIterator]();
      let first;
      try { first = await iterator.next(); } catch (err) { lastError = err; continue; }
      const ttftMs = Date.now() - started;
      res.writeHead(200, {
        'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive',
        ...baseHeaders, 'x-routed-model': model, 'x-cache': 'MISS', ...(cacheMissSimilarity !== null ? { 'x-cache-similarity': cacheMissSimilarity.toFixed(4) } : {}), 'x-fallback-used': String(i > 0),
      });
      let content = ''; let usage = null;
      const emit = (chunk) => {
        if (chunk.delta) { content += chunk.delta; res.write(sseChunk(requestId, model, chunk.delta)); }
        if (chunk.usage) usage = chunk.usage;
      };
      if (!first.done) emit(first.value);
      try {
        for (;;) { const next = await iterator.next(); if (next.done) break; emit(next.value); }
      } catch (err) {
        res.write(`data: ${JSON.stringify({ error: { message: `Stream interrupted: ${err.message}`, code: 'stream_error' } })}\n\n`);
        finish({ status: 502, routedModel: model, provider: provider.name, usage, costUsd: 0, ttftMs, cacheHit: false, fallbackUsed: i > 0 });
        return res.end('data: [DONE]\n\n');
      }
      usage = usage || { prompt_tokens: 0, completion_tokens: 0 };
      const { costUsd } = calculateCost(config.prices, model, usage.prompt_tokens, usage.completion_tokens);
      if (config.cacheEnabled) cache.store(routing.routedModel, prompt, { content, usage });
      const meta = gatewayMeta(requestId, routing, model, costUsd, i > 0);
      finish({ status: 200, routedModel: model, provider: provider.name, usage, costUsd, ttftMs, cacheHit: false, fallbackUsed: i > 0 });
      res.write(sseFinal(requestId, model, usage, meta));
      return res.end('data: [DONE]\n\n');
    }
    finish({ status: lastError?.status || 502, routedModel: routing.routedModel, provider: 'none', usage: null, costUsd: 0, ttftMs: null, cacheHit: false });
    return sendError(res, lastError?.status || 502, `All providers failed. Last error: ${lastError?.message}`, 'provider_error', baseHeaders);
  }

  function gatewayMeta(requestId, routing, model, costUsd, fallbackUsed) {
    return {
      request_id: requestId, cache: 'miss', requested_model: routing.requestedModel,
      routed_model: model, routing_tier: routing.tier, routing_score: routing.score,
      routing_signals: routing.signals, fallback_used: fallbackUsed, cost_usd: costUsd,
    };
  }
  function completionObject(id, model, content, usage, meta) {
    return {
      id: 'chatcmpl-' + id.replace('req_', ''), object: 'chat.completion',
      created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
      gateway: meta,
    };
  }
  function sseChunk(id, model, delta) {
    return `data: ${JSON.stringify({
      id: 'chatcmpl-' + id.replace('req_', ''), object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
    })}\n\n`;
  }
  function sseFinal(id, model, usage, meta) {
    return `data: ${JSON.stringify({
      id: 'chatcmpl-' + id.replace('req_', ''), object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
      gateway: meta,
    })}\n\n`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;

      if (p === '/health') return sendJson(res, 200, { status: 'ok', mode: config.realProvider ? 'real-provider' : 'mock-demo', rate_limiter: config.redisUrl ? 'redis' : 'memory', uptime_s: Math.round(process.uptime()) });

      if (p === '/v1/chat/completions' && req.method === 'POST') return await handleChat(req, res);

      if (p === '/v1/models' && req.method === 'GET') {
        const data = ['auto', 'fast', 'smart', config.fastModel, config.smartModel, 'mock-fast', 'mock-smart']
          .filter((v, i, a) => a.indexOf(v) === i)
          .map((id) => ({ id, object: 'model', owned_by: 'unified-llm-gateway' }));
        return sendJson(res, 200, { object: 'list', data });
      }

      // --- admin API ---
      if (p.startsWith('/admin/')) {
        if (!isAdmin(req)) return sendError(res, 401, 'Admin token required (x-admin-token header).', 'admin_unauthorized');
        if (p === '/admin/keys' && req.method === 'GET') return sendJson(res, 200, { keys: store.publicKeys() });
        if (p === '/admin/keys' && req.method === 'POST') {
          const body = JSON.parse((await readBody(req, config.maxBodyBytes)) || '{}');
          if (!body.name || typeof body.name !== 'string') return sendError(res, 400, '"name" is required.', 'invalid_request');
          if (body.spendLimitUsd != null && (!Number.isFinite(body.spendLimitUsd) || body.spendLimitUsd < 0)) return sendError(res, 400, '"spendLimitUsd" must be a non-negative number or null.', 'invalid_request');
          if (body.rpm != null && (!Number.isInteger(body.rpm) || body.rpm < 1 || body.rpm > 100000)) return sendError(res, 400, '"rpm" must be an integer 1–100000.', 'invalid_request');
          const { key, plaintext } = store.createKey(body);
          const { hash, ...pub } = key;
          return sendJson(res, 201, { key: pub, plaintext, note: 'Shown once. Only its SHA-256 hash is stored.' });
        }
        const revokeMatch = p.match(/^\/admin\/keys\/([\w-]+)$/);
        if (revokeMatch && req.method === 'DELETE') {
          return store.revokeKey(revokeMatch[1])
            ? sendJson(res, 200, { revoked: revokeMatch[1] })
            : sendError(res, 404, 'Key not found.', 'not_found');
        }
        if (p === '/admin/analytics' && req.method === 'GET') {
          return sendJson(res, 200, {
            ...aggregate(store.requests),
            cache: { ...cache.stats, entries: cache.entries.length, threshold: cache.threshold, enabled: config.cacheEnabled },
            mode: config.realProvider ? 'real-provider' : 'mock-demo',
            models: { fast: config.fastModel, smart: config.smartModel },
          });
        }
        if (p === '/admin/routing' && req.method === 'GET') {
          return sendJson(res, 200, {
            aliases: { auto: 'classify prompt, then fast or smart', fast: config.fastModel, smart: config.smartModel },
            smartThreshold: SMART_THRESHOLD,
            signals: SIGNALS.map(({ id, weight, label }) => ({ id, weight, label })),
            fallback: 'On provider error/timeout before the first token, the other tier is tried; explicit models fall back to the fast model.',
            prices: config.prices,
          });
        }
        if (p === '/admin/seed' && req.method === 'POST') {
          const created = seedDemoData(store, config);
          return sendJson(res, 201, { seeded: created, note: 'Synthetic demo rows, labelled seed:true. Delete data/ to reset.' });
        }
        if (p === '/admin/cache' && req.method === 'DELETE') { cache.clear(); return sendJson(res, 200, { cleared: true }); }
        return sendError(res, 404, 'Unknown admin route.', 'not_found');
      }

      // --- static dashboard ---
      const staticFiles = { '/': 'index.html', '/index.html': 'index.html', '/styles.css': 'styles.css', '/app.js': 'app.js' };
      if (staticFiles[p] && req.method === 'GET') {
        const file = path.join(publicDir, staticFiles[p]);
        const type = p.endsWith('.css') ? 'text/css' : p.endsWith('.js') ? 'text/javascript' : 'text/html';
        res.writeHead(200, { 'content-type': type + '; charset=utf-8' });
        return res.end(fs.readFileSync(file));
      }
      return sendError(res, 404, 'Not found. Dashboard at /, API at POST /v1/chat/completions.', 'not_found');
    } catch (err) {
      console.error('[gateway]', err);
      if (!res.headersSent) sendError(res, 500, 'Internal gateway error.', 'internal_error');
      else res.end();
    }
  });

  return { server, store, cache, limiter, config };
}
module.exports = { createApp, validateChat };
