'use strict';
/**
 * Semantic cache with a fully offline embedding: a hashing TF-IDF vectorizer
 * implemented here (no model download, no API key).
 *
 * - Tokenize (lowercase alphanumeric, small stopword list), unigrams+bigrams.
 * - Hash each term into a fixed 512-dim space (FNV-1a), weight by
 *   sublinear TF * IDF, where IDF is maintained incrementally over cached docs.
 * - Cosine similarity vs. cached prompts in the same routed-model namespace;
 *   hit when similarity >= threshold (default 0.85).
 *
 * Honest limits: bag-of-words cannot tell "dog bites man" from "man bites
 * dog", and paraphrases with no shared vocabulary miss. The provider-embedding
 * upgrade path (embed via an OpenAI-compatible /embeddings endpoint, store in
 * pgvector) is documented in README/docs and slots in behind embed().
 *
 * Streaming choice: cached answers are REPLAYED as an SSE stream, and streamed
 * misses are collected and stored, so both modes share one cache.
 */
const DIMS = 512;
const STOPWORDS = new Set('a an the is are was were be been to of in on for and or with at by from as it its this that i you we they he she what how why when where which who do does can could should would please me my your our their'.split(' '));

function tokenize(text) {
  const words = (text.toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOPWORDS.has(w) && w.length > 1);
  const terms = [...words];
  for (let i = 0; i + 1 < words.length; i++) terms.push(words[i] + ' ' + words[i + 1]);
  return terms;
}
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

class SemanticCache {
  constructor({ threshold = 0.85, maxEntries = 500 } = {}) {
    this.threshold = threshold;
    this.maxEntries = maxEntries;
    this.entries = []; // {namespace, prompt, vector, response, createdAt, hits}
    this.docFreq = new Map(); // term -> #docs containing it
    this.stats = { hits: 0, misses: 0, stores: 0 };
  }
  embed(text) {
    const terms = tokenize(text);
    const tf = new Map();
    for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
    const vec = new Float64Array(DIMS);
    const n = Math.max(1, this.entries.length);
    for (const [term, count] of tf) {
      const df = this.docFreq.get(term) || 0;
      const idf = Math.log(1 + n / (1 + df)) + 0.1;
      vec[fnv1a(term) % DIMS] += (1 + Math.log(count)) * idf;
    }
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < DIMS; i++) vec[i] /= norm;
    return vec;
  }
  static cosine(a, b) {
    let dot = 0;
    for (let i = 0; i < DIMS; i++) dot += a[i] * b[i];
    return dot; // both unit-normalized
  }
  lookup(namespace, prompt) {
    const vec = this.embed(prompt);
    let best = null;
    for (const e of this.entries) {
      if (e.namespace !== namespace) continue;
      const sim = SemanticCache.cosine(vec, e.vector);
      if (!best || sim > best.similarity) best = { entry: e, similarity: sim };
    }
    if (best && best.similarity >= this.threshold) {
      this.stats.hits++; best.entry.hits++;
      return { hit: true, similarity: best.similarity, response: best.entry.response };
    }
    this.stats.misses++;
    return { hit: false, similarity: best ? best.similarity : 0 };
  }
  store(namespace, prompt, response) {
    const terms = new Set(tokenize(prompt));
    for (const t of terms) this.docFreq.set(t, (this.docFreq.get(t) || 0) + 1);
    this.entries.push({ namespace, prompt, vector: this.embed(prompt), response, createdAt: Date.now(), hits: 0 });
    this.stats.stores++;
    while (this.entries.length > this.maxEntries) this.entries.shift(); // FIFO eviction
  }
  clear() { this.entries = []; this.docFreq.clear(); this.stats = { hits: 0, misses: 0, stores: 0 }; }
}
module.exports = { SemanticCache, tokenize };
