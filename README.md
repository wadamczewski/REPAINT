# REPAINT — Paint visualizer

Upload a room photo (or pick a sample), and an LLM vision model locates the wall and ceiling
surfaces. Pick a Pantone or RAL swatch to recolor the selected surface — recoloring itself
happens instantly and entirely in the browser, preserving the original shading/texture, so
picking through the palette never re-calls the model.

## How it works

1. On upload, the browser resizes the photo and POSTs it to `/api/detect-surfaces`.
2. The server calls an OpenRouter vision model, asking it to return normalized polygons for
   the wall and ceiling regions (`server/surfaceDetection.js`).
3. The browser rasterizes those polygons into per-surface masks and paints using a hue-preserving
   canvas blend (`globalCompositeOperation: 'color'`), so grain/shadows/highlights survive.
4. If the API key is missing or the request fails for any reason, the app falls back to a local
   flood-fill heuristic so it still works without a key — just less accurately.

## Setup

```bash
cp .env.example .env
# edit .env and set OPENROUTER_API_KEY (get one at https://openrouter.ai/keys)
npm install
npm start
```

Then open http://localhost:3000.

`OPENROUTER_MODEL` (in `.env`) can be set to any vision-capable model slug on OpenRouter;
it defaults to `google/gemini-2.5-flash`.
# paint-visualiser
