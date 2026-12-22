# REPAINT — Paint visualizer

Upload a room photo (or pick a sample), pick a Pantone or RAL swatch, and see it on the walls or
ceiling, with the photo's original lighting, shadows, and texture. Everything runs in the browser:
a segmentation model finds the surfaces and plain pixel math recolors them. The photo is never
uploaded, and there is no API key and no per-image cost.

## Screenshots

Landing page, with the two bundled sample rooms:

![Landing page — upload a photo or pick a sample](docs/screenshots/landing.jpg)

Sample room A, walls repainted RAL 6018 Yellow Green:

![Wall repainted RAL 6018 Yellow Green](docs/screenshots/editor-sage-green.jpg)

Sample room B, walls repainted Pantone 19-4052 Classic Blue (found via the palette search):

![Wall repainted Pantone 19-4052 Classic Blue](docs/screenshots/editor-classic-blue.jpg)

## How it works

1. When a photo is loaded, a Web Worker (`public/segment-worker.js`) runs EoMT-L, a vision
   transformer with 316 million parameters, through ONNX Runtime Web, on the GPU (WebGPU) where
   available and on the CPU otherwise. It tells apart 150 kinds of surfaces and objects from the
   ADE20K dataset; the app uses `wall` and `ceiling`. It looks at the photo at three
   magnifications, about nine times in total (three on the CPU), and the results are averaged.
2. The model's borders are coarse. Only the areas it is sure about are kept, and a watershed grows
   them until they meet on the edges in the photo. Where there is no clear edge, as with white trim
   on a white wall, the border is straightened along the faintest line that can be found (a minimum
   cut).
3. Picking a swatch recolors the masked pixels (`public/recolor.js`): each pixel's brightness
   relative to the surface's typical brightness is applied to the new color, in linear light.
4. Wall and ceiling colors are always painted onto the untouched original, so they combine freely
   and trying many colors never degrades the photo.

The large files are downloaded from public hosts as soon as the page opens, behind a dialog with a
progress bar, then kept in the browser's Cache Storage for later visits:

| File | Source | Download |
|---|---|---|
| Model weights, in four parts | `weights/` in this repository, through raw.githubusercontent.com | 192 MB |
| ONNX Runtime WebAssembly binary | jsDelivr, with unpkg as a fallback | about 6 MB compressed (29 MB unpacked) |

All are pinned to an exact version and verified by SHA-256. These hosts see the visitor's IP address,
as with any download, but never the photo. If they are unreachable on a first visit, the app can't paint.
The runtime's small JavaScript loader is served with the app, because imported scripts can't be verified
by hash in a worker. When upgrading it, update the URLs, size, and hash in `public/segment-worker.js` too.

`scripts/build-model.py` makes the weights and the graph in `public/models/` from the published
1.27 GB model: it stores the weights in 4 bits, writes a few operations in a form that is fast on
WebGPU, and drops all outputs but the two surfaces. On 14 test photos 98.6-99.8% of the pixels
get the same label as with the original.

Each photo is analyzed once: about 15 seconds on an Apple M1 Pro GPU, and two to three minutes
without WebGPU. After that, colors apply instantly. The model needs roughly 1-2 GB of memory, so
older phones may not be able to run it.

### Limitations

- White-on-white scenes are the hardest: white cabinets, door frames, or crown molding next to a
  white wall can be partly painted, or a sliver of wall can be missed.
- All walls are painted together; there is no way to pick a single wall or correct the mask by hand.

### Third-party files

- `weights/` and `public/models/`: derived from
  [EoMT-L 640 for ADE20K](https://huggingface.co/tue-mps/ade20k_panoptic_eomt_large_640) by the Mobile
  Perception Systems Lab at TU/e, MIT, built on [DINOv2](https://github.com/facebookresearch/dinov2),
  Apache-2.0 (see the licenses in `public/models/`)
- `public/vendor/onnxruntime/`: JavaScript loader of onnxruntime-web 1.31.1, MIT

## Languages

The interface is available in English, German, Spanish, Polish, Simplified Chinese, Italian, and
Japanese. It starts in the first of the browser's preferred languages that is on this list (regional
variants count, so `de-AT` gets German), or else in English. Traditional Chinese (`zh-TW`, `zh-HK`) is
not on the list, so it doesn't get Simplified Chinese. The language menu in the header, repeated in the
download dialog, changes the language at any time without reloading. The choice is remembered in the
browser's local storage.

- `public/translations.js` holds all texts. Color names and codes are data and are not translated.
- `public/i18n.js` picks the language and formats numbers and percentages. Fixed texts are marked in
  `public/index.html` with `data-i18n` attributes; `public/app.js` gets the others with `t(key)`.
- `public/language-menu.js` is the menu, with flags from `public/images/flags/`.

To add a language, for example French (`fr`):

1. Copy the `en` block in `public/translations.js`, name it `fr`, and translate the values. Keep the keys
   and the `{placeholders}`.
2. Add `{ code: 'fr', name: 'Français' }` to `LANGUAGES` in `public/i18n.js`.
3. Add the flag as `public/images/flags/fr.svg`, in 3:2 proportions.
4. If the script isn't Latin, name fonts for it in `public/styles.css`, as for `:lang(ja)`.
5. Check the header and buttons on a phone-sized screen.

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
