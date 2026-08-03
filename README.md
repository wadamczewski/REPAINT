# REPAINT — Paint visualizer

Upload a room photo (or pick a sample), pick a Pantone or RAL swatch, and an AI image-editing
model repaints the selected surface (walls or ceiling) directly in the photo — preserving the
original lighting, shadows, and texture. There is no local detection or recoloring: every color
pick sends the current photo to the model and gets a freshly repainted image back, so it takes a
few seconds and calls the model each time.

## How it works

1. On upload, the browser just displays the photo — no processing happens yet.
2. Picking a swatch POSTs the current image, the target surface (`walls`/`ceiling`), and the
   chosen color to `/api/repaint`.
3. The server calls an OpenRouter image-editing model, instructing it to repaint only that
   surface to the exact color while keeping everything else — framing, furniture, other
   surfaces, and the original lighting/shadows/texture — unchanged (`server/repaint.js`).
4. The returned image becomes the new "after" state, and is used as the base for the next edit
   (so wall and ceiling colors stack), while the original photo is kept untouched for the "before"
   side of the slider.
5. If the request fails (missing key, model error, etc.) the app shows an error toast and leaves
   the image as it was — there's no local fallback.

## Color data

`public/data/ral-colors.json` and `public/data/pantone-colors.json` hold the full RAL Classic
(216 colors) and a Pantone-inspired (2,310 colors) dataset, each pre-tagged with a `hueGroup`
(Neutrals/Reds/Oranges/Yellows/Greens/Teals/Blues/Purples/Pinks) computed from HSL hue at build
time. The client fetches both on load and groups the swatch grid by hue, with quick-jump pills and
a name/code search. These are approximate, unofficial hex mappings sourced from public open-data
repositories, not the official Pantone/RAL color references.

## Setup

```bash
cp .env.example .env
# edit .env and set OPENROUTER_API_KEY (get one at https://openrouter.ai/keys)
npm install
npm start
```

Then open http://localhost:3000.

`OPENROUTER_MODEL` (in `.env`) can be set to any image-editing-capable model slug on OpenRouter;
it defaults to `google/gemini-2.5-flash-image`.
# paint-visualiser
