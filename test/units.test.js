'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TokenBucketLimiter } = require('../src/ratelimit');
const { classify, route } = require('../src/router');
const { calculateCost } = require('../src/cost');
const { SemanticCache } = require('../src/cache');
const { loadConfig } = require('../src/config');

test('token bucket: allows burst up to capacity, then blocks with retry-after', () => {
  let now = 1_000_000;
  const limiter = new TokenBucketLimiter(() => now);
  for (let i = 0; i < 5; i++) assert.equal(limiter.tryConsume('k', 5).allowed, true);
  const blocked = limiter.tryConsume('k', 5);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 12000); // 5/min => 1 token per 12s
});

test('token bucket: refills over time and caps at capacity', () => {
  let now = 0;
  const limiter = new TokenBucketLimiter(() => now);
  for (let i = 0; i < 60; i++) limiter.tryConsume('k', 60);
  assert.equal(limiter.tryConsume('k', 60).allowed, false);
  now += 1000; // 60 RPM => 1 token/sec
  assert.equal(limiter.tryConsume('k', 60).allowed, true);
  assert.equal(limiter.tryConsume('k', 60).allowed, false);
  now += 10 * 60 * 1000; // long idle must not accumulate beyond capacity
  let allowed = 0;
  while (limiter.tryConsume('k', 60).allowed) allowed++;
  assert.equal(allowed, 60);
});

test('token bucket: keys are independent', () => {
  const limiter = new TokenBucketLimiter(() => 0);
  limiter.tryConsume('a', 1);
  assert.equal(limiter.tryConsume('a', 1).allowed, false);
  assert.equal(limiter.tryConsume('b', 1).allowed, true);
});

test('routing classifier: simple prompt -> fast, code/reasoning -> smart', () => {
  assert.equal(classify([{ role: 'user', content: 'Hi, what time is it in Dhaka?' }]).tier, 'fast');
  const code = classify([{ role: 'user', content: 'Debug this function:\n```js\nfunction f(){ return x }\n```\nExplain why it fails step by step.' }]);
  assert.equal(code.tier, 'smart');
  assert.ok(code.signals.includes('code_fence'));
  const math = classify([{ role: 'user', content: 'Prove the integral equation and derive the probability matrix result.' }]);
  assert.equal(math.tier, 'smart');
});

test('routing aliases and explicit models with fallback chains', () => {
  const config = loadConfig({});
  assert.equal(route('fast', [], config).routedModel, 'mock-fast');
  assert.equal(route('smart', [], config).routedModel, 'mock-smart');
  const auto = route('auto', [{ role: 'user', content: 'hello there' }], config);
  assert.equal(auto.routedModel, 'mock-fast');
  assert.deepEqual(auto.fallbackChain, ['mock-smart']);
  const explicit = route('mock-fail', [], config);
  assert.equal(explicit.routedModel, 'mock-fail');
  assert.deepEqual(explicit.fallbackChain, ['mock-fast']);
});

test('cost calculation from price table; unknown model flagged unpriced', () => {
  const prices = { 'mock-fast': { input: 0.15, output: 0.60 } };
  const { costUsd, priced } = calculateCost(prices, 'mock-fast', 1_000_000, 500_000);
  assert.equal(priced, true);
  assert.ok(Math.abs(costUsd - (0.15 + 0.30)) < 1e-9);
  assert.deepEqual(calculateCost(prices, 'nope', 100, 100), { costUsd: 0, priced: false });
});

test('semantic cache: near-duplicate hits, unrelated misses, namespace isolation', () => {
  const cache = new SemanticCache({ threshold: 0.8 });
  cache.store('mock-fast', 'How does a token bucket rate limiter work in an API gateway?', { content: 'answer', usage: { prompt_tokens: 10, completion_tokens: 5 } });
  const hit = cache.lookup('mock-fast', 'How does a token bucket rate limiter work in an API gateway');
  assert.equal(hit.hit, true);
  assert.ok(hit.similarity >= 0.8);
  assert.equal(hit.response.content, 'answer');
  const miss = cache.lookup('mock-fast', 'Best recipe for chicken biryani with saffron rice');
  assert.equal(miss.hit, false);
  const otherNs = cache.lookup('mock-smart', 'How does a token bucket rate limiter work in an API gateway?');
  assert.equal(otherNs.hit, false);
  assert.equal(cache.stats.hits, 1);
});
