'use strict';
/**
 * Downloads the two user-space artifacts the local-model verification needs,
 * into gitignored folders (nothing here is committed):
 *   bin/llama-b13848/llama-server   llama.cpp CPU build (ubuntu x64)
 *   models/qwen2.5-0.5b-instruct-q4_k_m.gguf
 * Idempotent: existing files with the expected size are kept.
 * No account or API key needed for either download.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LLAMA_TAG = 'b13848';
const ARTIFACTS = [
  {
    name: `llama.cpp ${LLAMA_TAG} ubuntu-x64 CPU build`,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/llama-${LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
    dest: path.join(ROOT, 'bin', 'llama.tar.gz'),
    expectedBytes: 24919933,
    after: () => execFileSync('tar', ['xzf', path.join(ROOT, 'bin', 'llama.tar.gz'), '-C', path.join(ROOT, 'bin')]),
  },
  {
    name: 'Qwen2.5-0.5B-Instruct GGUF Q4_K_M',
    url: 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf',
    dest: path.join(ROOT, 'models', 'qwen2.5-0.5b-instruct-q4_k_m.gguf'),
    expectedBytes: 491400032,
  },
];

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const out = fs.createWriteStream(tmp);
  let bytes = 0;
  for await (const chunk of res.body) { bytes += chunk.length; out.write(chunk); }
  await new Promise((r) => out.end(r));
  fs.renameSync(tmp, dest);
  return bytes;
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

(async () => {
  for (const a of ARTIFACTS) {
    const have = fs.existsSync(a.dest) ? fs.statSync(a.dest).size : 0;
    if (have === a.expectedBytes) {
      console.log(`[setup] ${a.name}: already present (${have} bytes), skipping download`);
    } else {
      console.log(`[setup] downloading ${a.name} from ${a.url} ...`);
      const t0 = Date.now();
      const bytes = await download(a.url, a.dest);
      console.log(`[setup]   ${bytes} bytes in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      if (bytes !== a.expectedBytes) console.warn(`[setup]   WARNING: expected ${a.expectedBytes} bytes`);
      if (a.after) a.after();
    }
    console.log(`[setup]   sha256 ${sha256File(a.dest)}`);
  }
  const server = path.join(ROOT, 'bin', `llama-${LLAMA_TAG}`, 'llama-server');
  console.log(`[setup] llama-server: ${server} (exists: ${fs.existsSync(server)})`);
})().catch((err) => { console.error('[setup] failed:', err.message); process.exit(1); });
