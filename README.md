# unified-llm-gateway

[![CI](https://github.com/Azan-Ahmed/unified-llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Azan-Ahmed/unified-llm-gateway/actions/workflows/ci.yml)

**Live demo:** https://unified-llm-gateway-yenr.onrender.com _(free tier — first load may take ~50s to wake)_

One OpenAI-compatible endpoint in front of your LLM providers — with per-consumer
**virtual API keys** (spend limits + RPM rate limits), **heuristic model routing**
with fallback, a **semantic cache**, and **cost/latency analytics** in a built-in
dashboard. Built by [Tafsirul Ahmed Azan](https://github.com/Azan-Ahmed) (RUET CSE).

**Zero dependencies.** Plain Node.js (≥20) built-ins only — `node server.js` runs
everything, `npm test` tests everything, no `npm install`, no build step, no CDN.
That is a deliberate substitution for the usual Next.js/Fastify + Postgres + Redis
stack: the production topology is described in `docker-compose.yml` and the roadmap,
but the shipped app runs and is fully testable anywhere Node runs.

**Honest demo mode:** with no provider key configured, a deterministic built-in
**mock provider** answers (streaming, usage, simulated failure mode), so every
gateway feature — auth, limits, routing, caching, fallback, analytics — works
offline. Set `OPENAI_API_KEY` to route to a real OpenAI-compatible provider through
the fetch adapter in `src/providers.js`. That adapter has been **verified against a
real local model** (Qwen2.5-0.5B via llama.cpp) plus real Redis and Postgres
servers, all in user space — see [Verification](#verification-alternative-paths-actually-run)
and [`verify/`](verify/). It has **not** been run against a hosted provider
(no key was available); the remaining gap is listed there too.

![Dashboard: overview stats and cost/TTFT/tokens-per-sec charts over seeded demo data](docs/screenshot.png)

## Quickstart (exactly what was run to verify this build)

```bash
node server.js            # http://127.0.0.1:8787  (mock demo mode)
npm test                  # 26 tests, node:test
npm run seed              # optional: 140 labelled synthetic demo rows for the dashboard
```

Then open <http://127.0.0.1:8787> — create a virtual key in the dashboard
(admin token default `admin-demo`; change it, see Configuration), paste it into
the live tester, and send a request. Or from the shell:

```bash
# 1. Create a virtual key (admin API). Plaintext is shown once; only its SHA-256 is stored.
curl -s -X POST http://127.0.0.1:8787/admin/keys \
  -H 'x-admin-token: admin-demo' -H 'content-type: application/json' \
  -d '{"name":"web-app","rpm":60,"spendLimitUsd":1.00}'
# -> {"key":{...},"plaintext":"vk_...","note":"Shown once. Only its SHA-256 hash is stored."}

# 2. Non-streaming completion (model "auto" = heuristic routing)
curl -si -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer vk_...' -H 'content-type: application/json' \
  -H 'x-project: my-app' \
  -d '{"model":"auto","messages":[{"role":"user","content":"What is a token bucket?"}]}'
# Headers: x-routed-model: mock-fast · x-cache: MISS · x-cost-usd: 0.0000693
# Send the same prompt again -> x-cache: HIT, x-cost-usd: 0

# 3. Streaming (SSE, OpenAI chunk format, ends with data: [DONE])
curl -sN -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer vk_...' -H 'content-type: application/json' \
  -d '{"model":"smart","stream":true,"messages":[{"role":"user","content":"Prove why caching helps, step by step"}]}'

# 4. Fallback demo: the mock failure mode falls back to the fast model
curl -si -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer vk_...' -H 'content-type: application/json' \
  -d '{"model":"mock-fail","messages":[{"role":"user","content":"hello"}]}' | grep -i x-fallback
# -> x-fallback-used: true
```

Any OpenAI client works by pointing its base URL at `http://127.0.0.1:8787/v1`
and using a virtual key.

## Features

- **OpenAI-compatible API** — `POST /v1/chat/completions` (streaming SSE forwarded
  chunk-by-chunk, never buffered whole; non-streaming JSON), `GET /v1/models`,
  `GET /health`. Responses carry a `gateway` metadata object + `x-routed-model`,
  `x-cache`, `x-cost-usd`, `x-fallback-used` headers.
- **Provider adapters** — real OpenAI-compatible adapter (base URL + key from env,
  timeouts via `AbortController`, `stream_options.include_usage` for streamed usage;
  verified end-to-end against a real local Qwen2.5-0.5B model — see Verification)
  and a deterministic mock provider (default; paced token streaming, estimated usage,
  any model name containing `fail` simulates a provider outage).
- **Virtual keys** — create/revoke via admin API or dashboard; SHA-256 hashed at rest,
  plaintext shown once, constant-time comparison. Per-key **spend limit (USD) → 402**
  and **RPM token-bucket rate limit → 429 + Retry-After**; bad/revoked key → **401**.
- **Routing** — aliases `auto` / `fast` / `smart`. `auto` runs a transparent heuristic
  classifier (code fences, engineering/reasoning keywords, math, length, multi-question,
  structured output — weights in `src/router.js`, shown in the dashboard) and routes
  easy → fast/cheap, complex → smart. **Fallback chain** on provider error/timeout
  before the first token (mid-stream failures cannot fall back — documented in code).
- **Semantic cache** — offline hashing TF-IDF embeddings (unigrams+bigrams, 512-dim,
  incremental IDF) + cosine similarity, threshold configurable (default 0.85),
  namespaced by routed model. Hits reported in headers/body/analytics and cost $0.
  Cached answers are **replayed as SSE** for streaming clients; streamed misses are
  collected and stored, so both modes share one cache.
- **Analytics** — every request logged to `data/requests.jsonl` (timestamp, key,
  project tag via `x-project` header, requested/routed model, provider, tokens, cost
  from the configurable price table, TTFT, tokens/sec, cache hit, status, latency).
  Dashboard charts (hand-rolled SVG, no CDN): cost/TTFT/TPS per day, cache hit rate,
  cost by key and by project, recent requests, key management, routing rules view,
  and a live streaming request tester. `npm run seed` / the seed button adds
  **clearly labelled synthetic** history (`seed: true`) so charts aren't empty.
- **Hardening basics** — input validation, 256 KB body cap (configurable), provider
  timeouts, OpenAI-style error objects, no secrets in code, admin-token-gated admin API.

## Architecture

```mermaid
flowchart LR
  client[OpenAI client / dashboard tester] -->|Bearer virtual key| gw
  subgraph gw[unified-llm-gateway · zero-dep Node]
    auth[virtual-key auth<br/>spend + RPM token bucket] --> router[heuristic router<br/>auto / fast / smart]
    router --> cache{semantic cache<br/>TF-IDF + cosine}
    cache -->|hit: replay, $0| out[response + gateway metadata]
    cache -->|miss| prov[provider adapter<br/>+ fallback chain]
    prov --> out
    out --> log[(data/requests.jsonl<br/>data/keys.json hashes)]
  end
  prov -->|OPENAI_API_KEY set| real[OpenAI-compatible provider]
  prov -->|default| mock[deterministic mock provider]
  log --> dash[dashboard: cost · TTFT · TPS<br/>cache rate · keys · routing]
```

## Configuration

All via environment (see `.env.example`). Nothing is required for the mock demo.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Listen address |
| `ADMIN_TOKEN` | `admin-demo` ⚠️ | Admin API/dashboard token — **change before deploying** |
| `OPENAI_API_KEY` | unset | Set → real provider mode; unset → mock demo |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint |
| `FAST_MODEL` / `SMART_MODEL` | `mock-fast`/`mock-smart`, or `gpt-4o-mini`/`gpt-4o` in real mode | Alias targets |
| `PROVIDER_TIMEOUT_MS` | `30000` | Upstream timeout |
| `CACHE_ENABLED` / `CACHE_THRESHOLD` / `CACHE_MAX_ENTRIES` | `true` / `0.85` / `500` | Semantic cache |
| `MAX_BODY_BYTES` | `262144` | Request size limit |
| `MOCK_TOKEN_DELAY_MS` | `12` | Mock streaming pace (0 in tests) |
| `DATA_DIR` | `./data` | Keys + request log (gitignored) |
| `PRICE_TABLE_JSON` | built-in table | `{"model":{"input":$/1M,"output":$/1M}}` overrides |
| `REDIS_URL` | unset | `redis://[:password@]host:port[/db]` → shared Redis token-bucket rate limits across replicas (Lua script, zero-dep RESP client in `src/ratelimit-redis.js`); unset → in-memory. Fails closed (503) if Redis is unreachable |

Admin API: `GET/POST /admin/keys`, `DELETE /admin/keys/:id`, `GET /admin/analytics`,
`GET /admin/routing`, `POST /admin/seed`, `DELETE /admin/cache`
(all require `x-admin-token`).

## Tests

```bash
npm test   # node --test test/*.test.js — 26 tests
```

Covers: token-bucket burst/refill/cap/isolation, routing classifier + aliases +
fallback chains, cost math, semantic-cache hit/miss/namespace isolation, the Redis
limiter adapter (fake eval client, RESP parser, URL parsing, async-limiter wiring,
fail-closed 503), and end-to-end API tests on an ephemeral port (key lifecycle,
401/402/429, OpenAI response shape, cache HIT at $0, SSE streaming, fallback in both
modes, validation, dashboard + analytics serving). Real-server verification lives
in [`verify/`](verify/) so `npm test` stays offline and zero-dependency.

## Verification (alternative paths, actually run)

Everything that normally needs an account or hosted service was verified
against a real user-space alternative instead. Harness, exact commands,
environment failures and full numbers: [`verify/README.md`](verify/README.md);
raw results in [`verify/results/`](verify/results/). Summary of the
2026-12-31 run (4 shared vCPUs, 8 GB RAM, Node 24):

- **Real provider adapter → real local model** (`verify:model`, 20/20):
  Qwen2.5-0.5B-Instruct GGUF Q4_K_M (491 MB) served by llama.cpp
  `llama-server`, gateway pointed at it exactly as at a hosted provider.
  Streaming through virtual key → routing → SSE: TTFT 223 ms, 22.1 tok/s
  warm (8.9 tok/s in another warm run; 1.3 tok/s cold under CPU contention),
  real usage (40 prompt / 51 completion tokens), cost $0.0000366 matching
  price-table recomputation. Exact repeat: semantic-cache HIT at $0 in 6 ms
  vs 2,533 ms. A genuine paraphrase **missed** (TF-IDF similarity 0.6875 <
  0.85 threshold) — the cache catches near-exact repeats, not rewordings.
  Non-streaming complex prompt routed to the smart tier with real usage.
- **Real Redis** (`verify:redis`, 12/12): Redis 8.12.2 in user space.
  The Lua token bucket in `src/ratelimit-redis.js` (now wired behind
  `REDIS_URL`) held exactly under 30-way concurrency (10/30 allowed at
  capacity 10) and across two limiter instances; refill timing correct;
  EVAL round-trip avg 0.06 ms localhost; gateway enforced RPM 3 as
  `200,200,200,429` and the limit survived a gateway restart.
- **Real Postgres** (`verify:postgres`, 9/9): PostgreSQL 19.0 in user
  space. [`db/schema.sql`](db/schema.sql) (keys / request log / cache
  entries) applies idempotently; hash key lookup, log inserts, cost-by-key/
  project aggregations, spend accrual, and cosine nearest-neighbour over
  `REAL[]` embeddings in plain SQL (similarity 0.9997) all verified.
  **pgvector is blocked on embedded builds**: `CREATE EXTENSION vector`
  → `[0A000] extension "vector" is not available` (extension files not
  shipped); the ANN variant stays commented in the schema.

Still unverified: any hosted provider with a real key (auth errors, provider
429s, tool-call chunks, billing-exact usage), pgvector ANN, the
`docker-compose.yml` stack as a whole, and multi-replica behaviour beyond
the shared Redis bucket.

## Honest limitations

- **Real provider adapter is verified against a local OpenAI-compatible endpoint**
  (llama.cpp + Qwen2.5-0.5B, see Verification), **not against a hosted provider**.
  Provider-specific behaviour (auth errors, 429 bodies, tool calls, usage fields)
  may differ; verify with your key before relying on it.
- **State:** rate-limit buckets can be shared via Redis (`REDIS_URL`, verified
  against a real server; fails closed with 503 if Redis is down, no TLS/cluster
  support in the zero-dep RESP client). The semantic cache is still in-memory and
  keys/log are JSON/JSONL files — correct for one instance; the Postgres schema
  and queries are verified (`db/schema.sql`, `verify:postgres`) but the app is not
  yet rewired to use them.
- **Cache embeddings are bag-of-words TF-IDF**, not a neural embedding: paraphrases
  with no shared vocabulary miss, and word order is mostly ignored. Threshold defaults
  strict (0.85) to limit false hits. Provider-embedding + pgvector upgrade is on the roadmap.
- **Spend check is pre-request**: a request that crosses the cap completes; the next
  one gets 402. Token counts in mock mode are estimates (chars/4).
- **TTFT for non-streaming** equals full latency by definition; TPS is then measured
  over the whole request.
- Demo admin token default exists for zero-setup local runs; the server warns loudly.
  There is no user-account system — the admin token is the only admin credential.

## Roadmap

- [x] Verify the real provider adapter against a real OpenAI-compatible endpoint
      (local Qwen2.5-0.5B via llama.cpp — `verify:model`); hosted provider still TODO
- [ ] Rewire the store to Postgres (schema + queries verified — `db/schema.sql`,
      `verify:postgres`) + pgvector semantic cache with provider embeddings
      (pgvector blocked on embedded builds, see Verification)
- [x] Redis token-bucket adapter (Lua script) for multi-replica rate limits
      (`REDIS_URL`, verified against real Redis — `verify:redis`)
- [ ] Per-key model allowlists, daily/monthly budget windows, alert webhooks
- [ ] Learned routing (train on logged prompts/outcomes) behind the same interface
- [ ] Prometheus metrics endpoint; OpenTelemetry traces

## Screenshots

![Dashboard screenshot](docs/screenshot.png)

The dashboard is a dark infra-console UI: overview stats, cost/TTFT/TPS charts,
cache hit rate, cost by key/project, live tester, key management, routing rules.
(Screenshot shows seeded synthetic demo data, labelled as such in the UI.)

## Research

Design notes and sources (OpenAI SSE format, token bucket, semantic caching):
[docs/RESEARCH.md](docs/RESEARCH.md).

## License

MIT
