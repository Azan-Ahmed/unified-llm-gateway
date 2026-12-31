# Research notes — design choices and sources

Brief notes behind the implementation. Sources were checked on 2026-12-31.

## OpenAI Chat Completions + SSE streaming

- The gateway exposes `POST /v1/chat/completions` with the OpenAI request/response
  shape (`messages`, `choices[0].message`, `usage`) so existing OpenAI clients work
  by changing only the base URL and key.
- Streaming uses Server-Sent Events: each event is `data: {json}` with a
  `chat.completion.chunk` object carrying `choices[0].delta.content`, and the stream
  ends with a literal `data: [DONE]`. The final chunk carries an empty delta and a
  `finish_reason`.
- Usage in a stream is opt-in upstream: send `stream_options: {"include_usage": true}`
  and counts arrive in an extra final chunk (whose `choices` may be empty). The real
  provider adapter does exactly this, and the gateway always emits a final chunk with
  `usage` + a `gateway` metadata object (routed model, cost, cache, fallback), because
  a gateway that cannot report usage cannot enforce spend limits.
- Sources: OpenAI API reference (Chat Completions / streaming),
  https://platform.openai.com/docs/api-reference/chat/create and
  https://platform.openai.com/docs/guides/streaming-responses ; streaming-format
  summary cross-checked at https://repley.com/blog/streaming-llm-responses-sse

## Token-bucket rate limiting

- Chosen over fixed windows because it allows controlled bursts while holding the
  long-run average: capacity = RPM (burst), refill = RPM/60 tokens/sec, one token per
  request. Implemented in-memory (`src/ratelimit.js`) with an injectable clock for tests.
- For multiple gateway replicas the bucket must move to shared storage with atomic
  updates; Redis documents this exact pattern with a Lua script (HMGET/HMSET of
  tokens + last_refill, refill math server-side, executed via EVAL/EVALSHA).
  `src/ratelimit-redis.js` implements that path (Lua script + minimal
  zero-dependency RESP client, wired behind `REDIS_URL`) and was verified
  against a real Redis 8.12.2 server — see Verification below.
- Source: Redis, "Token bucket rate limiter with Redis",
  https://redis.io/docs/staging/DOC-6349-use-case-rate-limiter/develop/use-cases/rate-limiter/

## Semantic caching

- Pattern (GPTCache and successors): embed the prompt, nearest-neighbour search over
  cached prompt embeddings, serve the stored response when cosine similarity clears a
  threshold, otherwise call the model and store the new pair. A hit costs no generation
  tokens; the risk is false hits, so the threshold trades hit rate against correctness.
  GPTCache's paper found ~0.7 a reasonable balance with real embeddings and notes even
  the best hit rates stay under ~90%; a later semantic-cache study used 0.8.
- This build ships an offline hashing TF-IDF vectorizer (unigrams+bigrams, 512 dims,
  incremental IDF, cosine, default threshold 0.85 — stricter, because bag-of-words is
  weaker than a real embedding). Namespaced by routed model; cached answers replay as
  SSE for streaming clients.
- Upgrade path: provider embeddings (OpenAI-compatible `/embeddings`) stored in
  Postgres/pgvector with an ANN index — see `docker-compose.yml`.
- Sources: Fu & Feng, "GPTCache: An Open-Source Semantic Cache for LLM Applications",
  https://aclanthology.org/2023.nlposs-1.24.pdf ; Regmi & Pun, "GPT Semantic Cache",
  https://arxiv.org/html/2411.05276v1

## Virtual keys, spend limits, routing (gateway pattern)

- The overall shape — one endpoint in front of providers, per-consumer virtual keys
  with budgets and rate limits, model aliases with fallback, per-request cost
  accounting — follows the established LLM-gateway pattern (e.g. LiteLLM, Portkey).
  Keys here are stored only as SHA-256 hashes and shown once at creation; spend is
  checked before each request (402 when the cap is reached) and accrued from the
  configurable price table after it.
- Routing is a transparent heuristic (documented signals/weights in `src/router.js`)
  rather than a learned router: every decision is explainable from the response
  metadata, which matters more for this project's scale than squeezing routing accuracy.

## Verification (2026-12-31, alternative paths)

No hosted API key, Docker, or system Redis/Postgres was available, so each
externally-dependent piece was verified against a real user-space
alternative instead. Harness and raw results: `verify/` (`verify/README.md`,
`verify/results/*.json`). Host: 4 shared vCPUs, 8 GB RAM, Node 24.

- **Provider adapter vs a real model.** Qwen2.5-0.5B-Instruct (GGUF Q4_K_M,
  491,400,032 bytes) served by llama.cpp `llama-server` b13848, which speaks
  the OpenAI chat-completions contract natively — so the gateway's fetch
  adapter, SSE parsing and `stream_options.include_usage` handling ran
  exactly as they would against a hosted endpoint. Warm streaming through
  virtual key → routing → SSE: TTFT 223 ms, 22.1 tok/s (another warm run:
  491 ms / 8.9 tok/s; cold + CPU-contended first run: 6.7 s / 1.3 tok/s —
  shared-box variance is large, hence the harness's recorded warmup).
  Real tokenizer usage (40/51 tokens) produced cost $0.0000366, matching
  price-table recomputation exactly. Exact repeat hit the semantic cache
  ($0, 6 ms vs 2,533 ms); a genuine paraphrase missed at TF-IDF similarity
  0.6875 vs the 0.85 threshold, which quantifies the bag-of-words limit
  noted above: near-exact repeats hit, rewordings generally do not.
  Gap to hosted: auth/429/tool-call/finish-reason variants and
  billing-exact usage remain unverified.
- **Redis token bucket vs a real server.** Redis 8.12.2 built from the
  official tarball (the npm postinstall download failed on TLS in this
  environment; bundled search/JSON/time-series modules failed to build,
  core server was fine) and run via `redis-memory-server`. The Lua script
  uses Redis `TIME` so replica clock skew cannot mint tokens. Exactly
  capacity-many requests were allowed under 30-way concurrency and across
  two limiter instances; refill, isolation, gateway 429 enforcement and
  survival across a gateway restart all passed. EVAL round-trip avg
  0.06 ms on localhost. No TLS/cluster/Sentinel coverage.
- **Postgres schema vs a real server.** PostgreSQL 19.0 via
  `embedded-postgres`. `db/schema.sql` maps `data/keys.json` +
  `data/requests.jsonl` 1:1 (`virtual_keys`, `request_log`,
  `cache_entries`); aggregations, spend accrual and plain-SQL cosine
  nearest-neighbour over `REAL[]` embeddings (0.9997 for a near-duplicate)
  verified. pgvector could not be verified here: embedded builds do not
  ship the extension, and `CREATE EXTENSION vector` returns SQLSTATE
  `0A000` (`extension "vector" is not available`). The HNSW variant is
  commented in the schema for managed Postgres / the pgvector image.
  The app itself still uses JSON/JSONL by design; rewiring its `Store`
  to Postgres is future work, now with a verified schema to target.
