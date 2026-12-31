'use strict';
/**
 * Provider adapters behind one interface:
 *   complete({model, messages, temperature, maxTokens}) -> {content, usage, provider}
 *   stream({...}) -> async generator of {delta} then a final {usage}
 *
 * 1) MockProvider — deterministic, offline, default demo mode. Streams word by
 *    word with realistic pacing and reports estimated usage. Any model name
 *    containing "fail" throws, which is how fallback is tested/demoed.
 * 2) OpenAICompatibleProvider — real fetch adapter for any OpenAI-compatible
 *    base URL + API key from env. Streams are forwarded chunk-by-chunk as
 *    they arrive (parsed only to extract deltas/usage, never buffered whole).
 *    Verified end-to-end against a real local model (Qwen2.5-0.5B via
 *    llama.cpp llama-server) in verify/local-model/; not yet run against a
 *    hosted provider — see verify/README.md for the remaining gap.
 */
class ProviderError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const estimateTokens = (text) => Math.max(1, Math.ceil(text.length / 4));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockAnswer(model, messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const prompt = lastUser ? String(lastUser.content) : '';
  const excerpt = prompt.replace(/\s+/g, ' ').slice(0, 140);
  const tierNote = model.includes('smart')
    ? 'This was routed to the stronger mock model because the prompt looked complex.'
    : 'This was routed to the fast mock model because the prompt looked simple.';
  return `[mock:${model}] You asked: "${excerpt}${prompt.length > 140 ? '…' : ''}" ` +
    `This is a deterministic demo response from the built-in mock provider — no external API was called. ${tierNote} ` +
    `Set OPENAI_API_KEY (and optionally OPENAI_BASE_URL) to route to a real OpenAI-compatible provider instead. ` +
    `The gateway still measured tokens, cost, latency and cache behaviour for this request exactly as it would for a real one.`;
}

class MockProvider {
  constructor(config) { this.config = config; this.name = 'mock'; }
  _checkFail(model) {
    if (model.includes('fail')) throw new ProviderError(`Mock provider simulated failure for model "${model}"`, 502);
  }
  async complete({ model, messages }) {
    this._checkFail(model);
    const content = mockAnswer(model, messages);
    // Simulate generation time so latency/TPS analytics look realistic in demo mode.
    if (this.config.mockTokenDelayMs > 0) await sleep(this.config.mockTokenDelayMs * content.split(/\s+/).length);
    return {
      content, provider: this.name,
      usage: {
        prompt_tokens: estimateTokens(messages.map((m) => m.content).join('\n')),
        completion_tokens: estimateTokens(content),
      },
    };
  }
  async *stream({ model, messages }) {
    this._checkFail(model);
    const content = mockAnswer(model, messages);
    const words = content.split(/(?<=\s)/);
    for (const w of words) {
      if (this.config.mockTokenDelayMs > 0) await sleep(this.config.mockTokenDelayMs);
      yield { delta: w };
    }
    yield { usage: {
      prompt_tokens: estimateTokens(messages.map((m) => m.content).join('\n')),
      completion_tokens: estimateTokens(content),
    } };
  }
}

class OpenAICompatibleProvider {
  constructor(config) { this.config = config; this.name = 'openai-compatible'; }
  async _fetch(body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.providerTimeoutMs);
    try {
      const res = await fetch(`${this.config.providerBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.config.providerApiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ProviderError(`Provider returned ${res.status}: ${text.slice(0, 300)}`, 502);
      }
      return res;
    } catch (err) {
      if (err.name === 'AbortError') throw new ProviderError(`Provider timed out after ${this.config.providerTimeoutMs}ms`, 504);
      throw err instanceof ProviderError ? err : new ProviderError(`Provider request failed: ${err.message}`, 502);
    } finally { clearTimeout(timer); }
  }
  async complete({ model, messages, temperature, maxTokens }) {
    const res = await this._fetch({ model, messages, temperature, max_tokens: maxTokens, stream: false });
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content ?? '';
    const usage = data.usage || {
      prompt_tokens: estimateTokens(messages.map((m) => m.content).join('\n')),
      completion_tokens: estimateTokens(content),
    };
    return { content, usage, provider: this.name };
  }
  async *stream({ model, messages, temperature, maxTokens }) {
    const res = await this._fetch({
      model, messages, temperature, max_tokens: maxTokens, stream: true,
      stream_options: { include_usage: true },
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = ''; let usage = null; let completion = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const chunk = JSON.parse(payload);
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) { completion += delta; yield { delta }; } // forwarded immediately, no buffering
        } catch { /* ignore keep-alive / partial lines */ }
      }
    }
    yield { usage: usage || {
      prompt_tokens: estimateTokens(messages.map((m) => m.content).join('\n')),
      completion_tokens: estimateTokens(completion),
    } };
  }
}

/** Pick adapter for a model: mock-* always mock; others real if configured, else mock. */
function providerFor(model, config, providers) {
  if (model.startsWith('mock-') || model.includes('fail')) return providers.mock;
  return config.realProvider ? providers.real : providers.mock;
}

module.exports = { MockProvider, OpenAICompatibleProvider, ProviderError, providerFor, estimateTokens };
