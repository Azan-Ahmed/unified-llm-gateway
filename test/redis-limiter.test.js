'use strict';
/**
 * Redis limiter adapter tests with a fake eval client (the real-server run
 * lives in verify/redis/verify-redis.js — npm test stays zero-dependency and
 * offline) plus gateway wiring: async limiter awaited, limiter failure -> 503.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RedisTokenBucketLimiter, parseResp, parseRedisUrl, TOKEN_BUCKET_LUA } = require('../src/ratelimit-redis');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

test('redis limiter: maps Lua reply to {allowed, remaining, retryAfterMs} and namespaces the key', async () => {
  const calls = [];
  const client = { eval: async (...args) => { calls.push(args); return [1, 59, 0]; } };
  const limiter = new RedisTokenBucketLimiter({ client });
  assert.deepEqual(await limiter.tryConsume('key_abc', 60), { allowed: true, remaining: 59, retryAfterMs: 0 });
  const [script, numKeys, key, capacity, refill] = calls[0];
  assert.equal(script, TOKEN_BUCKET_LUA);
  assert.equal(numKeys, 1);
  assert.equal(key, 'gw:bucket:key_abc');
  assert.equal(capacity, '60');
  assert.equal(refill, '1'); // 60 RPM => 1 token/sec
  assert.match(script, /HMGET/);
  assert.match(script, /redis\.call\('TIME'\)/); // server-side clock, no replica skew
});

test('redis limiter: denied reply carries retry-after; rpm<=0 short-circuits without calling Redis', async () => {
  let calls = 0;
  const client = { eval: async () => { calls++; return [0, 0, 12000]; } };
  const limiter = new RedisTokenBucketLimiter({ client });
  assert.deepEqual(await limiter.tryConsume('k', 5), { allowed: false, remaining: 0, retryAfterMs: 12000 });
  assert.equal((await limiter.tryConsume('k', 0)).allowed, true);
  assert.equal(calls, 1);
});

test('RESP parser: arrays, bulk strings, errors, incomplete replies', () => {
  assert.deepEqual(parseResp(Buffer.from('*3\r\n:1\r\n:59\r\n:0\r\n'), 0), { value: [1, 59, 0], next: 17 });
  assert.deepEqual(parseResp(Buffer.from('$5\r\nhello\r\n'), 0).value, 'hello');
  assert.equal(parseResp(Buffer.from('-ERR nope\r\n'), 0).value.message, 'ERR nope');
  assert.equal(parseResp(Buffer.from('$-1\r\n'), 0).value, null);
  assert.equal(parseResp(Buffer.from('$5\r\nhel'), 0), null); // wait for more bytes
});

test('parseRedisUrl: password/db parsing, TLS rejected with a clear error', () => {
  assert.deepEqual(parseRedisUrl('redis://:secret@127.0.0.1:6380/2'),
    { host: '127.0.0.1', port: 6380, password: 'secret', db: 2 });
  assert.deepEqual(parseRedisUrl('redis://localhost'),
    { host: 'localhost', port: 6379, password: null, db: 0 });
  assert.throws(() => parseRedisUrl('rediss://localhost:6379'), /TLS/);
});

async function withGateway(limiter, fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-redis-test-'));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_TOKEN: 'test-admin', MOCK_TOKEN_DELAY_MS: '0' });
  config.limiter = limiter;
  const { server } = createApp(config);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await (await fetch(`${base}/admin/keys`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'test-admin' },
      body: JSON.stringify({ name: 'redis-wiring', rpm: 60 }),
    })).json();
    await fn(base, created.plaintext);
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
const chatReq = (base, key) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hello limiter' }] }),
});

test('gateway awaits an async (Redis-shaped) limiter', async () => {
  const limiter = { tryConsume: async () => ({ allowed: true, remaining: 59, retryAfterMs: 0 }) };
  await withGateway(limiter, async (base, key) => {
    const res = await chatReq(base, key);
    assert.equal(res.status, 200);
    await res.json();
  });
});

test('gateway fails closed with 503 when the limiter is unavailable', async () => {
  const limiter = { tryConsume: async () => { throw new Error('connect ECONNREFUSED'); } };
  await withGateway(limiter, async (base, key) => {
    const res = await chatReq(base, key);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'rate_limiter_unavailable');
  });
});
