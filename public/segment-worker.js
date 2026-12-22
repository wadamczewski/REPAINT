// Finds the walls and the ceiling in a photo, entirely on the user's device.
// Runs in a Worker so inference and mask refinement never block the page.
//
// in:  { id, width, height, guide: RGBA buffer of the whole photo,
//        views: [{ level, x, y, side, pixels: RGBA buffer, 640x640 }] }
//        views are squares of the photo at growing magnification; level 0 is the whole photo
// out: { type: 'progress', loaded, total }      while downloading
//      { type: 'load-error', message }          the model couldn't be downloaded or started
//      { type: 'step', id, step, steps }        one view of the photo is done
//      { type: 'masks', id, walls, ceiling } | { type: 'error', id, message }

import * as ort from './vendor/onnxruntime/ort.webgpu.min.mjs';

// The large files come from public hosts. Each is pinned to an exact version and checked
// against its hash, so nothing changed or tampered with over there can ever run here.
const WEIGHTS_URL = 'https://raw.githubusercontent.com/wadamczewski/REPAINT/22a817807d19ba2cce12a5dd90d27298babd3248/weights/';
const WEIGHTS = [
  ['1.bin', 48_078_848, '21e3063947a5ade908fa5888b155db04dd98157a49b3a4d8b52a12093e6b5a6d'],
  ['2.bin', 47_579_136, '249d31871532c0a1ed14d0790c1eab3f272011fae84baf8944abcc78443bb46c'],
  ['3.bin', 49_201_152, 'aa9facba90a9e0835ccef2cd9ac959f6550bd192af834bcb29770e64bd00eca3'],
  ['4.bin', 47_075_328, '56163a3084bb9fbdbd79fe93cff81bae194298f82d1887de6c7d7b0d021e62a9']
].map(([name, bytes, sha256]) => ({ name, urls: [WEIGHTS_URL + name], bytes, sha256 }));
// The model itself, without its weights. Made together with them by scripts/build-model.py.
const GRAPH_URL = new URL('./models/eomt-large-640.onnx', import.meta.url);
// Must be the same onnxruntime-web version as the two .mjs files in vendor/onnxruntime.
const RUNTIME = {
  urls: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
    'https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm'
  ],
  bytes: 28_747_738,
  sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec'
};
const CACHE_NAME = 'repaint-files';
const SIZE = 640; // the model's fixed input resolution
const OUT = 160; // its output is a quarter of that
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

ort.env.wasm.wasmPaths = new URL('./vendor/onnxruntime/', import.meta.url).href;
ort.env.wasm.numThreads = 1; // threads would need cross-origin isolation headers

const sessionPromise = loadSession();
sessionPromise.catch((err) => self.postMessage({ type: 'load-error', message: err.message }));

async function loadSession() {
  const [runtime, graph, ...weights] = await Promise.all([loadFile(RUNTIME), loadGraph(), ...WEIGHTS.map(loadFile)]);
  removeOutdatedFiles();
  ort.env.wasm.wasmBinary = runtime;
  const create = (provider) => ort.InferenceSession.create(graph, {
    executionProviders: [provider],
    externalData: WEIGHTS.map((file, i) => ({ path: file.name, data: weights[i] }))
  });
  if (await navigator.gpu?.requestAdapter().catch(() => null)) {
    try {
      const session = await create('webgpu');
      await predict(session, new Uint8ClampedArray(SIZE * SIZE * 4)); // some GPUs only fail once they compute
      return { session, maxLevel: Infinity };
    } catch (err) {
      console.warn('WebGPU failed, using the CPU instead:', err.message);
    }
  }
  return { session: await create('wasm'), maxLevel: 1 }; // the CPU is too slow for the most detailed views
}

async function loadGraph() {
  const res = await fetch(GRAPH_URL);
  if (!res.ok) throw new Error(`Could not download the model graph (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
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

// Frees the space taken by files that earlier versions of the app used.
async function removeOutdatedFiles() {
  try {
    const cache = await caches.open(CACHE_NAME);
    const current = [...WEIGHTS, RUNTIME].map((file) => file.urls[0]);
    for (const request of await cache.keys()) {
      if (!current.includes(request.url)) await cache.delete(request);
    }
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

async function predict(session, rgba) {
  const results = await session.run({ [session.inputNames[0]]: toTensor(rgba) });
  const output = results[session.outputNames[0]];
  const data = await output.getData();
  output.dispose();
  return { walls: data.slice(0, OUT * OUT), ceiling: data.slice(OUT * OUT) };
}

// Averages the results of all views at the photo's full size. The whole photo gives context, the
// magnified parts give detail; every level counts the same. Within a level, each part fades out
// towards its borders, where the model sees the least context. `cell` is how many pixels of the
// photo one model output covers at the highest magnification.
async function detectSurfaces({ session, maxLevel }, { id, width: W, height: H, views }) {
  const walls = new Float32Array(W * H);
  const ceiling = new Float32Array(W * H);
  const used = views.filter((view) => view.level <= maxLevel);
  const levels = new Set(used.map((view) => view.level));
  let step = 0;
  for (const level of levels) {
    const levelWalls = new Float32Array(W * H);
    const levelCeiling = new Float32Array(W * H);
    const weight = new Float32Array(W * H);
    for (const view of used.filter((v) => v.level === level)) {
      // Let newer messages in, and stop if another photo has been opened since.
      await new Promise((resolve) => setTimeout(resolve));
      if (id !== latestId) return null;
      const p = await predict(session, new Uint8ClampedArray(view.pixels));
      const { side } = view;
      const samples = Array.from({ length: side }, (_, k) => sampleAt(k, side));
      const fade = (k) => Math.min(k + 1, side - k) / side;
      // The whole-photo view is a square around the photo, so part of it lies outside.
      for (let y = 0; y < Math.min(side, H - view.y); y++) {
        const [y0, y1, fy] = samples[y];
        for (let x = 0; x < Math.min(side, W - view.x); x++) {
          const [x0, x1, fx] = samples[x];
          const mix = (m) => (m[y0 * OUT + x0] * (1 - fx) + m[y0 * OUT + x1] * fx) * (1 - fy)
            + (m[y1 * OUT + x0] * (1 - fx) + m[y1 * OUT + x1] * fx) * fy;
          const o = (view.y + y) * W + view.x + x;
          const w = fade(y) * fade(x);
          levelWalls[o] += w * mix(p.walls);
          levelCeiling[o] += w * mix(p.ceiling);
          weight[o] += w;
        }
      }
      self.postMessage({ type: 'step', id, step: ++step, steps: used.length });
    }
    for (let i = 0; i < walls.length; i++) {
      walls[i] += levelWalls[i] / weight[i] / levels.size;
      ceiling[i] += levelCeiling[i] / weight[i] / levels.size;
    }
  }
  const cell = Math.min(...used.map((view) => view.side)) / OUT;
  return { walls, ceiling, cell };
}

// Where position k of `length` falls between two model outputs: [lower, upper, fraction].
function sampleAt(k, length) {
  const v = Math.min(OUT - 1, Math.max(0, (k + 0.5) * OUT / length - 0.5));
  const lower = Math.floor(v);
  return [lower, Math.min(OUT - 1, lower + 1), v - lower];
}

// Labels used while refining. 0 means "undecided".
const OTHER = 1, WALLS = 2, CEILING_LABEL = 3;

// Keeps only the pixels the model is sure about: a confident class, away from any class border.
function confidentMarkers({ walls, ceiling, cell }, W, H) {
  const n = W * H;
  const markers = new Uint8Array(n);
  const keep = (label, isConfident, margin) => {
    const map = new Float32Array(n);
    for (let i = 0; i < n; i++) map[i] = isConfident(i) ? 1 : 0;
    const mean = boxMean(map, W, H, Math.max(1, Math.round(margin * cell)));
    for (let i = 0; i < n; i++) if (mean[i] > 0.9999) markers[i] = label;
  };
  keep(OTHER, (i) => walls[i] + ceiling[i] < 0.4, 0.5); // thin, or small objects on a wall would be lost
  keep(WALLS, (i) => walls[i] > 0.6, 1);
  keep(CEILING_LABEL, (i) => ceiling[i] > 0.6, 1);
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

// Marker-based watershed: grows the confident regions over the undecided pixels, cheapest first,
// until they meet. Entering a pixel costs more across an edge in the photo and where the model
// doubts the label. So borders follow real edges, and where there is none to follow (white trim
// on a white wall) they stay smooth, along the line where the model is undecided.
const EDGE_COST = 0.9, DOUBT_COST = 60;

function watershed(markers, edges, { walls, ceiling }, W, H) {
  const labels = markers.slice();
  const undecided = labels.reduce((count, label) => count + (label ? 0 : 1), 0);
  // One FIFO of (pixel, label) candidates per cost level, stored as linked lists.
  const pixel = new Int32Array(undecided * 4);
  const candidate = new Uint8Array(undecided * 4);
  const next = new Int32Array(undecided * 4);
  const head = new Int32Array(256).fill(-1);
  const tail = new Int32Array(256).fill(-1);
  let used = 0;
  const confidence = (i, label) => (
    label === WALLS ? walls[i] : label === CEILING_LABEL ? ceiling[i] : 1 - walls[i] - ceiling[i]
  );
  const offer = (i, label, level) => {
    if (labels[i]) return;
    const cost = Math.round(EDGE_COST * edges[i] + DOUBT_COST * (1 - confidence(i, label)));
    const at = Math.min(255, Math.max(level, cost));
    pixel[used] = i;
    candidate[used] = label;
    next[used] = -1;
    if (head[at] < 0) head[at] = used; else next[tail[at]] = used;
    tail[at] = used++;
  };
  const offerNeighbors = (i, label, level) => {
    const x = i % W;
    if (x > 0) offer(i - 1, label, level);
    if (x < W - 1) offer(i + 1, label, level);
    if (i >= W) offer(i - W, label, level);
    if (i < W * (H - 1)) offer(i + W, label, level);
  };
  for (let i = 0; i < markers.length; i++) if (markers[i]) offerNeighbors(i, markers[i], 0);
  for (let level = 0; level < 256;) {
    const entry = head[level];
    if (entry < 0) { level++; continue; }
    head[level] = next[entry];
    const i = pixel[entry];
    if (labels[i]) continue;
    labels[i] = candidate[entry];
    offerNeighbors(i, labels[i], level);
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

async function segment(photo) {
  const { width: W, height: H } = photo;
  const surfaces = await detectSurfaces(await sessionPromise, photo);
  if (!surfaces) return null;
  const markers = confidentMarkers(surfaces, W, H);
  const edges = edgeStrength(new Uint8ClampedArray(photo.guide), W, H);
  const labels = watershed(markers, edges, surfaces, W, H);
  return { walls: softMask(labels, WALLS, W, H), ceiling: softMask(labels, CEILING_LABEL, W, H) };
}

// One photo at a time: ONNX Runtime sessions don't support overlapping run() calls.
let queue = Promise.resolve();
let latestId = 0;
self.onmessage = ({ data }) => {
  latestId = data.id;
  queue = queue.then(async () => {
    try {
      const masks = await segment(data);
      if (masks) self.postMessage({ type: 'masks', id: data.id, ...masks }, [masks.walls.buffer, masks.ceiling.buffer]);
    } catch (err) {
      self.postMessage({ type: 'error', id: data.id, message: err.message });
    }
  });
};
