// Finds the walls and the ceiling in a photo, entirely on the user's device.
// Runs in a Worker so inference and mask refinement never block the page.
//
// in:  { id, width, height, guide: RGBA buffer of the whole photo,
//        views: [{ level, x, y, side, pixels: RGBA buffer, 640x640 }] }
//        views are squares of the photo at growing magnification; level 0 is the whole photo
// out: { type: 'progress', loaded, total }      while downloading
//      { type: 'load-error', message, reason, params }   the model couldn't be downloaded or started
//      { type: 'step', id, step, steps }        one view of the photo is done
//      { type: 'masks', id, walls, ceiling } | { type: 'error', id, message, reason, params }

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
sessionPromise.catch((err) => self.postMessage({ type: 'load-error', ...describe(err) }));

// Errors are shown in the visitor's language, so besides an English message for the console they
// carry a `reason`, which the page translates. Errors from elsewhere don't have one.
function downloadError(reason, message, params) {
  return Object.assign(new Error(message), { reason, params });
}
function describe({ message, reason, params }) {
  return { message, reason, params };
}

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
  const res = await fetchFile(GRAPH_URL);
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

async function fetchFile(url, options) {
  const host = new URL(url).hostname;
  const res = await fetch(url, options)
    .catch(() => { throw downloadError('unreachable', `Could not reach ${host}`, { host }); });
  if (!res.ok) throw downloadError('status', `Could not download from ${host} (${res.status})`, { host, status: res.status });
  return res;
}

async function download(url, file) {
  reportProgress(file, 0);
  const host = new URL(url).hostname;
  const res = await fetchFile(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  const chunks = [];
  let loaded = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read()
      .catch(() => { throw downloadError('unreachable', `The connection to ${host} was lost`, { host }); });
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    reportProgress(file, loaded);
  }
  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  if (!await isIntact(bytes, file)) throw downloadError('damaged', `The file from ${host} is damaged`, { host });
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

// Turns the model's soft, slightly wavy result into clean regions. A watershed finds the borders
// along visible edges. Then the borders it had no clear edge for are straightened: first between
// what we paint and the rest, then between the walls and the ceiling.
function refine(surfaces, guide, W, H) {
  const { walls, ceiling, cell } = surfaces;
  const edges = edgeStrength(guide, W, H);
  const labels = watershed(confidentMarkers(surfaces, W, H), edges, surfaces, W, H);
  const slopes = photoSlopes(guide, W, H);
  const painted = walls.map((wall, i) => Math.min(1, wall + ceiling[i]));
  const isPainted = straighten(labels.map((label) => (label === OTHER ? 0 : 1)), painted, null, edges, slopes, cell, W, H);
  const wallShare = walls.map((wall, i) => wall / Math.max(1e-6, wall + ceiling[i]));
  const isWallLabel = labels.map((label, i) => (label === WALLS || (label === OTHER && wallShare[i] > 0.5) ? 1 : 0));
  const isWall = straighten(isWallLabel, wallShare, isPainted, edges, slopes, cell, W, H);
  return {
    walls: softMask((i) => isPainted[i] && isWall[i], W, H),
    ceiling: softMask((i) => isPainted[i] && !isWall[i], W, H)
  };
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

const REACH = 3.5; // how far a border may move from where the model puts it, in model outputs
const TRUST = 0.02; // price of a pixel against the model, relative to a pixel of border length
const SMALL_TRUST = 0.3; // the same for small and thin things, which would be straightened away
const SMALL = 2.5; // what is narrower than twice this many model outputs is small
const FAINT_EDGE = 0.35; // brightness step per pixel (0-255) that halves the price of a border

const CLEAR_EDGE = 110; // edge strength from which the watershed's border is right as it is

// Straightens the border between the pixels marked 0 and 1, where it follows no clear edge. The
// new border is the cheapest one: short, so it runs straight, along even the faintest line in the
// photo, and close to what the model says. This is a minimum cut in a graph where neighboring
// pixels are linked. The pixels that don't take part keep their mark.
function straighten(marks, probability, inside, edges, slopes, cell, W, H) {
  const n = W * H;
  const result = marks.slice();
  const border = new Float32Array(n), unclear = new Float32Array(n);
  for (let y = 2; y < H - 2; y++) {
    for (let i = y * W + 2; i < y * W + W - 2; i++) {
      if (inside && !(inside[i] && inside[i + 1] && inside[i + W])) continue;
      if (marks[i] === marks[i + 1] && marks[i] === marks[i + W]) continue;
      border[i] = 1;
      let strongest = 0;
      for (let k = -2; k <= 2; k++) strongest = Math.max(strongest, edges[i + k], edges[i + k * W]);
      if (strongest < CLEAR_EDGE) unclear[i] = 1;
    }
  }
  const reach = Math.max(2, Math.round(REACH * cell));
  const borderNear = boxMean(border, W, H, reach), unclearNear = boxMean(unclear, W, H, reach);
  const node = new Int32Array(n).fill(-1);
  const pixels = [];
  for (let y = 1; y < H - 1; y++) {
    for (let i = y * W + 1; i < y * W + W - 1; i++) {
      if ((inside && !inside[i]) || edges[i] >= CLEAR_EDGE) continue;
      if (unclearNear[i] > 1e-6 && unclearNear[i] > 0.5 * borderNear[i]) { node[i] = pixels.length; pixels.push(i); }
    }
  }
  const graph = createGraph(pixels.length);
  const diagonal = Math.SQRT1_2;
  const steps = [[1, 1, 1, 0], [W, 1, 0, 1], [W + 1, diagonal, diagonal, diagonal], [W - 1, diagonal, -diagonal, diagonal]];
  const strength = lineEdges(slopes, pixels, node, W, H);
  const terminal = new Float32Array(pixels.length);
  const isSmall = smallParts(marks, cell, W, H);
  pixels.forEach((i, a) => { terminal[a] = (isSmall(i) ? SMALL_TRUST : TRUST) * (2 * probability[i] - 1); });
  // An edge only counts for a border that runs along it, so for a step that goes across it.
  const across = (i, x, y) => {
    const a = node[i];
    return a < 0 ? 0 : strength.value[a] * Math.abs(strength.nx[a] * x + strength.ny[a] * y);
  };
  pixels.forEach((i, a) => {
    for (const [step, length, x, y] of steps) {
      for (const j of [i + step, i - step]) {
        if (inside && !inside[j]) continue;
        const b = node[j];
        if (b >= 0 && j < i) continue; // linked once, from the other end
        const e = Math.max(across(i, x, y), across(j, x, y)) / FAINT_EDGE;
        const price = 0.5 * length / (1 + e * e) + 0.01;
        if (b >= 0) graph.link(a, b, price);
        else terminal[a] += result[j] ? price : -price; // a fixed neighbor pulls towards its side
      }
    }
  });
  const isUp = graph.cut(terminal);
  pixels.forEach((i, a) => { result[i] = isUp(a) ? 1 : 0; });
  return result;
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

// Tells which pixels belong to something small or thin, such as a ceiling light or a door frame: a
// square of the given size doesn't fit in it, and it isn't just a bump on something bigger.
function smallParts(side, cell, W, H) {
  const radius = Math.max(2, Math.round(SMALL * cell)), bump = Math.round(2 * cell);
  const bodies = [0, 1].map((value) => {
    const core = boxMean(side, W, H, radius).map((mean) => (Math.abs(mean - value) < 0.0001 ? 1 : 0));
    return boxMean(core, W, H, radius + bump);
  });
  return (i) => bodies[side[i]][i] < 0.000001;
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
// on a white wall) they run along the line where the model is undecided, which is a bit wavy.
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

// Brightness steps of the photo in x and y, slightly blurred so noise counts less.
function photoSlopes(rgba, W, H) {
  const light = new Float32Array(W * H);
  for (let i = 0; i < light.length; i++) light[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
  const v = boxMean(light, W, H, 1);
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let i = y * W + 1; i < y * W + W - 1; i++) {
      gx[i] = (v[i + 1] - v[i - 1]) / 2;
      gy[i] = (v[i + W] - v[i - W]) / 2;
    }
  }
  return { gx, gy };
}

// Edge strength at the given pixels, measured along short straight lines in many directions. White
// trim on a white wall differs by a level or two, less than the noise in a single pixel, but
// averaged along the trim it stands out. Only the ridge of each edge is kept.
const DIRECTIONS = 24;
function lineEdges({ gx, gy }, pixels, node, W, H) {
  const half = Math.max(6, Math.round(Math.max(W, H) / 100));
  const best = new Float32Array(pixels.length);
  const bestDirection = new Uint8Array(pixels.length);
  for (let d = 0; d < DIRECTIONS; d++) {
    const angle = Math.PI * d / DIRECTIONS;
    const nx = Math.cos(angle), ny = Math.sin(angle); // across the edge; (-ny, nx) runs along it
    const offsets = [];
    for (let t = -half; t <= half; t++) offsets.push([Math.round(-ny * t), Math.round(nx * t)]);
    for (let a = 0; a < pixels.length; a++) {
      const x = pixels[a] % W, y = (pixels[a] - x) / W;
      let sumX = 0, sumY = 0;
      for (let k = 0; k < offsets.length; k++) {
        const px = x + offsets[k][0], py = y + offsets[k][1];
        if (px < 0 || py < 0 || px >= W || py >= H) continue;
        sumX += gx[py * W + px]; sumY += gy[py * W + px];
      }
      const value = Math.abs(sumX * nx + sumY * ny) / offsets.length;
      if (value > best[a]) { best[a] = value; bestDirection[a] = d; }
    }
  }
  const value = new Float32Array(pixels.length);
  const normalX = new Float32Array(pixels.length), normalY = new Float32Array(pixels.length);
  for (let a = 0; a < pixels.length; a++) {
    const angle = Math.PI * bestDirection[a] / DIRECTIONS;
    normalX[a] = Math.cos(angle); normalY[a] = Math.sin(angle);
    const step = Math.round(Math.cos(angle)) + W * Math.round(Math.sin(angle));
    const before = node[pixels[a] - step], after = node[pixels[a] + step];
    const isRidge = (before === undefined || before < 0 || best[a] >= best[before]) && (after === undefined || after < 0 || best[a] >= best[after]);
    value[a] = isRidge ? best[a] : 0;
  }
  return { value, nx: normalX, ny: normalY };
}

// Minimum cut by augmenting paths from both ends (Boykov and Kolmogorov, 2004), which is fast on
// image grids. link() joins two nodes at a price; cut() takes each node's pull towards the
// upper (positive) or lower side, and returns a function telling which nodes end up on the upper side.
function createGraph(count) {
  const first = new Int32Array(count).fill(-1);
  const to = new Int32Array(count * 8), nextArc = new Int32Array(count * 8), room = new Float32Array(count * 8);
  let arcs = 0;
  const addArc = (a, b, price) => { to[arcs] = b; room[arcs] = price; nextArc[arcs] = first[a]; first[a] = arcs++; };
  const link = (a, b, price) => { addArc(a, b, price); addArc(b, a, price); };

  const NONE = -1, ROOT = -2, ORPHAN = -3;
  const cut = (terminal) => {
    const parent = new Int32Array(count).fill(NONE); // arc from a node to its parent
    const upper = new Uint8Array(count);
    const stamp = new Int32Array(count), distance = new Int32Array(count);
    const queued = new Uint8Array(count);
    let active = [], activeAt = 0, orphans = [], time = 0;
    const activate = (a) => { if (!queued[a]) { queued[a] = 1; active.push(a); } };
    for (let a = 0; a < count; a++) {
      if (!terminal[a]) continue;
      upper[a] = terminal[a] > 0 ? 1 : 0;
      parent[a] = ROOT; distance[a] = 1;
      activate(a);
    }
    // Room on an arc in the direction flow takes: away from the upper root, towards the lower one.
    const outward = (arc, isUpper) => (isUpper ? room[arc] : room[arc ^ 1]);

    const augment = (bridge) => { // `bridge` leads from the upper tree to the lower tree
      let flow = room[bridge];
      let a = to[bridge ^ 1];
      while (parent[a] !== ROOT) { flow = Math.min(flow, room[parent[a] ^ 1]); a = to[parent[a]]; }
      flow = Math.min(flow, terminal[a]);
      a = to[bridge];
      while (parent[a] !== ROOT) { flow = Math.min(flow, room[parent[a]]); a = to[parent[a]]; }
      flow = Math.min(flow, -terminal[a]);
      const orphan = (b) => { parent[b] = ORPHAN; orphans.push(b); };
      room[bridge] -= flow; room[bridge ^ 1] += flow;
      a = to[bridge ^ 1];
      while (parent[a] !== ROOT) {
        const arc = parent[a];
        room[arc] += flow; room[arc ^ 1] -= flow;
        if (room[arc ^ 1] <= 1e-6) { room[arc ^ 1] = 0; orphan(a); }
        a = to[arc];
      }
      terminal[a] -= flow;
      if (terminal[a] <= 1e-6) { terminal[a] = 0; orphan(a); }
      a = to[bridge];
      while (parent[a] !== ROOT) {
        const arc = parent[a];
        room[arc] -= flow; room[arc ^ 1] += flow;
        if (room[arc] <= 1e-6) { room[arc] = 0; orphan(a); }
        a = to[arc];
      }
      terminal[a] += flow;
      if (terminal[a] >= -1e-6) { terminal[a] = 0; orphan(a); }
    };

    const rootDistance = (a) => { // Infinity when the path ends in an orphan
      let d = 0;
      for (let b = a; ;) {
        if (stamp[b] === time) { d += distance[b]; break; }
        if (parent[b] === ROOT) { stamp[b] = time; distance[b] = 1; d += 1; break; }
        if (parent[b] < 0) return Infinity;
        d++;
        b = to[parent[b]];
      }
      let left = d;
      for (let b = a; stamp[b] !== time; b = to[parent[b]]) { stamp[b] = time; distance[b] = left--; }
      return d;
    };

    const adopt = (a) => {
      let bestArc = NONE, bestDistance = Infinity;
      for (let arc = first[a]; arc >= 0; arc = nextArc[arc]) {
        const b = to[arc];
        if (parent[b] === NONE || parent[b] === ORPHAN || upper[b] !== upper[a] || outward(arc ^ 1, upper[a]) <= 0) continue;
        const d = rootDistance(b);
        if (d < bestDistance) { bestDistance = d; bestArc = arc; }
      }
      if (bestArc !== NONE) { parent[a] = bestArc; stamp[a] = time; distance[a] = bestDistance + 1; return; }
      for (let arc = first[a]; arc >= 0; arc = nextArc[arc]) {
        const b = to[arc];
        if (parent[b] === NONE || upper[b] !== upper[a]) continue;
        if (outward(arc ^ 1, upper[a]) > 0) activate(b);
        if (parent[b] >= 0 && to[parent[b]] === a) { parent[b] = ORPHAN; orphans.push(b); }
      }
      parent[a] = NONE;
    };

    while (activeAt < active.length) {
      const a = active[activeAt];
      let bridge = NONE;
      if (parent[a] !== NONE) {
        for (let arc = first[a]; arc >= 0; arc = nextArc[arc]) {
          if (outward(arc, upper[a]) <= 0) continue;
          const b = to[arc];
          if (parent[b] === NONE) {
            upper[b] = upper[a]; parent[b] = arc ^ 1; stamp[b] = stamp[a]; distance[b] = distance[a] + 1;
            activate(b);
          } else if (upper[b] !== upper[a]) { bridge = upper[a] ? arc : arc ^ 1; break; }
        }
      }
      if (bridge === NONE) {
        queued[a] = 0; activeAt++;
        if (activeAt > 65536) { active = active.slice(activeAt); activeAt = 0; }
        continue;
      }
      time++;
      augment(bridge);
      while (orphans.length) adopt(orphans.pop());
    }
    return (a) => (parent[a] !== NONE ? upper[a] === 1 : false);
  };
  return { link, cut };
}

// 0-255 mask with an edge about two pixels soft, similar to the photo's own anti-aliasing.
function softMask(isInside, W, H) {
  const binary = new Float32Array(W * H);
  for (let i = 0; i < binary.length; i++) binary[i] = isInside(i) ? 1 : 0;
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
  return refine(surfaces, new Uint8ClampedArray(photo.guide), W, H);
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
      self.postMessage({ type: 'error', id: data.id, ...describe(err) });
    }
  });
};
