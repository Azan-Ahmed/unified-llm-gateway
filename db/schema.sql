-- unified-llm-gateway — Postgres schema (production store path).
--
-- The shipped app is zero-dependency and stores keys in data/keys.json and
-- the request log in data/requests.jsonl (src/store.js). This schema is the
-- 1:1 relational mapping of those two files plus the semantic-cache table,
-- for multi-replica deployments. It is exercised against a real Postgres
-- server by verify/postgres/verify-postgres.js (user-space embedded binary);
-- see verify/README.md for what was actually run.
--
-- Idempotent: safe to re-run (CREATE ... IF NOT EXISTS). No extensions
-- required. The pgvector variant of cache_entries is at the bottom,
-- commented out, because it needs the `vector` extension installed on the
-- server (not present in embedded/user-space Postgres builds).

BEGIN;

-- Virtual API keys. Mirrors the objects in data/keys.json exactly:
-- only the SHA-256 hash of the plaintext key is ever stored.
CREATE TABLE IF NOT EXISTS virtual_keys (
  id               TEXT PRIMARY KEY,               -- 'key_<12 hex>'
  name             TEXT NOT NULL,
  key_hash         TEXT NOT NULL UNIQUE,           -- sha256 hex of plaintext
  prefix           TEXT NOT NULL,                  -- e.g. 'vk_ab12cd34…' (display only)
  spend_limit_usd  NUMERIC(12, 6),                 -- NULL = unlimited
  spent_usd        NUMERIC(12, 8) NOT NULL DEFAULT 0,
  rpm              INTEGER NOT NULL DEFAULT 60 CHECK (rpm >= 1),
  revoked          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS virtual_keys_hash_idx ON virtual_keys (key_hash);

-- Append-only request log. Mirrors one line of data/requests.jsonl
-- (the entry built in src/app.js `finish()`).
CREATE TABLE IF NOT EXISTS request_log (
  id                TEXT PRIMARY KEY,              -- 'req_<16 hex>'
  ts                TIMESTAMPTZ NOT NULL DEFAULT now(),
  seed              BOOLEAN NOT NULL DEFAULT FALSE, -- synthetic demo rows, labelled
  key_id            TEXT REFERENCES virtual_keys (id) ON DELETE SET NULL,
  key_name          TEXT NOT NULL,
  project           TEXT NOT NULL DEFAULT 'default',
  requested_model   TEXT NOT NULL,
  routed_model      TEXT NOT NULL,
  provider          TEXT NOT NULL,                 -- 'mock' | 'openai-compatible' | 'cache' | 'none'
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd          NUMERIC(12, 8) NOT NULL DEFAULT 0,
  ttft_ms           INTEGER,                       -- NULL on provider failure
  tokens_per_sec    NUMERIC(10, 1) NOT NULL DEFAULT 0,
  cache_hit         BOOLEAN NOT NULL DEFAULT FALSE,
  cache_similarity  NUMERIC(6, 4),                 -- NULL on miss
  status            INTEGER NOT NULL,
  latency_ms        INTEGER NOT NULL,
  fallback_used     BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS request_log_ts_idx        ON request_log (ts DESC);
CREATE INDEX IF NOT EXISTS request_log_key_ts_idx    ON request_log (key_id, ts DESC);
CREATE INDEX IF NOT EXISTS request_log_project_idx   ON request_log (project, ts DESC);

-- Semantic cache entries. The shipped cache keeps TF-IDF vectors in memory
-- (src/cache.js, 512-dim hashing vectors). Persisted form: one row per
-- (routed_model, prompt) with the embedding as REAL[] so cosine similarity
-- can be computed in plain SQL without any extension (verified in the
-- harness). With pgvector installed, swap REAL[] for VECTOR(512) and add an
-- HNSW index — see the commented block below.
CREATE TABLE IF NOT EXISTS cache_entries (
  id           BIGSERIAL PRIMARY KEY,
  routed_model TEXT NOT NULL,
  prompt       TEXT NOT NULL,
  response     TEXT NOT NULL,
  usage        JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding    REAL[] NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (routed_model, prompt)
);
CREATE INDEX IF NOT EXISTS cache_entries_model_idx ON cache_entries (routed_model);

COMMIT;

-- ---------------------------------------------------------------------------
-- pgvector variant (requires the `vector` extension on the server):
--
--   CREATE EXTENSION IF NOT EXISTS vector;
--   ALTER TABLE cache_entries
--     ALTER COLUMN embedding TYPE VECTOR(512) USING embedding::vector;
--   CREATE INDEX cache_entries_embedding_idx
--     ON cache_entries USING hnsw (embedding vector_cosine_ops);
--   -- nearest-neighbour lookup then becomes:
--   --   SELECT *, 1 - (embedding <=> $1::vector) AS similarity
--   --   FROM cache_entries WHERE routed_model = $2
--   --   ORDER BY embedding <=> $1::vector LIMIT 1;
--
-- Embedded/user-space Postgres builds do not ship the extension files, so
-- CREATE EXTENSION fails there with "extension \"vector\" is not available"
-- (exact error captured by verify/postgres/verify-postgres.js). On a managed
-- Postgres (RDS/Neon/Supabase) or the pgvector/pgvector Docker image it works.
-- ---------------------------------------------------------------------------
