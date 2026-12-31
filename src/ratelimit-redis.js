'use strict';
/**
 * Redis token-bucket rate limiter — the multi-replica version of
 * src/ratelimit.js, same interface:
 *   tryConsume(id, rpm) -> Promise<{ allowed, remaining, retryAfterMs }>
 * (the in-memory limiter returns the same shape synchronously; app.js awaits
 * either, so they are interchangeable).
 *
 * Atomicity: the whole refill-and-consume step runs as one Lua script inside
 * Redis (EVAL), so concurrent gateway replicas cannot race the bucket. Time
 * comes from Redis itself (TIME inside the script), so replica clock skew
 * cannot mint or burn tokens. This is the pattern Redis documents for rate
 * limiting; see docs/RESEARCH.md.
 *
 * Zero-dependency by design: instead of bundling a Redis client library, this
 * file includes a minimal RESP (Redis wire protocol) client over node:net —
 * just enough for AUTH/SELECT/EVAL/PING/QUIT with a FIFO reply queue. If you
 * already run a real client, pass it as { client } with an
 * eval(script, numKeys, key, ...args) method and it will be used instead.
 *
 * Verified against a real Redis server (user-space embedded binary) by
 * verify/redis/verify-redis.js — see verify/README.md and the Verification
 * section of the top-level README for measured results.
 *
 * Enable with REDIS_URL=redis://[:password@]host:port[/db]. If Redis is
 * unreachable the gateway fails closed (503) rather than silently dropping
 * to per-process limits; that choice is documented in README limitations.
 */
const net = require('node:net');

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', key, 'tokens', 'last_ms')
local tokens = tonumber(data[1])
local last = tonumber(data[2])
if tokens == nil then tokens = capacity; last = now_ms end
local elapsed = math.max(0, (now_ms - last) / 1000)
tokens = math.min(capacity, tokens + elapsed * refill)
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil(((1 - tokens) / refill) * 1000)
end
redis.call('HMSET', key, 'tokens', tokens, 'last_ms', now_ms)
redis.call('PEXPIRE', key, math.ceil(capacity / refill * 1000) + 60000)
return {allowed, math.floor(tokens), retry}
`.trim();

/** Minimal RESP client: one socket, FIFO queue, reconnect-on-next-command. */
class RespClient {
  constructor({ host = '127.0.0.1', port = 6379, password = null, db = 0, connectTimeoutMs = 5000 } = {}) {
    this.host = host; this.port = port; this.password = password; this.db = db;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null; this.buffer = Buffer.alloc(0); this.queue = [];
    this.connecting = null;
  }

  async _connect() {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`Redis connect timed out after ${this.connectTimeoutMs}ms`)); }, this.connectTimeoutMs);
      socket.once('error', (err) => { clearTimeout(timer); this._failAll(err); reject(err); });
      socket.on('data', (chunk) => this._onData(chunk));
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        this._failAll(new Error('Redis connection closed'));
      });
      socket.once('connect', async () => {
        clearTimeout(timer);
        this.socket = socket;
        try {
          if (this.password) await this._command('AUTH', this.password);
          if (this.db) await this._command('SELECT', String(this.db));
          resolve();
        } catch (err) { socket.destroy(); reject(err); }
      });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  _failAll(err) {
    const pending = this.queue.splice(0);
    for (const p of pending) p.reject(err);
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const parsed = parseResp(this.buffer, 0);
      if (!parsed) return; // incomplete reply; wait for more bytes
      this.buffer = this.buffer.subarray(parsed.next);
      const pending = this.queue.shift();
      if (!pending) continue;
      if (parsed.value instanceof Error) pending.reject(parsed.value);
      else pending.resolve(parsed.value);
    }
  }

  async _command(...args) {
    if (!this.socket || this.socket.destroyed) await this._connect();
    const parts = [`*${args.length}\r\n`];
    for (const a of args) {
      const s = String(a);
      parts.push(`$${Buffer.byteLength(s)}\r\n${s}\r\n`);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.socket.write(parts.join(''), (err) => { if (err) reject(err); });
    });
  }

  eval(script, numKeys, ...keysAndArgs) {
    return this._command('EVAL', script, String(numKeys), ...keysAndArgs.map(String));
  }
  ping() { return this._command('PING'); }
  async quit() {
    if (this.socket && !this.socket.destroyed) {
      try { await this._command('QUIT'); } catch { /* already gone */ }
      this.socket.destroy();
    }
    this.socket = null;
  }
}

/** Parse one RESP reply at offset; returns {value, next} or null if incomplete. */
function parseResp(buf, offset) {
  if (offset >= buf.length) return null;
  const type = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const line = buf.toString('utf8', offset + 1, lineEnd);
  const after = lineEnd + 2;
  switch (type) {
    case '+': return { value: line, next: after };
    case '-': return { value: new Error(line), next: after };
    case ':': return { value: Number(line), next: after };
    case '$': {
      const len = Number(line);
      if (len === -1) return { value: null, next: after };
      if (buf.length < after + len + 2) return null;
      return { value: buf.toString('utf8', after, after + len), next: after + len + 2 };
    }
    case '*': {
      const count = Number(line);
      if (count === -1) return { value: null, next: after };
      const items = [];
      let pos = after;
      for (let i = 0; i < count; i++) {
        const item = parseResp(buf, pos);
        if (!item) return null;
        items.push(item.value);
        pos = item.next;
      }
      return { value: items, next: pos };
    }
    default:
      return { value: new Error(`Unexpected RESP type byte: ${type}`), next: after };
  }
}

function parseRedisUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new Error(`REDIS_URL must start with redis:// (got ${u.protocol}//)`);
  }
  if (u.protocol === 'rediss:') {
    throw new Error('rediss:// (TLS) is not supported by the zero-dependency RESP client; pass a TLS-capable { client } instead.');
  }
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    password: u.password ? decodeURIComponent(u.password) : null,
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) || 0 : 0,
  };
}

class RedisTokenBucketLimiter {
  /**
   * @param {object} options one of:
   *   { url }                       redis://[:password@]host:port[/db]
   *   { host, port, password, db }  direct connection settings
   *   { client }                    external client with eval(script, numKeys, key, ...args)
   *   { keyPrefix }                 default 'gw:bucket:'
   */
  constructor(options = {}) {
    this.keyPrefix = options.keyPrefix || 'gw:bucket:';
    if (options.client) {
      if (typeof options.client.eval !== 'function') {
        throw new Error('RedisTokenBucketLimiter { client } must provide eval(script, numKeys, key, ...args).');
      }
      this.client = options.client;
      this.ownsClient = false;
    } else {
      const settings = options.url ? parseRedisUrl(options.url) : options;
      this.client = new RespClient(settings);
      this.ownsClient = true;
    }
  }

  async tryConsume(id, rpm) {
    if (!rpm || rpm <= 0) return { allowed: true, remaining: Infinity, retryAfterMs: 0 };
    const reply = await this.client.eval(
      TOKEN_BUCKET_LUA, 1, this.keyPrefix + id, String(rpm), String(rpm / 60),
    );
    const [allowed, remaining, retryAfterMs] = reply;
    return { allowed: allowed === 1, remaining, retryAfterMs };
  }

  async reset(id) {
    if (id && typeof this.client._command === 'function') {
      await this.client._command('DEL', this.keyPrefix + id);
    }
    // No bulk reset: deleting by pattern needs SCAN; buckets expire on their own.
  }

  async close() {
    if (this.ownsClient && typeof this.client.quit === 'function') await this.client.quit();
  }
}

module.exports = { RedisTokenBucketLimiter, RespClient, parseResp, parseRedisUrl, TOKEN_BUCKET_LUA };
