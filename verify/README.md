# verify/ — alternative verification harness

The shipped gateway is zero-dependency and needs no account to demo (mock
provider). Three things could not be verified that way: the **real provider
adapter** (no hosted API key), **Redis** rate limiting, and the **Postgres**
store path (no Docker/system services in the dev environment). This harness
verifies all three against real, user-space alternatives — no sign-ins, no
hosted services, nothing installed system-wide. It is deliberately separate
from the app: its own `package.json`, and `node_modules/`, `bin/`, `models/`,
`.cache/` are gitignored. The app itself stays zero-dependency.

Measured results from the run on 2026-12-31 are committed in
[`results/`](results/) (`local-model.json`, `redis.json`, `postgres.json`).

## Run it

```bash
cd verify
npm install                 # harness deps only (embedded servers + clients)
npm run setup:model         # downloads llama.cpp + Qwen2.5-0.5B GGUF (~516 MB total)
npm run verify:model        # real local model behind the gateway's real adapter
npm run verify:redis        # real Redis + Lua token-bucket adapter + gateway 429s
npm run verify:postgres     # real Postgres + db/schema.sql + analytics SQL
```

Each script prints PASS/FAIL per check, writes `results/<name>.json`, and
exits non-zero on any failure. Run them one at a time on small machines —
the model wants ~0.5–1 GB RAM while generating.

## 1. Real local model as the provider (`verify:model`, 20/20 checks)

Instead of a hosted API, the gateway's fetch adapter
(`src/providers.js` `OpenAICompatibleProvider`) is pointed at
**llama.cpp `llama-server` b13848** serving **Qwen2.5-0.5B-Instruct, GGUF
Q4_K_M** (491,400,032 bytes, sha256
`74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db`;
llama.cpp ubuntu-x64 CPU tarball 24,919,933 bytes). `llama-server` exposes a
native OpenAI-compatible `/v1/chat/completions`, so no shim was needed — the
gateway code path is byte-for-byte the one a hosted provider would use,
including SSE parsing and `stream_options.include_usage`. The fast/smart
aliases map to two names for the same weights
(`qwen2.5-0.5b-instruct` / `…-smart`) so routing tiers and cache namespaces
stay distinguishable; prices are set via `PRICE_TABLE_JSON` to hosted-style
rates purely to verify cost math against real usage.

Measured on the dev box (4 shared vCPUs, 8 GB RAM, Node 24, CPU inference,
`--threads 4 --ctx-size 2048`), warm model, best of three runs — the box is
shared, so treat these as order-of-magnitude, and see the variance note:

| Measurement | Value |
|---|---|
| Model spawn → `/health` OK | 0.8 s (page-cached) – 33 s (cold, contended) |
| Streaming TTFT (gateway, virtual key → routing → SSE) | **223 ms** (491 ms in another warm run) |
| Streaming throughput | **22.1 tok/s** (51 completion tokens, 50 SSE chunks; 8.9 tok/s in another warm run) |
| Usage from upstream | prompt 40 / completion 51 tokens (real tokenizer counts) |
| Cost from real usage | $0.0000366 — exactly matches price-table recomputation |
| Exact repeat | cache **HIT**, similarity 1.0000, $0, identical content, 6 ms vs 2,533 ms |
| Genuine paraphrase ("In two sentences, what does a token bucket do?") | cache **MISS**, similarity 0.6875 < 0.85 threshold |
| Non-streaming complex prompt | routed to smart tier (score 4: code + reasoning signals), 61/96 tokens |

Variance note: the first-ever run, while a Redis source build was competing
for CPU and weights were paging in, measured TTFT 6.7 s and 1.3 tok/s. The
harness therefore does a recorded direct-to-upstream warmup generation
before the gateway measurements. The paraphrase miss is the honest TF-IDF
limit: bag-of-words similarity for a real rewording lands well under the
strict 0.85 threshold, so the cache currently catches exact/near-exact
repeats, not semantic paraphrases. Lowering the threshold to ~0.65 would
catch this case at the cost of more false hits; neural embeddings are the
real fix (see pgvector below).

**Remaining gap to a hosted provider:** this proves the adapter against a
spec-compliant OpenAI-compatible endpoint, not against OpenAI/Anthropic/etc.
specifically. Unverified: real auth failures (401/403 mapping), provider
rate-limit headers and 429 bodies, tool-call / structured-output chunks,
`finish_reason` variants (`length`, `content_filter`), reasoning-model
usage fields, TLS + WAN latency behaviour, and billing-exact usage. Model
quality is also not comparable — a 0.5B local model answers noticeably worse
than the hosted models the aliases default to.

## 2. Real Redis (`verify:redis`, 12/12 checks)

`src/ratelimit-redis.js` is a real implementation, not a stub: an atomic Lua
token bucket (server-side `TIME`, HMGET/HMSET + PEXPIRE) over a minimal
zero-dependency RESP client, wired into the gateway behind `REDIS_URL`
(fail-closed 503 if Redis is unreachable). Verified against a real
**Redis 8.12.2** server started in user space by `redis-memory-server`:

- Burst: RPM 5 → 5 allowed (remaining 4→0), 6th denied, retry-after 11,999 ms.
- Bucket state is a Redis hash (`gw:bucket:<key-id>` → `tokens`, `last_ms`).
- **Atomicity:** 30 parallel consumes against capacity 10 → exactly 10 allowed.
- **Two limiter instances** (two gateway replicas) sharing one bucket:
  20 attempts against capacity 10 → exactly 10 allowed.
- Refill: drained 60 RPM bucket denies (retry-after 998 ms), allows after ~1.15 s.
- Adapter latency: EVAL round-trip avg **0.06 ms**, p95 0.16 ms (localhost).
- Gateway integration: `REDIS_URL` set → `/health` reports
  `rate_limiter: "redis"`, key with RPM 3 gets `200,200,200,429`, and after
  a **gateway restart** the next request is still 429 — the bucket lives in
  Redis, not process memory.

Environment note: `npm install`'s postinstall download of the Redis tarball
failed here (`Client network socket disconnected before secure TLS
connection was established` from download.redis.io), so the harness was
installed with `--ignore-scripts` and Redis was built from the official
`redis-stable.tar.gz` fetched with curl (`make -j2 BUILD_TLS=no
MALLOC=libc`, ~5.5 min; the bundled `redisearch`/`redisjson`/
`redistimeseries` modules failed to build — `make` exit 2 — but the core
`redis-server` 8.12.2 binary built and is what ran). The script uses that
binary via `REDISMS_SYSTEM_BINARY` when present and otherwise lets
`redis-memory-server` manage its own download/build. On a normal machine
plain `npm install` should just work.

**Remaining gap:** no TLS (`rediss://` is rejected with a clear error — pass
a TLS-capable `{ client }` to the limiter instead), no Redis Cluster /
Sentinel, no persistence/AOF or failover testing, localhost latency only.

## 3. Real Postgres (`verify:postgres`, 9/9 checks)

[`../db/schema.sql`](../db/schema.sql) is the 1:1 relational mapping of the
app's JSON/JSONL store (`virtual_keys`, `request_log`, `cache_entries`).
Verified against a real **PostgreSQL 19.0** server in user space via
`embedded-postgres` (initdb ~13 s on this box, start ~0.1 s):

- Schema applies cleanly **twice** (idempotent `IF NOT EXISTS`).
- Key lookup by SHA-256 hash; plaintext never stored.
- Request-log inserts in the exact shape `src/app.js` produces; totals /
  cost-by-key / cost-by-project aggregations match hand-computed values
  (5 requests, 4 successful, 1 cache hit, $0.00119395 total).
- Spend accrual `UPDATE … RETURNING` + pre-request limit check in SQL.
- Semantic-cache nearest-neighbour by **cosine similarity in plain SQL**
  over `REAL[]` embeddings (model-namespaced): near-duplicate found at
  similarity 0.9997. Toy 8-dim vectors stand in for the 512-dim TF-IDF ones.
- Analytics aggregation query avg 0.1 ms — on a 5-row table; that's a shape
  check, not a benchmark.

**pgvector blocker (exact):** `CREATE EXTENSION vector` fails on the
embedded build with SQLSTATE `0A000`: `extension "vector" is not available`
(hint: "The extension must first be installed on the system where
PostgreSQL is running"; `pg_available_extensions` has no `vector` row).
Embedded/user-space Postgres builds don't ship the extension files, so the
HNSW/ANN path in `db/schema.sql` (commented out) remains unverified; it
needs a managed Postgres or the `pgvector/pgvector` Docker image. The
plain-SQL cosine above is the verified fallback for small caches.

Root-container note: Postgres refuses to run as root, so
`embedded-postgres` drops to the `postgres` system user; in this
environment that first failed with `spawn …/initdb EACCES` (0770
root-owned workspace tree), then an unreadable initdb password temp file
(umask 0007), then data-dir/share-dir permission errors. The script now
handles all of these when (and only when) running as root — see the
commented block in `postgres/verify-postgres.js`. Also,
`npm install --ignore-scripts` skips the symlink postinstall;
`npm rebuild @embedded-postgres/linux-x64` (or the script's
`autoRehydrateSymlinks: true`) fixes that.

**Remaining gap:** the gateway app itself still reads/writes JSON/JSONL by
design (zero-dependency). This verifies the schema and the queries a
Postgres-backed `Store` would run; it does not rewire the app, and
concurrent-writer behaviour, migrations beyond idempotent DDL, and
connection pooling are untested.

## What is still unverified overall

- Any hosted provider (OpenAI/Anthropic/Gemini/…) with a real key.
- pgvector ANN search (blocker above).
- `docker-compose.yml` as a whole (no Docker here) — its Redis/Postgres
  services are now individually verified in user space, the compose file
  itself is not.
- Multi-replica gateway behaviour beyond the shared Redis bucket (cache and
  key store are still per-process/file-based).
