const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

function buildPrompt(surface, colorHex, colorName) {
  const label = surface === 'ceiling' ? 'ceiling' : 'walls';
  return [
    `Repaint only the ${label} in this room photo to the exact solid color ${colorHex} (${colorName}).`,
    `Keep everything else in the photo pixel-for-pixel unchanged: same camera framing and resolution, same furniture, floor, windows, doors, trim, other surfaces, and objects.`,
    `Preserve the original photographic lighting, shadows, highlights, and surface texture/grain on the ${label} — only change its hue/color, as if it were repainted in real life.`,
    `Do not add, remove, or move any object. Do not stylize, crop, or otherwise alter the photo.`
  ].join(' ');
}

export async function repaintSurface({ imageDataUrl, surface, colorHex, colorName }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    const err = new Error('OPENROUTER_API_KEY is not configured');
    err.code = 'NO_API_KEY';
    throw err;
  }
  const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash-image';

  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://repaint.local',
      'X-Title': 'REPAINT paint visualizer'
    },
    body: JSON.stringify({
      model,
      modalities: ['image', 'text'],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageDataUrl } },
            { type: 'text', text: buildPrompt(surface, colorHex, colorName) }
          ]
        }
      ]
    })
  });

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

  return { image };
}
