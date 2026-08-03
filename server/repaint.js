import sharp from 'sharp';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

function buildPrompt(surface, colorHex, colorName, isRetry) {
  const label = surface === 'ceiling' ? 'ceiling' : 'walls';
  const lines = [
    `This is a targeted photo edit, not a scene recreation: you are given one specific photograph and must return the exact same photograph with only the ${label} recolored. Do not reinterpret, redraw, reimagine, or regenerate the room — treat every pixel outside the ${label} as fixed input data to copy through unchanged.`,
    `Repaint only the ${label} in this room photo to the exact solid color ${colorHex} (${colorName}).`,
    `This is the critical requirement: the ${label} in your output image MUST look visibly and unmistakably repainted in ${colorHex} compared to the input — a result that looks identical or nearly identical to the original photo is a failed edit, even if the ${label} area is small, partially hidden behind furniture, or in shadow. Find every visible painted-wall-like surface, including thin strips and areas glimpsed between or above objects, and recolor it.`,
    `Keep everything else in the photo pixel-for-pixel unchanged: the exact same camera viewpoint, zoom level, framing, and crop; the same room layout, structural columns/pillars, window count and positions, ceiling grid, furniture, floor, doors, trim, other surfaces, and objects, in the same positions and proportions. Do not add, remove, resize, or relocate anything — including elements you might assume are missing or out of frame.`,
    `Preserve the original photographic lighting, shadows, highlights, and surface texture/grain on the ${label} — only change its hue/color, as if it were repainted in real life.`,
    `Do not stylize, crop, zoom, or otherwise alter the photo.`
  ];
  if (isRetry) {
    lines.unshift(
      `Your previous attempt returned the photo with no visible change to the ${label} — that was rejected as a failed edit. Do not repeat that: this time you must actually alter the ${label} pixels to the new color, while still keeping strictly to a single targeted recolor of the ${label} and nothing else.`
    );
  }
  return lines.join(' ');
}

const REQUEST_TIMEOUT_MS = 90_000;
const DIFF_SAMPLE_SIZE = 32; // decode both images down to this square for a cheap pixel-diff
const MIN_MEAN_DIFF = 6; // per-channel 0-255 scale; below this the edit is considered a no-op

// Supported aspect_ratio values for OpenRouter image generation/editing requests.
const SUPPORTED_ASPECT_RATIOS = [
  '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '1:2', '2:1'
];

// The model isn't guaranteed to return the exact input resolution, and can drift to a
// different aspect ratio if we don't ask — hinting the closest supported ratio keeps its
// output close to the original framing (the client still guards against any residual
// mismatch by cropping to fit rather than stretching).
function nearestAspectRatio(width, height) {
  const target = Math.log(width / height);
  let best = '1:1';
  let bestDelta = Infinity;
  for (const ratio of SUPPORTED_ASPECT_RATIOS) {
    const [w, h] = ratio.split(':').map(Number);
    const delta = Math.abs(Math.log(w / h) - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = ratio;
    }
  }
  return best;
}

async function meanAbsDiff(imageDataUrlA, imageDataUrlB) {
  const toRaw = (dataUrl) => {
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    return sharp(Buffer.from(base64, 'base64'))
      .resize(DIFF_SAMPLE_SIZE, DIFF_SAMPLE_SIZE, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer();
  };
  const [a, b] = await Promise.all([toRaw(imageDataUrlA), toRaw(imageDataUrlB)]);
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) sum += Math.abs(a[i] - b[i]);
  return sum / len;
}

async function callOpenRouter({ apiKey, model, imageDataUrl, surface, colorHex, colorName, isRetry, aspectRatio }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://repaint.local',
        'X-Title': 'REPAINT paint visualizer'
      },
      body: JSON.stringify({
        model,
        modalities: ['image', 'text'],
        temperature: isRetry ? 0.7 : 0.4,
        image_config: aspectRatio ? { aspect_ratio: aspectRatio } : undefined,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: imageDataUrl } },
              { type: 'text', text: buildPrompt(surface, colorHex, colorName, isRetry) }
            ]
          }
        ]
      })
    });
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('The AI model took too long to respond.');
      err.code = 'TIMEOUT';
      throw err;
    }
    const err = new Error(`Could not reach OpenRouter: ${e.message}`);
    err.code = 'NETWORK_ERROR';
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`OpenRouter request failed (${res.status}): ${body.slice(0, 500)}`);
    err.code = 'UPSTREAM_ERROR';
    throw err;
  }

  const data = await res.json();
  const message = data?.choices?.[0]?.message;
  const image = message?.images?.[0]?.image_url?.url;

  if (typeof image !== 'string' || !image.startsWith('data:image/')) {
    const err = new Error('Model did not return an edited image');
    err.code = 'NO_IMAGE_RETURNED';
    throw err;
  }

  return image;
}

export async function repaintSurface({ imageDataUrl, surface, colorHex, colorName }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    const err = new Error('OPENROUTER_API_KEY is not configured');
    err.code = 'NO_API_KEY';
    throw err;
  }
  const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash-image';

  let aspectRatio;
  try {
    const base64 = imageDataUrl.slice(imageDataUrl.indexOf(',') + 1);
    const { width, height } = await sharp(Buffer.from(base64, 'base64')).metadata();
    if (width && height) aspectRatio = nearestAspectRatio(width, height);
  } catch {
    // fall through without a hint — the model will pick its own aspect ratio
  }

  // The model occasionally returns the photo essentially unchanged (a "no-op" edit).
  // Decode both images down to a tiny thumbnail and compare pixels to catch that case,
  // and retry once with a more insistent prompt before giving up.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const image = await callOpenRouter({ apiKey, model, imageDataUrl, surface, colorHex, colorName, isRetry: attempt > 1, aspectRatio });

    let diff;
    try {
      diff = await meanAbsDiff(imageDataUrl, image);
    } catch {
      return { image }; // if we can't decode for comparison, trust the model's response
    }

    if (diff >= MIN_MEAN_DIFF) return { image };
    if (attempt === 2) {
      const err = new Error('The AI model returned the photo without visibly changing it. Try again or pick a different color.');
      err.code = 'NO_VISIBLE_CHANGE';
      throw err;
    }
  }
}
