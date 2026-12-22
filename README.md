# REPAINT — Paint visualizer

Upload a room photo (or pick a sample), pick a Pantone or RAL swatch, and see it on the walls or
ceiling, with the photo's original lighting, shadows, and texture. Everything runs in the browser:
a small segmentation model finds the surfaces and plain pixel math recolors them. The photo is never
uploaded, and there is no API key and no per-image cost.

## Screenshots

Landing page, with the two bundled sample rooms:

![Landing page — upload a photo or pick a sample](docs/screenshots/landing.jpg)

Sample room A, walls repainted RAL 6018 Yellow Green:

![Wall repainted RAL 6018 Yellow Green](docs/screenshots/editor-sage-green.jpg)

Sample room B, walls repainted Pantone 19-4052 Classic Blue (found via the palette search):

![Wall repainted Pantone 19-4052 Classic Blue](docs/screenshots/editor-classic-blue.jpg)

## How it works

1. When a photo is loaded, a Web Worker (`public/segment-worker.js`) runs PP-MobileSeg-Base through
   ONNX Runtime Web (WebAssembly). The model labels each area with one of the 150 ADE20K classes;
   the app uses `wall` and `ceiling`.
2. The model works at 512×512, so its borders are coarse. Only the areas it is sure about are kept,
   and a watershed grows them until they meet on the real edges in the full-size photo.
3. Picking a swatch recolors the masked pixels (`public/recolor.js`): each pixel's brightness
   relative to the surface's typical brightness is applied to the new color, in linear light.
4. Wall and ceiling colors are always painted onto the untouched original, so they combine freely
   and trying many colors never degrades the photo.

Two large files are downloaded from public hosts as soon as the page opens, then kept in the browser's
Cache Storage for later visits:

| File | Source | Download |
|---|---|---|
| Model | Hugging Face | 24 MB |
| ONNX Runtime WebAssembly binary | jsDelivr, with unpkg as a fallback | about 3 MB compressed (15 MB unpacked) |

Both are pinned to an exact version and verified by SHA-256. These hosts see the visitor's IP address,
as with any download, but never the photo. If they are unreachable on a first visit, the app can't paint.
The runtime's small JavaScript loader is served with the app, because imported scripts can't be verified
by hash in a worker. When upgrading it, update the URLs, size, and hash in `public/segment-worker.js` too.

Each photo is analyzed once (about a second on a recent laptop); after that, colors apply instantly.

### Limitations

- White-on-white scenes are the hardest: white cabinets, door frames, or crown molding next to a
  white wall can be partly painted, or a sliver of wall can be missed.
- All walls are painted together; there is no way to pick a single wall or correct the mask by hand.

### Third-party files

- [PP-MobileSeg-Base](https://huggingface.co/srom5/pp-mobileseg-base-ade20k-onnx), Apache-2.0,
  originally from [PaddleSeg](https://github.com/PaddlePaddle/PaddleSeg); not stored in this repository
- `public/vendor/onnxruntime/`: JavaScript loader of onnxruntime-web 1.31.1, MIT

## Color data

`public/data/ral-colors.json` and `public/data/pantone-colors.json` hold the full RAL Classic
(216 colors) and a Pantone-inspired (2,310 colors) dataset, each pre-tagged with a `hueGroup`
(Neutrals/Reds/Oranges/Yellows/Greens/Teals/Blues/Purples/Pinks) computed from HSL hue at build
time. The client fetches both on load and groups the swatch grid by hue, with quick-jump pills and
a name/code search. These are approximate, unofficial hex mappings sourced from public open-data
repositories, not the official Pantone/RAL color references.

## Running it

The server only serves the static files in `public/`, so any static host works too (at the domain root). There is
nothing to configure; `PORT` optionally changes the port (default `3000`).

**With Docker Desktop**:

```bash
docker compose up -d --build
```

**Without Docker**:

```bash
npm install
npm start
```

Either way, open http://localhost:3000. For other hosts, serve the app over HTTP(S); opening
`index.html` as a file doesn't work, because browsers block module workers there.
