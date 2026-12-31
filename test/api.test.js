'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

let server; let base; let dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_TOKEN: 'test-admin', MOCK_TOKEN_DELAY_MS: '0', CACHE_THRESHOLD: '0.8' });
  ({ server } = createApp(config));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

async function createKey(body) {
  const res = await fetch(`${base}/admin/keys`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'test-admin' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  return res.json();
}
const chat = (key, body, headers = {}) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
  body: JSON.stringify(body),
});

test('admin API requires the admin token', async () => {
  const res = await fetch(`${base}/admin/keys`);
  assert.equal(res.status, 401);
});

test('key creation returns plaintext once; stored record has no hash exposed', async () => {
  const { key, plaintext } = await createKey({ name: 'shape-test', rpm: 100 });
  assert.match(plaintext, /^vk_[0-9a-f]{48}$/);
  assert.equal(key.hash, undefined);
  const list = await (await fetch(`${base}/admin/keys`, { headers: { 'x-admin-token': 'test-admin' } })).json();
  assert.ok(list.keys.every((k) => k.hash === undefined));
});

test('unauthenticated /v1 request -> 401', async () => {
  const res = await chat('vk_not_a_real_key', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, 'invalid_api_key');
});

test('non-streaming completion has OpenAI shape + gateway metadata', async () => {
  const { plaintext } = await createKey({ name: 'nonstream', rpm: 100 });
  const res = await chat(plaintext, { model: 'auto', messages: [{ role: 'user', content: 'Say hello to Dhaka' }] }, { 'x-project': 'tests' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-routed-model'), 'mock-fast');
  assert.equal(res.headers.get('x-cache'), 'MISS');
  const data = await res.json();
  assert.equal(data.object, 'chat.completion');
  assert.equal(data.choices[0].message.role, 'assistant');
  assert.ok(data.choices[0].message.content.length > 0);
  assert.equal(data.usage.total_tokens, data.usage.prompt_tokens + data.usage.completion_tokens);
  assert.ok(data.gateway.cost_usd > 0);
  assert.equal(data.gateway.routed_model, 'mock-fast');
});

test('second identical request is a semantic-cache HIT with zero cost', async () => {
  const { plaintext } = await createKey({ name: 'cache-test', rpm: 100 });
  const body = { model: 'fast', messages: [{ role: 'user', content: 'Explain semantic caching for LLM gateways in detail please' }] };
  const first = await chat(plaintext, body);
  assert.equal(first.headers.get('x-cache'), 'MISS');
  await first.json();
  const second = await chat(plaintext, body);
  assert.equal(second.headers.get('x-cache'), 'HIT');
  const data = await second.json();
  assert.equal(data.gateway.cache, 'hit');
  assert.equal(data.gateway.cost_usd, 0);
});

test('streaming mock end-to-end over SSE', async () => {
  const { plaintext } = await createKey({ name: 'stream-test', rpm: 100 });
  const res = await chat(plaintext, {
    model: 'auto', stream: true,
    messages: [{ role: 'user', content: 'Stream a short answer about streaming responses' }],
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  assert.ok(text.trimEnd().endsWith('data: [DONE]'));
  const chunks = text.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]'))
    .map((l) => JSON.parse(l.slice(5)));
  assert.ok(chunks.length > 3, 'expected multiple delta chunks');
  assert.ok(chunks.every((c) => c.object === 'chat.completion.chunk'));
  const content = chunks.map((c) => c.choices[0]?.delta?.content || '').join('');
  assert.ok(content.includes('mock'));
  const final = chunks[chunks.length - 1];
  assert.equal(final.choices[0].finish_reason, 'stop');
  assert.ok(final.usage.total_tokens > 0);
  assert.ok(final.gateway.cost_usd > 0);
});

test('fallback: mock-fail primary falls back to mock-fast', async () => {
  const { plaintext } = await createKey({ name: 'fallback-test', rpm: 100 });
  const res = await chat(plaintext, { model: 'mock-fail', messages: [{ role: 'user', content: 'Trigger the failure mode please now' }] });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-fallback-used'), 'true');
  assert.equal(res.headers.get('x-routed-model'), 'mock-fast');
  const data = await res.json();
  assert.equal(data.gateway.fallback_used, true);
});

test('fallback also works for streaming', async () => {
  const { plaintext } = await createKey({ name: 'fallback-stream', rpm: 100 });
  const res = await chat(plaintext, { model: 'mock-fail', stream: true, messages: [{ role: 'user', content: 'Stream despite the failing primary model' }] });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-fallback-used'), 'true');
  const text = await res.text();
  assert.ok(text.includes('[DONE]'));
  assert.ok(text.includes('mock-fast'));
});

test('RPM limit -> 429 with Retry-After', async () => {
  const { plaintext } = await createKey({ name: 'rpm-test', rpm: 2 });
  const body = { model: 'fast', messages: [{ role: 'user', content: 'rate limit probe unique ' + Math.random() }] };
  assert.equal((await chat(plaintext, body)).status, 200);
  assert.equal((await chat(plaintext, body)).status, 200);
  const third = await chat(plaintext, body);
  assert.equal(third.status, 429);
  assert.ok(third.headers.get('retry-after'));
  assert.equal((await third.json()).error.code, 'rate_limit_exceeded');
});

test('spend limit -> 402 once spent reaches the cap', async () => {
  // Tiny cap: first request succeeds (checked before spend), second is blocked.
  const { plaintext } = await createKey({ name: 'spend-test', rpm: 100, spendLimitUsd: 0.0000001 });
  const body = { model: 'smart', messages: [{ role: 'user', content: 'Spend limit probe with a fairly long prompt to accrue cost ' + 'x'.repeat(200) }] };
  assert.equal((await chat(plaintext, body)).status, 200);
  const second = await chat(plaintext, body);
  assert.equal(second.status, 402);
  assert.equal((await second.json()).error.code, 'spend_limit_exceeded');
});

test('revoked key -> 401', async () => {
  const { key, plaintext } = await createKey({ name: 'revoke-test', rpm: 100 });
  const del = await fetch(`${base}/admin/keys/${key.id}`, { method: 'DELETE', headers: { 'x-admin-token': 'test-admin' } });
  assert.equal(del.status, 200);
  const res = await chat(plaintext, { model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 401);
});

test('validation errors -> 400', async () => {
  const { plaintext } = await createKey({ name: 'validation', rpm: 100 });
  assert.equal((await chat(plaintext, { messages: [] })).status, 400);
  assert.equal((await chat(plaintext, { messages: [{ role: 'nope', content: 'x' }] })).status, 400);
  assert.equal((await chat(plaintext, { messages: [{ role: 'user', content: 'x' }], temperature: 9 })).status, 400);
});

test('dashboard HTML and analytics serve', async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.ok(html.includes('unified-llm-gateway'));
  assert.ok(html.includes('live request tester'));
  const analytics = await (await fetch(`${base}/admin/analytics`, { headers: { 'x-admin-token': 'test-admin' } })).json();
  assert.ok(analytics.totals.requests >= 8);
  assert.ok(analytics.byKey.length >= 1);
  assert.ok(analytics.recent[0].keyName);
});
