'use strict';
/**
 * Heuristic model router. Deliberately transparent (no ML): every signal and
 * weight is listed here and surfaced in the dashboard's routing view, so a
 * routing decision can always be explained from the response metadata.
 *
 * Aliases: "fast" -> cheap/fast model, "smart" -> stronger model,
 * "auto" -> classify the prompt. Any other model name passes through as-is
 * (with the fast model as fallback), which is also how the mock failure mode
 * ("mock-fail", any name containing "fail") is exercised.
 */
const SIGNALS = [
  { id: 'code_fence', weight: 3, test: (t) => t.includes('```'), label: 'contains a code fence' },
  { id: 'code_keywords', weight: 2, test: (t) => /\b(function|class|debug|refactor|algorithm|compile|stack trace|segfault|regex|sql query|api endpoint)\b/i.test(t), label: 'code/engineering keywords' },
  { id: 'reasoning_keywords', weight: 2, test: (t) => /\b(prove|derive|step[- ]by[- ]step|optimi[sz]e|trade-?offs?|architecture|design a|compare and|analy[sz]e|explain why)\b/i.test(t), label: 'reasoning/design keywords' },
  { id: 'math', weight: 2, test: (t) => /(\$\$|\\frac|\\int|∑|∫|√|\b(equation|integral|derivative|probability|matrix)\b)/i.test(t), label: 'math notation/keywords' },
  { id: 'long_prompt', weight: 2, test: (t) => t.length > 1200, label: 'prompt > 1200 chars' },
  { id: 'medium_prompt', weight: 1, test: (t) => t.length > 400 && t.length <= 1200, label: 'prompt > 400 chars' },
  { id: 'multi_question', weight: 1, test: (t) => (t.match(/\?/g) || []).length >= 3, label: '3+ questions' },
  { id: 'structured_output', weight: 1, test: (t) => /\b(json schema|yaml|table with|csv)\b/i.test(t), label: 'structured output request' },
];
const SMART_THRESHOLD = 3;

function promptText(messages) {
  return messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
}

function classify(messages) {
  const text = promptText(messages);
  const hits = SIGNALS.filter((s) => s.test(text));
  const score = hits.reduce((sum, s) => sum + s.weight, 0);
  return { score, tier: score >= SMART_THRESHOLD ? 'smart' : 'fast', signals: hits.map((s) => s.id) };
}

/** Returns { requestedModel, routedModel, tier, score, signals, fallbackChain } */
function route(requestedModel, messages, config) {
  const model = requestedModel || 'auto';
  if (model === 'fast') {
    return { requestedModel: model, routedModel: config.fastModel, tier: 'fast', score: null, signals: ['alias:fast'], fallbackChain: [config.smartModel] };
  }
  if (model === 'smart') {
    return { requestedModel: model, routedModel: config.smartModel, tier: 'smart', score: null, signals: ['alias:smart'], fallbackChain: [config.fastModel] };
  }
  if (model === 'auto') {
    const c = classify(messages);
    const routedModel = c.tier === 'smart' ? config.smartModel : config.fastModel;
    const fallback = c.tier === 'smart' ? config.fastModel : config.smartModel;
    return { requestedModel: model, routedModel, tier: c.tier, score: c.score, signals: c.signals, fallbackChain: [fallback] };
  }
  // Explicit model name: pass through; fall back to fast model on failure.
  const fallbackChain = model === config.fastModel ? [config.smartModel] : [config.fastModel];
  return { requestedModel: model, routedModel: model, tier: 'explicit', score: null, signals: ['explicit-model'], fallbackChain };
}

module.exports = { classify, route, SIGNALS, SMART_THRESHOLD, promptText };
