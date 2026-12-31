'use strict';
/**
 * Persistence: virtual keys in data/keys.json (hashes only), request log in
 * data/requests.jsonl (append-only). Deliberate zero-dependency substitution
 * for Postgres; schema maps 1:1 to the tables in docker-compose/docs.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.keysFile = path.join(dataDir, 'keys.json');
    this.logFile = path.join(dataDir, 'requests.jsonl');
    this.keys = this._loadKeys();
    this.requests = this._loadRequests();
  }
  _loadKeys() {
    try { return JSON.parse(fs.readFileSync(this.keysFile, 'utf8')); } catch { return []; }
  }
  _saveKeys() { fs.writeFileSync(this.keysFile, JSON.stringify(this.keys, null, 2)); }
  _loadRequests() {
    try {
      return fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-5000);
    } catch { return []; }
  }
  createKey({ name, spendLimitUsd = null, rpm = 60 }) {
    const plaintext = 'vk_' + crypto.randomBytes(24).toString('hex');
    const key = {
      id: 'key_' + crypto.randomBytes(6).toString('hex'),
      name: String(name || 'unnamed').slice(0, 80),
      hash: sha256(plaintext),
      prefix: plaintext.slice(0, 10) + '…',
      spendLimitUsd: spendLimitUsd === null ? null : Number(spendLimitUsd),
      spentUsd: 0,
      rpm: Number(rpm) || 60,
      revoked: false,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    this.keys.push(key);
    this._saveKeys();
    return { key, plaintext }; // plaintext shown once, never stored
  }
  findKeyByPlaintext(plaintext) {
    if (!plaintext) return null;
    const hash = sha256(plaintext);
    // Constant-time compare against each stored hash.
    let found = null;
    for (const k of this.keys) {
      const a = Buffer.from(k.hash); const b = Buffer.from(hash);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) found = k;
    }
    return found && !found.revoked ? found : null;
  }
  revokeKey(id) {
    const k = this.keys.find((x) => x.id === id);
    if (!k) return false;
    k.revoked = true; this._saveKeys(); return true;
  }
  recordSpend(key, costUsd) {
    key.spentUsd = Number((key.spentUsd + costUsd).toFixed(8));
    key.lastUsedAt = new Date().toISOString();
    this._saveKeys();
  }
  publicKeys() {
    return this.keys.map(({ hash, ...rest }) => rest);
  }
  logRequest(entry) {
    this.requests.push(entry);
    if (this.requests.length > 5000) this.requests.splice(0, this.requests.length - 5000);
    fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n');
  }
}
module.exports = { Store, sha256 };
