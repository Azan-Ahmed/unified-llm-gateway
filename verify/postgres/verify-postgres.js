'use strict';
/**
 * Alternative verification for the Postgres store path (db/schema.sql)
 * against a REAL Postgres server running in user space via
 * embedded-postgres — no Docker, no system install, no account.
 *
 * Proves: schema applies cleanly, virtual-key + request-log rows insert and
 * aggregate with the same shapes src/store.js + src/analytics.js use,
 * spend accrual + limit check in SQL, and semantic-cache nearest-neighbour
 * by cosine similarity in plain SQL over REAL[] embeddings (no extension).
 * Also attempts CREATE EXTENSION vector (pgvector) and records the exact
 * blocker on this build. Numbers land in verify/results/postgres.json.
 *
 * Note: the shipped gateway still stores to JSON/JSONL by design
 * (zero-dependency); this verifies the schema/queries a Postgres-backed
 * store would run, it does not rewire the app.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
const PG_PORT = 15432;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

(async () => {
  const result = { ranAt: new Date().toISOString(), checks };
  fs.mkdirSync(path.join(ROOT, 'results'), { recursive: true });
  const databaseDir = path.join(ROOT, '.cache', 'pgdata-verify');
  fs.rmSync(databaseDir, { recursive: true, force: true });

  // Postgres refuses to run as root, so embedded-postgres drops to the
  // `postgres` system user. In root-only containers the workspace tree is
  // often 0770 root-owned, which makes initdb spawn fail with EACCES for
  // that user. When (and only when) we are root, add other-traverse/read
  // bits along the path to the binaries and data dir so it can run.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const nativeDir = path.join(ROOT, 'node_modules', '@embedded-postgres', 'linux-x64', 'native');
    const dirs = [REPO, ROOT, path.join(ROOT, 'node_modules'),
      path.join(ROOT, 'node_modules', '@embedded-postgres'),
      path.join(ROOT, 'node_modules', '@embedded-postgres', 'linux-x64'),
      nativeDir, path.join(ROOT, '.cache')];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) { dirs.push(full); walk(full); }
        else if (e.isFile()) {
          const mode = fs.statSync(full).mode;
          fs.chmodSync(full, mode | 0o444 | (mode & 0o100 ? 0o111 : 0));
        }
      }
    };
    if (fs.existsSync(nativeDir)) walk(nativeDir);
    for (const d of dirs) {
      if (fs.existsSync(d)) fs.chmodSync(d, fs.statSync(d).mode | 0o555); // o+rx: postgres user must list share/ too
    }
    result.rootTraverseFix = 'added o+x/o+r along binary path so the postgres system user can exec initdb (root container)';
    // embedded-postgres writes its initdb password file under os.tmpdir()
    // with default mode; a 0007 umask makes it unreadable for the postgres
    // user. The password here is a throwaway local-only value.
    process.umask(0o022);
    // Pre-create the data dir owned by the postgres user so initdb (running
    // as that user) can write into it without making .cache world-writable.
    const passwd = fs.readFileSync('/etc/passwd', 'utf8').split('\n')
      .map((l) => l.split(':')).find((f) => f[0] === 'postgres');
    if (passwd) {
      fs.mkdirSync(databaseDir, { recursive: true });
      fs.chownSync(databaseDir, Number(passwd[2]), Number(passwd[3]));
    }
  }

  const EmbeddedPostgres = (await import('embedded-postgres')).default;
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: 'gateway_verify',
    password: 'gateway_verify_local_only',
    port: PG_PORT,
    persistent: false,
    // npm install --ignore-scripts skips the symlink postinstall; this
    // recreates them at startup instead (documented embedded-postgres flag).
    autoRehydrateSymlinks: true,
  });

  let client;
  try {
    const t0 = Date.now();
    await pg.initialise();
    result.initialiseMs = Date.now() - t0;
    const t1 = Date.now();
    await pg.start();
    result.startMs = Date.now() - t1;
    await pg.createDatabase('gateway_verify');
    console.log(`[verify:postgres] real Postgres up on 127.0.0.1:${PG_PORT} (init ${result.initialiseMs}ms, start ${result.startMs}ms)`);

    client = pg.getPgClient('gateway_verify');
    await client.connect();
    const version = (await client.query('SELECT version() AS v')).rows[0].v;
    result.postgresVersion = version;
    check('real Postgres server responding', /PostgreSQL \d+/.test(version), version.split(' on ')[0]);

    // 1) Apply the repo schema (idempotent: run it twice).
    const schema = fs.readFileSync(path.join(REPO, 'db', 'schema.sql'), 'utf8');
    await client.query(schema);
    await client.query(schema);
    const tables = (await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1",
    )).rows.map((r) => r.table_name);
    result.tables = tables;
    check('db/schema.sql applies (twice — idempotent)',
      ['virtual_keys', 'request_log', 'cache_entries'].every((t) => tables.includes(t)), tables.join(', '));

    // 2) Virtual keys: hash-only storage, same shape as src/store.js.
    const plaintext = 'vk_' + 'ab'.repeat(24);
    await client.query(
      `INSERT INTO virtual_keys (id, name, key_hash, prefix, spend_limit_usd, rpm)
       VALUES ($1,$2,$3,$4,$5,$6), ($7,$8,$9,$10,$11,$12)`,
      ['key_verify1', 'web-app', sha256(plaintext), plaintext.slice(0, 10) + '…', 1.0, 60,
       'key_verify2', 'batch-job', sha256('vk_' + 'cd'.repeat(24)), 'vk_cdcdcdcd…', null, 600]);
    const found = await client.query('SELECT id, name FROM virtual_keys WHERE key_hash = $1 AND NOT revoked', [sha256(plaintext)]);
    check('key lookup by SHA-256 hash (plaintext never stored)',
      found.rows.length === 1 && found.rows[0].id === 'key_verify1');

    // 3) Request log rows in the exact shape app.js finish() produces,
    //    then the dashboard aggregations as SQL.
    const rows = [
      // id, key_id, key_name, project, requested, routed, provider, ptok, ctok, cost, ttft, tps, hit, sim, status, latency, fallback
      ['req_v1', 'key_verify1', 'web-app', 'checkout', 'auto', 'qwen2.5-0.5b-instruct', 'openai-compatible', 21, 48, 0.00003195, 412, 38.5, false, null, 200, 1659, false],
      ['req_v2', 'key_verify1', 'web-app', 'checkout', 'auto', 'qwen2.5-0.5b-instruct', 'cache', 21, 48, 0, 3, 0, true, 1.0, 200, 4, false],
      ['req_v3', 'key_verify1', 'web-app', 'support-bot', 'auto', 'qwen2.5-0.5b-instruct-smart', 'openai-compatible', 64, 96, 0.00112, 890, 31.2, false, null, 200, 3967, false],
      ['req_v4', 'key_verify2', 'batch-job', 'nightly', 'fast', 'qwen2.5-0.5b-instruct', 'openai-compatible', 120, 40, 0.000042, 380, 41.0, false, null, 200, 1356, false],
      ['req_v5', 'key_verify2', 'batch-job', 'nightly', 'auto', 'qwen2.5-0.5b-instruct', 'none', 0, 0, 0, null, 0, false, null, 502, 30000, true],
    ];
    for (const r of rows) {
      await client.query(
        `INSERT INTO request_log (id, key_id, key_name, project, requested_model, routed_model, provider,
           prompt_tokens, completion_tokens, cost_usd, ttft_ms, tokens_per_sec, cache_hit, cache_similarity,
           status, latency_ms, fallback_used)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`, r);
    }
    const totals = (await client.query(`
      SELECT count(*)::int AS requests,
             count(*) FILTER (WHERE status = 200)::int AS successful,
             COALESCE(sum(cost_usd) FILTER (WHERE status = 200), 0)::float AS total_cost_usd,
             count(*) FILTER (WHERE status = 200 AND cache_hit)::int AS cache_hits,
             round(avg(ttft_ms) FILTER (WHERE status = 200))::int AS avg_ttft_ms,
             COALESCE(sum(prompt_tokens) FILTER (WHERE status = 200), 0)::int AS prompt_tokens,
             COALESCE(sum(completion_tokens) FILTER (WHERE status = 200), 0)::int AS completion_tokens
      FROM request_log`)).rows[0];
    result.totals = totals;
    check('request_log inserts + totals aggregation',
      totals.requests === 5 && totals.successful === 4 && totals.cache_hits === 1
        && totals.prompt_tokens === 226 && totals.completion_tokens === 232,
      JSON.stringify(totals));

    const byKey = (await client.query(`
      SELECT key_name, count(*)::int AS requests, sum(cost_usd)::float AS cost_usd
      FROM request_log GROUP BY key_name ORDER BY cost_usd DESC`)).rows;
    const byProject = (await client.query(`
      SELECT project, count(*)::int AS requests, sum(cost_usd)::float AS cost_usd
      FROM request_log GROUP BY project ORDER BY cost_usd DESC`)).rows;
    result.byKey = byKey; result.byProject = byProject;
    check('cost-by-key and cost-by-project aggregations',
      byKey[0].key_name === 'web-app' && byProject[0].project === 'support-bot',
      `byKey=${JSON.stringify(byKey)} byProject=${JSON.stringify(byProject)}`);

    // 4) Spend accrual + pre-request limit check, as the gateway does them.
    const accrued = (await client.query(
      'UPDATE virtual_keys SET spent_usd = spent_usd + $1, last_used_at = now() WHERE id = $2 RETURNING spent_usd::float AS spent',
      [0.00115195, 'key_verify1'])).rows[0];
    const limitCheck = (await client.query(
      'SELECT (spend_limit_usd IS NOT NULL AND spent_usd >= spend_limit_usd) AS blocked FROM virtual_keys WHERE id = $1',
      ['key_verify1'])).rows[0];
    result.spend = { accruedUsd: accrued.spent, blockedAtLimit: limitCheck.blocked };
    check('spend accrual UPDATE + limit check', accrued.spent > 0 && limitCheck.blocked === false,
      `spent $${accrued.spent} of $1.00, blocked=${limitCheck.blocked}`);

    // 5) Semantic cache nearest-neighbour in plain SQL (cosine over REAL[]).
    //    Toy 8-dim vectors standing in for the 512-dim TF-IDF vectors.
    const entries = [
      ['qwen2.5-0.5b-instruct', 'what is a token bucket', 'A token bucket limits rate...', [0.9, 0.1, 0.8, 0, 0.2, 0, 0, 0.1]],
      ['qwen2.5-0.5b-instruct', 'how do I bake sourdough bread', 'Mix flour, water, starter...', [0, 0.1, 0, 0.9, 0, 0.8, 0.2, 0]],
      ['qwen2.5-0.5b-instruct-smart', 'what is a token bucket', 'Smart-tier answer...', [0.9, 0.1, 0.8, 0, 0.2, 0, 0, 0.1]],
    ];
    for (const [model, prompt, response, embedding] of entries) {
      await client.query(
        'INSERT INTO cache_entries (routed_model, prompt, response, usage, embedding) VALUES ($1,$2,$3,$4,$5)',
        [model, prompt, response, JSON.stringify({ prompt_tokens: 21, completion_tokens: 48 }), embedding]);
    }
    const queryVec = [0.88, 0.12, 0.79, 0.01, 0.21, 0, 0, 0.09]; // near-duplicate of entry 1
    const nearest = (await client.query(`
      SELECT prompt,
        (SELECT sum(a * b) FROM unnest(embedding) WITH ORDINALITY AS t(a, i)
           JOIN unnest($1::real[]) WITH ORDINALITY AS q(b, j) ON i = j)
        / (sqrt((SELECT sum(a * a) FROM unnest(embedding) AS a))
           * sqrt((SELECT sum(b * b) FROM unnest($1::real[]) AS b))) AS similarity
      FROM cache_entries
      WHERE routed_model = $2
      ORDER BY similarity DESC LIMIT 1`, [queryVec, 'qwen2.5-0.5b-instruct'])).rows[0];
    result.cacheNearest = { prompt: nearest.prompt, similarity: Number(nearest.similarity.toFixed(4)) };
    check('cosine nearest-neighbour in plain SQL finds the near-duplicate (model-namespaced)',
      nearest.prompt === 'what is a token bucket' && nearest.similarity > 0.99,
      `similarity ${result.cacheNearest.similarity}`);

    // 6) pgvector attempt: record exact outcome on this build.
    const available = (await client.query(
      "SELECT name, default_version FROM pg_available_extensions WHERE name = 'vector'")).rows;
    result.pgvectorAvailable = available;
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      result.pgvector = { installed: true };
      check('pgvector CREATE EXTENSION', true, 'extension installed on this build');
    } catch (err) {
      result.pgvector = { installed: false, errorCode: err.code, error: err.message };
      console.log(`    pgvector blocker (expected on embedded builds): [${err.code}] ${err.message}`);
      check('pgvector attempt recorded with exact blocker', Boolean(err.message),
        `[${err.code}] ${err.message}`);
    }

    // 7) Query latency sanity: analytics aggregation over the log.
    const lat = [];
    for (let i = 0; i < 20; i++) {
      const s = process.hrtime.bigint();
      await client.query('SELECT key_name, sum(cost_usd) FROM request_log GROUP BY key_name');
      lat.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
    lat.sort((a, b) => a - b);
    result.analyticsQueryMs = { avg: Number((lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(2)), p95: Number(lat[18].toFixed(2)) };
    check('analytics query latency measured', result.analyticsQueryMs.avg > 0,
      `avg ${result.analyticsQueryMs.avg}ms (5-row table — shape check, not a benchmark)`);
  } catch (err) {
    result.error = err.stack || err.message;
    console.error('[verify:postgres] ERROR', err);
    check('harness completed without exception', false, err.message);
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
    fs.rmSync(databaseDir, { recursive: true, force: true });
    result.passed = checks.filter((c) => c.ok).length;
    result.failed = checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(ROOT, 'results', 'postgres.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(`[verify:postgres] ${result.passed} passed, ${result.failed} failed -> results/postgres.json`);
    process.exit(result.failed ? 1 : 0);
  }
})();
