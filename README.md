# REPAINT — Paint visualizer

Upload a room photo (or pick a sample), pick a Pantone or RAL swatch, and an AI image-editing
model repaints the selected surface (walls or ceiling) directly in the photo — preserving the
original lighting, shadows, and texture. There is no local detection or recoloring: every color
pick sends the current photo to the model and gets a freshly repainted image back, so it takes a
few seconds and calls the model each time.

## Screenshots

Landing page, with the two bundled sample rooms:

![Landing page — upload a photo or pick a sample](docs/screenshots/landing.jpg)

Sample room A, walls repainted RAL 6018 Yellow Green:

![Wall repainted RAL 6018 Yellow Green](docs/screenshots/editor-sage-green.jpg)

Sample room B, walls repainted Pantone 19-4052 Classic Blue (found via the palette search):

![Wall repainted Pantone 19-4052 Classic Blue](docs/screenshots/editor-classic-blue.jpg)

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

## Configuration

The server reads its config from a `.env` file in the project root (loaded via `dotenv`, see
`server/index.js`). It's gitignored, so it's never committed — copy the template and fill it in:

```bash
cp .env.example .env
```

Then open `.env` and set:

| Variable | Required | Description |
|---|---|---|
| `OPENROUTER_API_KEY` | Yes | Your OpenRouter API key — get one at https://openrouter.ai/keys. Without it, `/api/repaint` returns a 503 and the app can't recolor anything. |
| `OPENROUTER_MODEL` | No | Any image-editing-capable model slug on OpenRouter. Defaults to `google/gemini-2.5-flash-image`. |
| `PORT` | No | Port the server listens on. Defaults to `3000`. |

## Running it

**With Docker Desktop** (recommended — see `Dockerfile` / `docker-compose.yml`):

```bash
docker compose up -d --build
```

Compose reads `.env` automatically via `env_file` in `docker-compose.yml`, so it must exist (with
`OPENROUTER_API_KEY` set) before you start the container. Re-run the same command after editing
`.env` or the source to rebuild and pick up changes.

**Without Docker**, straight on your machine:

```bash
npm install
npm start
```

Either way, open http://localhost:3000.
