// Copies the onnxruntime-web runtime that transformers.js loads into
// public/ort/, so the embed worker imports it same-origin. Served from a CDN,
// ORT imports its .mjs through a blob: URL, which the page CSP (script-src
// without blob:) blocks. Runs on postinstall, predev and prebuild.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

// Prefer the copy nested under transformers.js (the version it was built against).
const candidates = ['node_modules/@huggingface/transformers/node_modules/onnxruntime-web', 'node_modules/onnxruntime-web'];
const pkg = candidates.map((c) => path.resolve(c)).find((c) => existsSync(path.join(c, 'dist')));
if (!pkg) {
  console.warn('[copy-ort] onnxruntime-web not installed; skipping');
  process.exit(0);
}
const dist = path.join(pkg, 'dist');
const out = path.resolve('public/ort');
mkdirSync(out, { recursive: true });
// asyncify: WASM/CPU and WebGPU builds in ORT >= 1.22; jsep: older WebGPU path.
const wanted = /^ort-wasm-simd-threaded\.(asyncify|jsep)\.(mjs|wasm)$/;
let n = 0;
for (const f of readdirSync(dist)) {
  if (!wanted.test(f)) continue;
  const src = path.join(dist, f);
  const dst = path.join(out, f);
  if (existsSync(dst) && statSync(dst).size === statSync(src).size && statSync(dst).mtimeMs >= statSync(src).mtimeMs) continue;
  copyFileSync(src, dst);
  n++;
}
console.log(`[copy-ort] ${n} file(s) updated in public/ort`);
