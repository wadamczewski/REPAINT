// Finds the walls and the ceiling in a photo, entirely on the user's device.
// Runs in a Worker so inference and mask refinement never block the page.
//
// in:  { id, width, height, guide: ArrayBuffer (RGBA, full size), input: ArrayBuffer (RGBA, 512x512) }
// out: { type: 'progress', loaded, total } | { type: 'masks', id, walls, ceiling } | { type: 'error', id, message }

import * as ort from './vendor/onnxruntime/ort.wasm.min.mjs';

// The two large files come from public hosts. Each is pinned to an exact version and checked
// against its hash, so nothing changed or tampered with over there can ever run here.
const MODEL = {
  urls: ['https://huggingface.co/srom5/pp-mobileseg-base-ade20k-onnx/resolve/3d2263fef56e6e9ad46292c76df5bde354ff9261/pp-mobileseg-base.onnx'],
  bytes: 24_139_151,
  sha256: '7ce5e6dd5ca4496bab5b995dc14b6c5218d48f75c0abbb5c90093473614c033f'
};
// Must be the same onnxruntime-web version as the two .mjs files in vendor/onnxruntime.
const RUNTIME = {
  urls: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm',
    'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm'
  ],
  bytes: 14_848_852,
  sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d'
};
const CACHE_NAME = 'repaint-files';
const SIZE = 512; // the model's fixed input and output resolution
const CLASSES = 150;
const WALL = 0; // ADE20K class indices
const CEILING = 5;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

ort.env.wasm.wasmPaths = new URL('./vendor/onnxruntime/', import.meta.url).href;
ort.env.wasm.numThreads = 1; // threads would need cross-origin isolation headers

const sessionPromise = loadSession();
sessionPromise.catch(() => {}); // reported per request below

async function loadSession() {
  const [model, runtime] = await Promise.all([loadFile(MODEL), loadFile(RUNTIME)]);
  ort.env.wasm.wasmBinary = runtime;
  return ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
}

async function loadFile(file) {
  const cached = await readCached(file);
  if (cached) return cached;
  let error;
  for (const url of file.urls) {
    try {
      const bytes = await download(url, file);
      await writeCached(file, bytes);
      return bytes;
    } catch (err) {
      error = err;
    }
  }
  throw error;
}

// The cache only saves repeat downloads, so any problem with it (private mode, no space,
// plain HTTP where it doesn't exist) is ignored. Entries are keyed by the file's first URL.
async function readCached(file) {
  try {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(file.urls[0]);
    if (!hit) return null;
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (await isIntact(bytes, file)) return bytes;
    await cache.delete(file.urls[0]);
  } catch { /* fall through to a download */ }
  return null;
}

async function writeCached(file, bytes) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(file.urls[0], new Response(bytes));
  } catch { /* see readCached */ }
}

// Progress is reported over all files being downloaded. Sizes are the known unpacked ones,
// because Content-Length is the compressed size when a CDN compresses the file.
const progress = new Map();
function reportProgress(file, loaded) {
  progress.set(file, loaded);
  let done = 0, total = 0;
  for (const [f, n] of progress) { done += n; total += f.bytes; }
  self.postMessage({ type: 'progress', loaded: done, total });
}

async function download(url, file) {
  reportProgress(file, 0);
  const name = new URL(url).hostname;
  const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' })
    .catch(() => { throw new Error(`Could not reach ${name}`); });
  if (!res.ok) throw new Error(`Could not download from ${name} (${res.status})`);
  const chunks = [];
  let loaded = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    reportProgress(file, loaded);
  }
  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  if (!await isIntact(bytes, file)) throw new Error(`The file from ${name} is damaged`);
  return bytes;
}

async function isIntact(bytes, file) {
  if (!self.crypto?.subtle) return bytes.length === file.bytes; // plain HTTP: no hashing available
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') === file.sha256;
}

function toTensor(rgba) {
  const n = SIZE * SIZE;
  const data = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) data[c * n + i] = (rgba[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  }
  return new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]);
}

// Softmax over all classes, keeping only the two surfaces we paint.
function surfaceProbabilities(logits) {
  const n = SIZE * SIZE;
  const max = new Float32Array(n).fill(-Infinity);
  for (let c = 0; c < CLASSES; c++) {
    for (let i = 0, o = c * n; i < n; i++, o++) if (logits[o] > max[i]) max[i] = logits[o];
  }
  const sum = new Float32Array(n);
  for (let c = 0; c < CLASSES; c++) {
    for (let i = 0, o = c * n; i < n; i++, o++) sum[i] += Math.exp(logits[o] - max[i]);
  }
  const pick = (c) => {
    const p = new Float32Array(n);
    for (let i = 0, o = c * n; i < n; i++, o++) p[i] = Math.exp(logits[o] - max[i]) / sum[i];
    return p;
  };
  return { walls: pick(WALL), ceiling: pick(CEILING) };
}

// Labels used while refining. 0 means "undecided".
const OTHER = 1, WALLS = 2, CEILING_LABEL = 3;

// Keeps only the pixels the model is sure about: a confident class, away from any class border.
function confidentMarkers({ walls, ceiling }) {
  const n = SIZE * SIZE;
  const labels = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const other = 1 - walls[i] - ceiling[i];
    if (walls[i] > 0.6) labels[i] = WALLS;
    else if (ceiling[i] > 0.6) labels[i] = CEILING_LABEL;
    else if (other > 0.6) labels[i] = OTHER;
  }
  const markers = new Uint8Array(n);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const label = labels[y * SIZE + x];
      if (!label) continue;
      const r = label === OTHER ? 2 : 5; // small objects on a wall need a thinner safety margin
      let uniform = true;
      for (let dy = -r; dy <= r && uniform; dy++) {
        const yy = Math.min(SIZE - 1, Math.max(0, y + dy)) * SIZE;
        for (let dx = -r; dx <= r; dx++) {
          if (labels[yy + Math.min(SIZE - 1, Math.max(0, x + dx))] !== label) { uniform = false; break; }
        }
      }
      if (uniform) markers[y * SIZE + x] = label;
    }
  }
  return markers;
}

// Mean over a (2r+1)^2 window, clamped at the borders. Running sums, so cost is independent of r.
function boxMean(src, W, H, r) {
  const tmp = new Float32Array(W * H);
  const out = new Float32Array(W * H);
  const pass = (from, to, length, lines, step, lineStep) => {
    for (let line = 0; line < lines; line++) {
      const base = line * lineStep;
      let sum = 0, count = 0;
      for (let k = 0; k < Math.min(r, length); k++) { sum += from[base + k * step]; count++; }
      for (let k = 0; k < length; k++) {
        if (k + r < length) { sum += from[base + (k + r) * step]; count++; }
        if (k - r - 1 >= 0) { sum -= from[base + (k - r - 1) * step]; count--; }
        to[base + k * step] = sum / count;
      }
    }
  };
  pass(src, tmp, W, H, 1, W);
  pass(tmp, out, H, W, W, 1);
  return out;
}

// Edge strength per pixel (0-255), the largest over the three channels. The photo is blurred
// slightly first so noise and JPEG blocks don't count as edges. Weak edges are stretched,
// because white trim on a white wall differs by only a few levels.
function edgeStrength(rgba, W, H) {
  const squared = new Float32Array(W * H);
  const channel = new Float32Array(W * H);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < channel.length; i++) channel[i] = rgba[i * 4 + c];
    const v = boxMean(boxMean(channel, W, H, 1), W, H, 1);
    for (let y = 0; y < H; y++) {
      const row = y * W, up = Math.max(0, y - 1) * W, down = Math.min(H - 1, y + 1) * W;
      for (let x = 0; x < W; x++) {
        const gx = v[row + Math.min(W - 1, x + 1)] - v[row + Math.max(0, x - 1)];
        const gy = v[down + x] - v[up + x];
        squared[row + x] = Math.max(squared[row + x], gx * gx + gy * gy);
      }
    }
  }
  const out = new Uint8Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(255, 32 * squared[i] ** 0.25);
  return out;
}

// Marker-based watershed: grows the confident regions over the undecided pixels, crossing
// weak edges first, so regions end up meeting on the strongest edge between them.
function watershed(markers, edges, W, H) {
  const labels = new Uint8Array(W * H);
  const next = new Int32Array(W * H); // linked-list FIFO per edge level
  const head = new Int32Array(256).fill(-1);
  const tail = new Int32Array(256).fill(-1);
  const push = (i, level) => {
    next[i] = -1;
    if (head[level] < 0) head[level] = i; else next[tail[level]] = i;
    tail[level] = i;
  };
  for (let y = 0; y < H; y++) {
    const my = Math.floor(y * SIZE / H) * SIZE;
    for (let x = 0; x < W; x++) labels[y * W + x] = markers[my + Math.floor(x * SIZE / W)];
  }
  const undecidedNeighbors = (i, visit) => {
    const x = i % W;
    if (x > 0 && !labels[i - 1]) visit(i - 1);
    if (x < W - 1 && !labels[i + 1]) visit(i + 1);
    if (i >= W && !labels[i - W]) visit(i - W);
    if (i < W * (H - 1) && !labels[i + W]) visit(i + W);
  };
  for (let i = 0; i < labels.length; i++) {
    if (!labels[i]) continue;
    let border = false;
    undecidedNeighbors(i, () => { border = true; });
    if (border) push(i, 0);
  }
  for (let level = 0; level < 256;) {
    const i = head[level];
    if (i < 0) { level++; continue; }
    head[level] = next[i];
    undecidedNeighbors(i, (j) => {
      labels[j] = labels[i];
      push(j, Math.max(level, edges[j]));
    });
  }
  return labels;
}

// 0-255 mask of one label. Averaging and re-thresholding irons out ragged boundaries and
// leaves an edge about two pixels soft, similar to the photo's own anti-aliasing.
function softMask(labels, label, W, H) {
  const binary = new Float32Array(W * H);
  for (let i = 0; i < binary.length; i++) binary[i] = labels[i] === label ? 1 : 0;
  const r = Math.max(1, Math.round(Math.max(W, H) / 500));
  const mean = boxMean(boxMean(binary, W, H, r), W, H, r);
  const out = new Uint8Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(255 * Math.min(1, Math.max(0, (mean[i] - 0.3) / 0.4)));
  return out;
}

async function segment({ width: W, height: H, guide, input }) {
  const session = await sessionPromise;
  const tensor = toTensor(new Uint8ClampedArray(input));
  const results = await session.run({ [session.inputNames[0]]: tensor });
  const output = results[session.outputNames[0]];
  const markers = confidentMarkers(surfaceProbabilities(output.data));
  output.dispose();

  const edges = edgeStrength(new Uint8ClampedArray(guide), W, H);
  const labels = watershed(markers, edges, W, H);
  return { walls: softMask(labels, WALLS, W, H), ceiling: softMask(labels, CEILING_LABEL, W, H) };
}

// One photo at a time: ONNX Runtime sessions don't support overlapping run() calls.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      const { walls, ceiling } = await segment(data);
      self.postMessage({ type: 'masks', id: data.id, walls, ceiling }, [walls.buffer, ceiling.buffer]);
    } catch (err) {
      self.postMessage({ type: 'error', id: data.id, message: err.message });
    }
  });
};
