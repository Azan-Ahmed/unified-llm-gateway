'use strict';
/**
 * Alternative verification for the Redis token-bucket adapter
 * (src/ratelimit-redis.js) against a REAL Redis server running in user
 * space via redis-memory-server — no Docker, no system install, no account.
 *
 * Proves: Lua-script atomicity under concurrency, two limiter instances
 * (two gateway replicas) sharing one bucket, refill timing, key isolation,
 * and the gateway itself enforcing 429s from Redis state that survives a
 * gateway restart. Numbers land in verify/results/redis.json.
 *
 * Binary resolution: if .cache/redis-stable/src/redis-server exists (built
 * from the official tarball, see verify/README.md) it is used via
 * REDISMS_SYSTEM_BINARY; otherwise redis-memory-server downloads/builds its
 * own on first run.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
const { RedisTokenBucketLimiter } = require(path.join(REPO, 'src', 'ratelimit-redis'));

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startGateway(redisUrl, port, dataDir) {
  const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ADMIN_TOKEN: 'verify-admin',
      DATA_DIR: dataDir, MOCK_TOKEN_DELAY_MS: '0', REDIS_URL: redisUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(path.join(ROOT, 'results', `gateway-redis-${port}.log`));
  child.stdout.pipe(log); child.stderr.pipe(log);
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return { child, health: await r.json() }; } catch { /* retry */ }
    if (Date.now() - t0 > 30000) throw new Error('gateway did not start');
    await sleep(200);
  }
}

(async () => {
  const result = { ranAt: new Date().toISOString(), checks };
  fs.mkdirSync(path.join(ROOT, 'results'), { recursive: true });

  const localBinary = path.join(ROOT, '.cache', 'redis-stable', 'src', 'redis-server');
  if (fs.existsSync(localBinary) && !process.env.REDISMS_SYSTEM_BINARY) {
    process.env.REDISMS_SYSTEM_BINARY = localBinary;
    result.binarySource = 'locally built from official redis-stable.tar.gz (REDISMS_SYSTEM_BINARY)';
  } else {
    result.binarySource = 'redis-memory-server managed download/build';
  }
  console.log(`[verify:redis] binary source: ${result.binarySource}`);

  const { RedisMemoryServer } = require('redis-memory-server');
  const { createClient } = require('redis');
  const server = new RedisMemoryServer();
  let inspector; let limiterA; let limiterB;
  const gateways = [];
  let dataDir;
  try {
    const t0 = Date.now();
    const host = await server.getHost();
    const port = await server.getPort();
    result.serverStartMs = Date.now() - t0;
    result.redisUrl = `redis://${host}:${port}`;
    console.log(`[verify:redis] real Redis at ${result.redisUrl} (started in ${result.serverStartMs}ms)`);

    inspector = createClient({ url: result.redisUrl });
    await inspector.connect();
    const info = await inspector.info('server');
    result.redisVersion = (info.match(/redis_version:([^\r\n]+)/) || [])[1];
    check('real Redis server responding', Boolean(result.redisVersion), `redis_version=${result.redisVersion}`);

    limiterA = new RedisTokenBucketLimiter({ url: result.redisUrl });
    limiterB = new RedisTokenBucketLimiter({ url: result.redisUrl }); // second "replica"

    // 1) Burst to capacity, then denied with retry-after (rpm=5 -> 1 token/12s).
    const burst = [];
    for (let i = 0; i < 6; i++) burst.push(await limiterA.tryConsume('burst-key', 5));
    result.burst = burst;
    check('burst: first 5 allowed, remaining decrements',
      burst.slice(0, 5).every((r) => r.allowed) && burst[0].remaining === 4 && burst[4].remaining === 0,
      JSON.stringify(burst.map((r) => r.remaining)));
    check('burst: 6th denied with retry-after in (0, 12000]ms',
      !burst[5].allowed && burst[5].retryAfterMs > 0 && burst[5].retryAfterMs <= 12000,
      `${burst[5].retryAfterMs}ms`);

    // 2) Bucket state really lives in Redis as a hash.
    const hash = await inspector.hGetAll('gw:bucket:burst-key');
    result.bucketHash = hash;
    check('bucket hash stored in Redis (tokens + last_ms)',
      hash.tokens !== undefined && hash.last_ms !== undefined, JSON.stringify(hash));

    // 3) Key isolation.
    const other = await limiterA.tryConsume('other-key', 5);
    check('different key has its own bucket', other.allowed && other.remaining === 4);

    // 4) Atomicity under concurrency: 30 parallel consumes, capacity 10.
    const parallel = await Promise.all(
      Array.from({ length: 30 }, () => limiterA.tryConsume('race-key', 10)));
    const raceAllowed = parallel.filter((r) => r.allowed).length;
    result.concurrency = { attempts: 30, capacity: 10, allowed: raceAllowed };
    check('Lua atomicity: exactly capacity-many of 30 parallel consumes allowed',
      raceAllowed === 10, `${raceAllowed}/30 allowed`);

    // 5) Two instances (replicas) share one bucket: capacity 10, 20 attempts.
    let sharedAllowed = 0;
    for (let i = 0; i < 20; i++) {
      const limiter = i % 2 === 0 ? limiterA : limiterB;
      if ((await limiter.tryConsume('shared-key', 10)).allowed) sharedAllowed++;
    }
    result.twoReplicas = { attempts: 20, capacity: 10, allowed: sharedAllowed };
    check('two limiter instances share one Redis bucket', sharedAllowed === 10, `${sharedAllowed}/20 allowed`);

    // 6) Refill: rpm=60 -> 1 token/sec. Drain, denied, wait ~1.1s, allowed.
    for (let i = 0; i < 60; i++) await limiterA.tryConsume('refill-key', 60);
    const denied = await limiterA.tryConsume('refill-key', 60);
    await sleep(1150);
    const afterWait = await limiterA.tryConsume('refill-key', 60);
    result.refill = { deniedRetryAfterMs: denied.retryAfterMs, allowedAfter1150ms: afterWait.allowed };
    check('refill: drained bucket denies, then allows after ~1s at 60 RPM',
      !denied.allowed && afterWait.allowed, `retryAfter=${denied.retryAfterMs}ms`);

    // 7) Latency of the adapter path (EVAL round-trip).
    const lat = [];
    for (let i = 0; i < 100; i++) {
      const s = process.hrtime.bigint();
      await limiterA.tryConsume('latency-key', 100000);
      lat.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
    lat.sort((a, b) => a - b);
    result.adapterLatencyMs = {
      avg: Number((lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(2)),
      p50: Number(lat[50].toFixed(2)), p95: Number(lat[95].toFixed(2)), max: Number(lat[99].toFixed(2)),
    };
    check('adapter EVAL latency measured', result.adapterLatencyMs.avg > 0,
      `avg ${result.adapterLatencyMs.avg}ms p95 ${result.adapterLatencyMs.p95}ms`);

    // 8) Gateway integration: REDIS_URL wiring, 429 from Redis, and the limit
    //    surviving a gateway restart (state is in Redis, not process memory).
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-verify-redis-'));
    const gw1 = await startGateway(result.redisUrl, 18788, dataDir);
    gateways.push(gw1.child);
    check('gateway health reports redis rate limiter', gw1.health.rate_limiter === 'redis', JSON.stringify(gw1.health));
    const created = await (await fetch('http://127.0.0.1:18788/admin/keys', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'verify-admin' },
      body: JSON.stringify({ name: 'redis-verify', rpm: 3 }),
    })).json();
    const chat = (port) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.plaintext}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'redis limit check' }] }),
    });
    const statuses = [];
    for (let i = 0; i < 4; i++) { const r = await chat(18788); statuses.push(r.status); await r.text(); }
    result.gatewayStatuses = statuses;
    check('gateway enforces RPM=3 via Redis (200,200,200,429)',
      JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 429]), statuses.join(','));

    gw1.child.kill('SIGTERM');
    await sleep(600);
    const gw2 = await startGateway(result.redisUrl, 18789, dataDir);
    gateways.push(gw2.child);
    const afterRestart = await chat(18789);
    result.statusAfterGatewayRestart = afterRestart.status;
    await afterRestart.text();
    check('limit survives gateway restart (bucket lives in Redis, refill is 1/20s)',
      afterRestart.status === 429, `status ${afterRestart.status}`);
  } catch (err) {
    result.error = err.stack || err.message;
    console.error('[verify:redis] ERROR', err);
    check('harness completed without exception', false, err.message);
  } finally {
    for (const g of gateways) { try { g.kill('SIGKILL'); } catch { /* gone */ } }
    if (limiterA) await limiterA.close().catch(() => {});
    if (limiterB) await limiterB.close().catch(() => {});
    if (inspector) await inspector.quit().catch(() => {});
    await server.stop().catch(() => {});
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    result.passed = checks.filter((c) => c.ok).length;
    result.failed = checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(ROOT, 'results', 'redis.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(`[verify:redis] ${result.passed} passed, ${result.failed} failed -> results/redis.json`);
    process.exit(result.failed ? 1 : 0);
  }
})();
