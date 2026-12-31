'use strict';
/* Dashboard: vanilla JS, hand-rolled SVG charts, no CDN. */
const $ = (id) => document.getElementById(id);
const adminHeaders = () => ({ 'x-admin-token': $('admin-token').value, 'content-type': 'application/json' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => '$' + Number(n || 0).toFixed(n && n < 0.01 ? 6 : 4);

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { ...adminHeaders(), ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

/* --- tiny SVG bar/line charts --- */
function barChart(el, rows, { value, label, format = (v) => v, color = '#9ece6a' }) {
  if (!rows.length) { el.innerHTML = '<p class="hint">no data yet — send a request or seed demo data</p>'; return; }
  const W = 520, H = 150, pad = 26;
  const max = Math.max(...rows.map(value), 1e-9);
  const bw = (W - pad * 2) / rows.length;
  const bars = rows.map((r, i) => {
    const h = Math.max(2, (value(r) / max) * (H - pad * 2));
    const x = pad + i * bw, y = H - pad - h;
    return `<rect x="${x + 2}" y="${y}" width="${Math.max(2, bw - 4)}" height="${h}" fill="${color}"><title>${esc(label(r))}: ${esc(format(value(r)))}</title></rect>
      <text x="${x + bw / 2}" y="${H - 8}" fill="#8a948a" font-size="9" font-family="monospace" text-anchor="middle">${esc(String(label(r)).slice(5))}</text>`;
  }).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="bar chart, max ${esc(format(max))}">
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#262c27"/>
    <text x="${pad}" y="14" fill="#8a948a" font-size="10" font-family="monospace">max ${esc(format(max))}</text>${bars}</svg>`;
}
function hBars(el, rows, amber) {
  if (!rows.length) { el.innerHTML = '<p class="hint">no data yet</p>'; return; }
  const max = Math.max(...rows.map((r) => r.costUsd), 1e-9);
  el.innerHTML = rows.slice(0, 8).map((r) => `
    <div class="bar-row"><span title="${esc(r.name)}">${esc(r.name)}</span>
    <span class="bar-track"><span class="bar-fill${amber ? ' amber' : ''}" style="display:block;width:${Math.max(1, (r.costUsd / max) * 100)}%"></span></span>
    <span>${usd(r.costUsd)} · ${r.requests} req</span></div>`).join('');
}

async function loadDashboard() {
  try {
    const [a, keys, routing] = await Promise.all([api('/admin/analytics'), api('/admin/keys'), api('/admin/routing')]);
    $('mode-badge').textContent = a.mode === 'mock-demo' ? `mock demo · fast=${a.models.fast} smart=${a.models.smart}` : `real provider · fast=${a.models.fast} smart=${a.models.smart}`;
    const t = a.totals;
    $('stat-grid').innerHTML = [
      ['requests', t.requests], ['total cost', usd(t.totalCostUsd)],
      ['cache hit rate', Math.round(t.cacheHitRate * 100) + '%'],
      ['avg TTFT', t.avgTtftMs + ' ms'], ['avg tok/s', t.avgTokensPerSec],
      ['tokens p/c', `${t.promptTokens} / ${t.completionTokens}`],
      ['errors', t.errors], ['cache entries', `${a.cache.entries} (thr ${a.cache.threshold})`],
    ].map(([k, v]) => `<div class="stat"><div class="v">${esc(v)}</div><div class="k">${esc(k)}</div></div>`).join('');
    $('seed-note').textContent = t.seedRequests
      ? `Includes ${t.seedRequests} synthetic demo-seed rows (labelled seed:true). Delete the data/ folder to reset.`
      : 'No demo seed loaded. Use “seed demo data” to preview charts, or just send requests.';
    barChart($('chart-cost'), a.byDay, { value: (r) => r.costUsd, label: (r) => r.day, format: usd });
    barChart($('chart-ttft'), a.byDay, { value: (r) => r.avgTtftMs, label: (r) => r.day, format: (v) => v + 'ms', color: '#e0af68' });
    barChart($('chart-tps'), a.byDay, { value: (r) => r.avgTokensPerSec, label: (r) => r.day, format: (v) => v + '/s', color: '#7dcfff' });
    const hitPct = Math.round(t.cacheHitRate * 100);
    $('chart-cache').innerHTML = `<div class="bar-row"><span>hits ${t.cacheHits}</span>
      <span class="bar-track"><span class="bar-fill" style="display:block;width:${hitPct}%"></span></span><span>${hitPct}%</span></div>
      <p class="hint">cache stats (this process): ${a.cache.hits} hits / ${a.cache.misses} misses / ${a.cache.stores} stores</p>`;
    hBars($('chart-bykey'), a.byKey, false);
    hBars($('chart-byproject'), a.byProject, true);
    renderKeys(keys.keys);
    renderRecent(a.recent);
    $('routing-view').textContent =
      `aliases:  auto → classify, fast → ${routing.aliases.fast}, smart → ${routing.aliases.smart}\n` +
      `smart when score >= ${routing.smartThreshold}. signals:\n` +
      routing.signals.map((s) => `  +${s.weight}  ${s.id.padEnd(20)} ${s.label}`).join('\n') +
      `\nfallback: ${routing.fallback}\nprices (USD / 1M tokens): ` +
      Object.entries(routing.prices).map(([m, p]) => `${m} in $${p.input} out $${p.output}`).join(' · ');
  } catch (err) {
    $('stat-grid').innerHTML = `<p class="hint">Could not load dashboard: ${esc(err.message)} (check the admin token — demo default is “admin-demo”)</p>`;
  }
}

function renderKeys(keys) {
  $('keys-table').querySelector('tbody').innerHTML = keys.length ? keys.map((k) => `<tr>
    <td>${esc(k.name)}</td><td>${esc(k.prefix)}</td>
    <td>${usd(k.spentUsd)} / ${k.spendLimitUsd == null ? '∞' : usd(k.spendLimitUsd)}</td>
    <td>${k.rpm}</td><td>${esc(k.createdAt.slice(0, 10))}</td>
    <td>${k.revoked ? '<span class="err">revoked</span>' : 'active'}</td>
    <td>${k.revoked ? '' : `<button type="button" class="danger" data-revoke="${esc(k.id)}">revoke</button>`}</td></tr>`).join('')
    : '<tr><td colspan="7">no keys yet — create one above</td></tr>';
  document.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/admin/keys/${b.dataset.revoke}`, { method: 'DELETE' });
    loadDashboard();
  }));
}

function renderRecent(rows) {
  $('recent-table').querySelector('tbody').innerHTML = rows.length ? rows.map((r) => `<tr>
    <td>${esc(r.timestamp.slice(5, 19).replace('T', ' '))}${r.seed ? ' (seed)' : ''}</td>
    <td>${esc(r.keyName)}</td><td>${esc(r.project)}</td>
    <td>${esc(r.requestedModel)} → ${esc(r.routedModel)}${r.fallbackUsed ? ' (fallback)' : ''}</td>
    <td>${r.promptTokens}/${r.completionTokens}</td><td>${usd(r.costUsd)}</td>
    <td>${r.ttftMs == null ? '—' : r.ttftMs + 'ms'}</td><td>${r.tokensPerSec || '—'}</td>
    <td class="${r.cacheHit ? 'hit' : ''}">${r.cacheHit ? 'HIT' : 'miss'}</td>
    <td class="${r.status === 200 ? '' : 'err'}">${r.status}</td></tr>`).join('')
    : '<tr><td colspan="10">no requests yet</td></tr>';
}

$('refresh').addEventListener('click', loadDashboard);
$('admin-token').addEventListener('change', loadDashboard);
$('seed-btn').addEventListener('click', async () => { await api('/admin/seed', { method: 'POST', body: '{}' }); loadDashboard(); });
$('clear-cache-btn').addEventListener('click', async () => { await api('/admin/cache', { method: 'DELETE' }); loadDashboard(); });

$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const spend = $('key-spend').value;
  try {
    const data = await api('/admin/keys', {
      method: 'POST',
      body: JSON.stringify({ name: $('key-name').value, rpm: Number($('key-rpm').value), spendLimitUsd: spend === '' ? null : Number(spend) }),
    });
    $('key-created').textContent = `key created — copy it now, it is shown once:\n${data.plaintext}`;
    $('tester-key').value = data.plaintext;
    loadDashboard();
  } catch (err) { $('key-created').textContent = 'error: ' + err.message; }
});

$('tester-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = $('tester-output'); const meta = $('tester-meta');
  out.textContent = ''; meta.textContent = 'sending…';
  const stream = $('tester-stream').checked;
  const t0 = performance.now(); let firstTokenMs = null;
  try {
    const res = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${$('tester-key').value.trim()}`, 'x-project': $('tester-project').value || 'dashboard-tester' },
      body: JSON.stringify({ model: $('tester-model').value, stream, messages: [{ role: 'user', content: $('tester-prompt').value }] }),
    });
    const headerMeta = `status ${res.status} · routed=${res.headers.get('x-routed-model') || '?'} · cache=${res.headers.get('x-cache') || '?'} · fallback=${res.headers.get('x-fallback-used') || '?'}`;
    if (!res.ok) { out.textContent = JSON.stringify(await res.json().catch(() => ({})), null, 2); meta.textContent = headerMeta; return; }
    if (!stream) {
      const data = await res.json();
      out.textContent = data.choices[0].message.content;
      meta.textContent = `${headerMeta} · cost=${usd(data.gateway.cost_usd)} · usage=${data.usage.prompt_tokens}+${data.usage.completion_tokens} tok · signals=${(data.gateway.routing_signals || []).join(',') || 'none'} · ${Math.round(performance.now() - t0)}ms`;
    } else {
      const reader = res.body.getReader(); const decoder = new TextDecoder();
      let buffer = ''; let gateway = null; let usage = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          const chunk = JSON.parse(payload);
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) { if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - t0); out.textContent += delta; }
          if (chunk.usage) usage = chunk.usage;
          if (chunk.gateway) gateway = chunk.gateway;
        }
      }
      meta.textContent = `${headerMeta} · TTFT=${firstTokenMs}ms · total=${Math.round(performance.now() - t0)}ms` +
        (gateway ? ` · cost=${usd(gateway.cost_usd)} · signals=${(gateway.routing_signals || []).join(',') || 'none'}` : '') +
        (usage ? ` · usage=${usage.prompt_tokens}+${usage.completion_tokens} tok` : '');
    }
  } catch (err) { meta.textContent = 'error: ' + err.message; }
  loadDashboard();
});

loadDashboard();
