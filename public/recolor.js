// Repaints masked surfaces with an exact color while keeping the photo's own light and texture.
// Pure pixel math on ImageData — no DOM, no network.

const TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  TO_LINEAR[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
const TO_SRGB = new Uint8ClampedArray(4097);
for (let i = 0; i <= 4096; i++) {
  const v = i / 4096;
  TO_SRGB[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
}

const LEVELS = 4096;
const FLOOR = 0.02; // keeps noise in very dark surfaces from being amplified
const MAX_SHADE = 1.6;

// Linear luminance of pixel i, quantized to 0-LEVELS.
function luminance(src, i) {
  const o = i * 4;
  return Math.round(LEVELS * (0.2126 * TO_LINEAR[src[o]] + 0.7152 * TO_LINEAR[src[o + 1]] + 0.0722 * TO_LINEAR[src[o + 2]]));
}

// The surface's typical existing brightness: "normally lit" paint in this photo.
function referenceLuminance(src, mask) {
  const hist = new Uint32Array(LEVELS + 1);
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] > 200) { hist[luminance(src, i)]++; count++; }
  }
  let seen = 0, level = 0;
  while (level < LEVELS && (seen += hist[level]) < count * 0.6) level++;
  return level / LEVELS;
}

/** Share of the photo (0-1) covered by the mask. */
export function coverage(mask) {
  let count = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] > 127) count++;
  return count / mask.length;
}

/** Paints `hex` onto `out` wherever `mask` is set, taking light and texture from `src`. */
export function paintSurface(src, out, mask, hex) {
  const target = [1, 3, 5].map((i) => TO_LINEAR[parseInt(hex.slice(i, i + 2), 16)]);
  const ref = referenceLuminance(src, mask);
  // Shading comes from brightness alone, shared by all channels, so the old paint's hue can't
  // tint the new one. The painted value per channel is precomputed for every brightness level.
  const painted = target.map(() => new Uint8ClampedArray(LEVELS + 1));
  for (let level = 0; level <= LEVELS; level++) {
    let shade = (level / LEVELS + FLOOR) / (ref + FLOOR);
    if (shade > 1) shade = 1 + (MAX_SHADE - 1) * (1 - Math.exp(-(shade - 1) / (MAX_SHADE - 1)));
    for (let c = 0; c < 3; c++) painted[c][level] = TO_SRGB[Math.round(Math.min(1, target[c] * shade) * 4096)];
  }
  for (let i = 0; i < mask.length; i++) {
    const m = mask[i];
    if (!m) continue;
    const level = luminance(src, i);
    for (let c = 0; c < 3; c++) {
      const o = i * 4 + c;
      out[o] += (painted[c][level] - out[o]) * m / 255;
    }
  }
}
