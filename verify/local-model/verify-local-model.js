'use strict';
/**
 * Alternative verification for the gateway's REAL provider adapter, without
 * any hosted account: a real local LLM (Qwen2.5-0.5B-Instruct, GGUF Q4_K_M)
 * served by llama.cpp's llama-server, which exposes an OpenAI-compatible
 * /v1/chat/completions endpoint. The gateway's fetch adapter
 * (src/providers.js OpenAICompatibleProvider) is pointed at it exactly as it
 * would be at a hosted provider — same code path, same SSE parsing, same
 * stream_options.include_usage handling. Only the upstream differs.
 *
 * What this proves / does not prove is written up in verify/README.md and
 * docs/RESEARCH.md. Measured numbers land in verify/results/local-model.json.
 *
 * Run: npm run setup:model (once) && npm run verify:model
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
const LLAMA_SERVER = path.join(ROOT, 'bin', 'llama-b13848', 'llama-server');
const MODEL_FILE = path.join(ROOT, 'models', 'qwen2.5-0.5b-instruct-q4_k_m.gguf');
const LLAMA_PORT = 18080;
const GATEWAY_PORT = 18787;
const FAST_MODEL = 'qwen2.5-0.5b-instruct';
const SMART_MODEL = 'qwen2.5-0.5b-instruct-smart'; // same weights; distinct name so routing/cache namespaces differ
const PRICES = { [FAST_MODEL]: { input: 0.15, output: 0.60 }, [SMART_MODEL]: { input: 2.50, output: 10.00 } };

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(url, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return Date.now() - t0;
    } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label} did not become healthy within ${timeoutMs}ms`);
    await sleep(250);
  }
}

function spawnLogged(cmd, args, options, logFile) {
  const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(logFile);
  child.stdout.pipe(log); child.stderr.pipe(log);
  return child;
}

async function streamChat(base, key, body) {
  const t0 = Date.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-project': 'verify-local-model' },
    body: JSON.stringify({ ...body, stream: true }),
  });
  const headers = Object.fromEntries(res.headers.entries());
  let ttftMs = null; let content = ''; let chunks = 0; let final = null; let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;
      const obj = JSON.parse(payload);
      const delta = obj.choices?.[0]?.delta?.content;
      if (delta) {
        if (ttftMs === null) ttftMs = Date.now() - t0;
        content += delta; chunks++;
      }
      if (obj.usage) final = obj;
    }
  }
  const totalMs = Date.now() - t0;
  const completionTokens = final?.usage?.completion_tokens ?? 0;
  const genMs = Math.max(1, totalMs - (ttftMs ?? totalMs));
  return {
    status: res.status, headers, content, chunks, ttftMs, totalMs,
    usage: final?.usage ?? null, gateway: final?.gateway ?? null,
    tokensPerSec: completionTokens ? Number((completionTokens / (genMs / 1000)).toFixed(1)) : 0,
  };
}

(async () => {
  const result = {
    ranAt: new Date().toISOString(),
    model: 'Qwen2.5-0.5B-Instruct (GGUF Q4_K_M) via llama.cpp llama-server b13848, CPU',
    modelFileBytes: fs.existsSync(MODEL_FILE) ? fs.statSync(MODEL_FILE).size : null,
    host: { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length, totalMemMb: Math.round(os.totalmem() / 1048576), node: process.version },
    checks,
  };
  if (!fs.existsSync(LLAMA_SERVER) || !fs.existsSync(MODEL_FILE)) {
    console.error('Missing llama-server or model file. Run: npm run setup:model');
    process.exit(2);
  }
  fs.mkdirSync(path.join(ROOT, 'results'), { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-verify-'));
  let llama; let gateway;
  try {
    console.log('[verify:model] starting llama-server (real local model) ...');
    const llamaT0 = Date.now();
    llama = spawnLogged(LLAMA_SERVER, [
      '--model', MODEL_FILE, '--host', '127.0.0.1', '--port', String(LLAMA_PORT),
      '--ctx-size', '2048', '--parallel', '1', '--threads', '4',
    ], {}, path.join(ROOT, 'results', 'llama-server.log'));
    result.modelLoadMs = await waitForHealth(`http://127.0.0.1:${LLAMA_PORT}/health`, 180000, 'llama-server');
    result.modelSpawnToHealthyMs = Date.now() - llamaT0;
    console.log(`[verify:model] llama-server healthy in ${result.modelSpawnToHealthyMs}ms`);

    result.loadAvgAtStart = os.loadavg();
    // Warmup: first generation pages the mmap'd weights in and is much
    // slower; record it separately so gateway numbers below are warm-model.
    const warmT0 = Date.now();
    const warm = await fetch(`http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: FAST_MODEL, temperature: 0, max_tokens: 8,
        messages: [{ role: 'user', content: 'Say hi.' }] }),
    });
    const warmData = await warm.json();
    result.warmup = { totalMs: Date.now() - warmT0, usage: warmData.usage ?? null,
      note: 'direct-to-upstream cold first generation (mmap page-in); gateway measurements below are warm' };
    console.log(`[verify:model] warmup generation ${result.warmup.totalMs}ms (cold)`);
    check('direct upstream completion works (warmup)', warm.ok && (warmData.usage?.completion_tokens ?? 0) > 0);

    const modelsRes = await fetch(`http://127.0.0.1:${LLAMA_PORT}/v1/models`);
    result.upstreamModels = (await modelsRes.json()).data?.map((m) => m.id);
    check('upstream /v1/models responds', modelsRes.ok, JSON.stringify(result.upstreamModels));

    console.log('[verify:model] starting gateway with real provider adapter -> llama-server ...');
    gateway = spawnLogged(process.execPath, [path.join(REPO, 'server.js')], {
      env: {
        ...process.env,
        PORT: String(GATEWAY_PORT), HOST: '127.0.0.1', ADMIN_TOKEN: 'verify-admin',
        DATA_DIR: dataDir,
        // Dummy key: llama-server needs no auth, but setting OPENAI_API_KEY is
        // what switches the gateway from mock mode to the real fetch adapter.
        OPENAI_API_KEY: 'local-llama-no-auth',
        OPENAI_BASE_URL: `http://127.0.0.1:${LLAMA_PORT}/v1`,
        FAST_MODEL, SMART_MODEL,
        PRICE_TABLE_JSON: JSON.stringify(PRICES),
        PROVIDER_TIMEOUT_MS: '180000',
      },
    }, path.join(ROOT, 'results', 'gateway-local-model.log'));
    await waitForHealth(`http://127.0.0.1:${GATEWAY_PORT}/health`, 30000, 'gateway');
    const base = `http://127.0.0.1:${GATEWAY_PORT}`;
    const health = await (await fetch(`${base}/health`)).json();
    check('gateway in real-provider mode', health.mode === 'real-provider', JSON.stringify(health));

    const created = await (await fetch(`${base}/admin/keys`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'verify-admin' },
      body: JSON.stringify({ name: 'verify-local-model', rpm: 60, spendLimitUsd: 1 }),
    })).json();
    const key = created.plaintext;
    check('virtual key created', typeof key === 'string' && key.startsWith('vk_'));

    // 1) Streaming, model=auto, simple prompt -> fast tier, real tokens.
    console.log('[verify:model] 1) streaming via virtual key -> routing -> real model (SSE) ...');
    const prompt1 = 'What is a token bucket? Answer in two sentences.';
    const s1 = await streamChat(base, key, {
      model: 'auto', temperature: 0, max_tokens: 96,
      messages: [{ role: 'user', content: prompt1 }],
    });
    result.streaming = { prompt: prompt1, ...s1, headers: undefined,
      routedModel: s1.headers['x-routed-model'], cache: s1.headers['x-cache'] };
    console.log(`    content: ${JSON.stringify(s1.content.slice(0, 200))}`);
    check('streaming 200 via real adapter', s1.status === 200);
    check('auto routed simple prompt to fast model', s1.headers['x-routed-model'] === FAST_MODEL, s1.headers['x-routed-model']);
    check('first request is a cache MISS', s1.headers['x-cache'] === 'MISS');
    check('real streamed content received', s1.content.length > 20 && s1.chunks > 3, `${s1.chunks} chunks, ${s1.content.length} chars`);
    check('real usage reported in final SSE chunk', (s1.usage?.completion_tokens ?? 0) > 0 && (s1.usage?.prompt_tokens ?? 0) > 0, JSON.stringify(s1.usage));
    check('TTFT measured', s1.ttftMs !== null, `${s1.ttftMs}ms TTFT, ${s1.totalMs}ms total, ${s1.tokensPerSec} tok/s`);

    // Cost with real usage: recompute from the price table and compare.
    const expectedCost = Number(((s1.usage.prompt_tokens / 1e6) * PRICES[FAST_MODEL].input
      + (s1.usage.completion_tokens / 1e6) * PRICES[FAST_MODEL].output).toFixed(8));
    result.streaming.expectedCostUsd = expectedCost;
    check('cost computed from real usage matches price table',
      Math.abs((s1.gateway?.cost_usd ?? -1) - expectedCost) < 1e-9,
      `gateway $${s1.gateway?.cost_usd} vs recomputed $${expectedCost}`);

    // 2) Exact repeat -> semantic cache HIT, $0, same content, fast.
    console.log('[verify:model] 2) exact repeat -> semantic cache ...');
    const s2 = await streamChat(base, key, {
      model: 'auto', temperature: 0, max_tokens: 96,
      messages: [{ role: 'user', content: prompt1 }],
    });
    result.cacheRepeat = { ttftMs: s2.ttftMs, totalMs: s2.totalMs, cache: s2.headers['x-cache'],
      similarity: s2.headers['x-cache-similarity'], gateway: s2.gateway };
    check('repeat is a cache HIT', s2.headers['x-cache'] === 'HIT', `similarity ${s2.headers['x-cache-similarity']}`);
    check('cache hit costs $0', s2.gateway?.cost_usd === 0);
    check('cache hit replays identical content', s2.content === s1.content);
    check('cache hit is much faster than generation', s2.totalMs < s1.totalMs, `${s2.totalMs}ms vs ${s1.totalMs}ms`);

    // 2b) Near-duplicate paraphrase: recorded observation, not a hard assert
    // (TF-IDF threshold behaviour is exactly what this measures).
    const s2b = await streamChat(base, key, {
      model: 'auto', temperature: 0, max_tokens: 96,
      messages: [{ role: 'user', content: 'In two sentences, what does a token bucket do?' }],
    });
    result.cacheParaphrase = { prompt: 'In two sentences, what does a token bucket do?',
      cache: s2b.headers['x-cache'], similarity: s2b.headers['x-cache-similarity'] ?? null, totalMs: s2b.totalMs,
      note: 'genuine paraphrase; TF-IDF bag-of-words similarity is expected to fall short of the 0.85 threshold — recorded, not asserted' };
    console.log(`    paraphrase observation: x-cache=${s2b.headers['x-cache']} similarity=${s2b.headers['x-cache-similarity'] ?? 'n/a'}`);

    // 3) Non-streaming, complex prompt -> smart tier.
    console.log('[verify:model] 3) non-streaming, complex prompt -> smart tier ...');
    const prompt3 = 'Explain why a token bucket rate limiter is better than a fixed window, step by step, and compare and analyze the trade-offs for an API endpoint.';
    const t3 = Date.now();
    const res3 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-project': 'verify-local-model' },
      body: JSON.stringify({ model: 'auto', temperature: 0, max_tokens: 96, messages: [{ role: 'user', content: prompt3 }] }),
    });
    const data3 = await res3.json();
    const total3 = Date.now() - t3;
    result.nonStreaming = { prompt: prompt3, status: res3.status, totalMs: total3,
      routedModel: res3.headers.get('x-routed-model'), cache: res3.headers.get('x-cache'),
      usage: data3.usage, gateway: data3.gateway,
      contentExcerpt: data3.choices?.[0]?.message?.content?.slice(0, 300) };
    console.log(`    content: ${JSON.stringify(result.nonStreaming.contentExcerpt)}`);
    check('non-streaming 200 via real adapter', res3.status === 200);
    check('auto routed complex prompt to smart model', res3.headers.get('x-routed-model') === SMART_MODEL,
      `${res3.headers.get('x-routed-model')} score=${data3.gateway?.routing_score} signals=${JSON.stringify(data3.gateway?.routing_signals)}`);
    check('non-streaming real usage + content', (data3.usage?.completion_tokens ?? 0) > 0
      && (data3.choices?.[0]?.message?.content?.length ?? 0) > 20, JSON.stringify(data3.usage));

    // 4) Analytics reflect the real requests.
    const analytics = await (await fetch(`${base}/admin/analytics`, { headers: { 'x-admin-token': 'verify-admin' } })).json();
    result.analyticsTotals = analytics.totals;
    result.analyticsCache = analytics.cache;
    check('analytics logged real requests', analytics.totals.requests >= 4 && analytics.totals.successful >= 4,
      JSON.stringify(analytics.totals));
    check('analytics recorded cache hit + real tokens',
      analytics.totals.cacheHits >= 1 && analytics.totals.completionTokens > 0);
  } catch (err) {
    result.error = err.stack || err.message;
    console.error('[verify:model] ERROR', err);
    check('harness completed without exception', false, err.message);
  } finally {
    if (gateway) gateway.kill('SIGTERM');
    if (llama) llama.kill('SIGTERM');
    await sleep(500);
    if (gateway) gateway.kill('SIGKILL');
    if (llama) llama.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
    result.passed = checks.filter((c) => c.ok).length;
    result.failed = checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(ROOT, 'results', 'local-model.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(`[verify:model] ${result.passed} passed, ${result.failed} failed -> results/local-model.json`);
    process.exit(result.failed ? 1 : 0);
  }
})();
