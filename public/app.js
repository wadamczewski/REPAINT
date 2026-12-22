import { formatNumber, formatPercent, onLanguageChange, t, translatePage } from './i18n.js';
import { createLanguageMenu } from './language-menu.js';
import { coverage, paintSurface } from './recolor.js';

(() => {
  'use strict';

  // Full RAL Classic (216 colors) and Pantone TCX-style (2310 colors) datasets,
  // pre-tagged with a hueGroup by server/scripts at build time — see public/data/*.json.
  // Loaded async below; empty until then.
  const PALETTES = { ral: [], pantone: [] };
  let palettesLoaded = false;
  let palettesFailed = false;

  const HUE_ORDER = ['Neutrals', 'Reds', 'Oranges', 'Yellows', 'Greens', 'Teals', 'Blues', 'Purples', 'Pinks'];

  Promise.all([
    fetch('/data/ral-colors.json').then((r) => r.json()),
    fetch('/data/pantone-colors.json').then((r) => r.json())
  ]).then(([ral, pantone]) => {
    PALETTES.ral = ral;
    PALETTES.pantone = pantone;
    palettesLoaded = true;
    lastGridSystem = null; // force the swatch grid to rebuild now that data is in
    lastGridQuery = null;
    render();
  }).catch((err) => {
    console.error('Failed to load color palettes:', err);
    palettesFailed = true;
    lastGridSystem = null;
    render();
  });

  const els = {
    editorActions: document.getElementById('editor-actions'),
    btnNewPhoto: document.getElementById('btn-new-photo'),
    btnResetColors: document.getElementById('btn-reset-colors'),
    btnExport: document.getElementById('btn-export'),
    viewEmpty: document.getElementById('view-empty'),
    viewEditor: document.getElementById('view-editor'),
    dropzone: document.getElementById('dropzone'),
    fileInput: document.getElementById('file-input'),
    sample1: document.getElementById('sample-1'),
    sample2: document.getElementById('sample-2'),
    stageWrap: document.getElementById('stage-wrap'),
    canvasAfter: document.getElementById('canvas-after'),
    canvasBefore: document.getElementById('canvas-before'),
    divider: document.getElementById('divider'),
    handle: document.getElementById('handle'),
    activeColorBadge: document.getElementById('active-color-badge'),
    activeColorDot: document.getElementById('active-color-dot'),
    activeColorLabel: document.getElementById('active-color-label'),
    processingOverlay: document.getElementById('processing-overlay'),
    processingLabel: document.getElementById('processing-label'),
    toast: document.getElementById('toast'),
    downloadDialog: document.getElementById('download-dialog'),
    downloadTitle: document.getElementById('download-title'),
    downloadText: document.getElementById('download-text'),
    downloadProgress: document.getElementById('download-progress'),
    downloadPercent: document.getElementById('download-percent'),
    btnRetryDownload: document.getElementById('btn-retry-download'),
    exportDialog: document.getElementById('export-dialog'),
    exportSupport: document.getElementById('export-support'),
    segPalette: document.getElementById('seg-palette'),
    segSurface: document.getElementById('seg-surface'),
    wallsIndicator: document.getElementById('walls-indicator'),
    ceilingIndicator: document.getElementById('ceiling-indicator'),
    swatchSearch: document.getElementById('swatch-search'),
    hueNav: document.getElementById('hue-nav'),
    swatchGrid: document.getElementById('swatch-grid'),
    historyBlock: document.getElementById('history-block'),
    historyRow: document.getElementById('history-row')
  };

  const state = {
    hasImage: false,
    processing: false,
    paletteSystem: 'ral',
    activeSurface: 'walls',
    applied: { walls: null, ceiling: null },
    history: [],
    sliderPct: 50,
    isDragging: false,
    swatchQuery: ''
  };

  let origCanvas = null; // pristine, never modified — used for the "before" side
  let currentCanvas = null; // origCanvas with state.applied painted on — the "after" side
  let requestSeq = 0; // invalidates a paint that is still waiting for the masks when the photo or colors are reset
  let toastTimer = null;
  let toastMessage = null; // returns the text of the toast on screen, in the current language
  let searchDebounce = null;
  let lastGridSystem = null; // guards against rebuilding thousands of swatch nodes on every render()
  let lastGridQuery = null;
  let sample1Canvas = null;
  let sample2Canvas = null;

  // ---------- sample rooms ----------

  function loadImageElementFromUrl(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Could not load ${src}`));
      img.src = src;
    });
  }

  function drawThumb(container, img) {
    const canvasEl = container.querySelector('canvas');
    canvasEl.width = 360; canvasEl.height = 240;
    const cover = drawCover(img, canvasEl.width, canvasEl.height);
    canvasEl.getContext('2d').drawImage(cover, 0, 0);
  }

  async function loadSampleRoom(url, container) {
    const img = await loadImageElementFromUrl(url);
    const canvas = prepareOrigCanvasFromImage(img);
    drawThumb(container, img);
    return canvas;
  }

  Promise.all([
    loadSampleRoom('/images/sample-room-a.jpg', els.sample1),
    loadSampleRoom('/images/sample-room-b.jpg', els.sample2)
  ]).then(([a, b]) => {
    sample1Canvas = a;
    sample2Canvas = b;
  }).catch((err) => console.error('Failed to load sample rooms:', err.message));

  // ---------- image loading ----------

  function prepareOrigCanvasFromImage(img) {
    const maxW = 1400;
    const scale = Math.min(1, maxW / img.naturalWidth);
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return c;
  }

  function readFile(f) {
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => loadImage(prepareOrigCanvasFromImage(img));
      img.src = ev.target.result;
    };
    reader.readAsDataURL(f);
  }

  function loadImage(canvas) {
    origCanvas = canvas;
    currentCanvas = cloneCanvas(canvas);
    state.hasImage = true;
    state.processing = false;
    state.applied = { walls: null, ceiling: null };
    state.history = [];
    analyze(); // start right away, so the masks are usually ready by the first color pick
    render();
    renderAfter();
    renderBefore();
  }

  function cloneCanvas(src) {
    const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  function showToast(message) {
    toastMessage = message;
    els.toast.textContent = message();
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.add('hidden');
      toastMessage = null;
    }, 5000);
  }

  function drawCover(img, W, H) {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const scale = Math.max(W / img.width, H / img.height);
    const dw = img.width * scale, dh = img.height * scale;
    const dx = (W - dw) / 2, dy = (H - dh) / 2;
    canvas.getContext('2d').drawImage(img, dx, dy, dw, dh);
    return canvas;
  }

  // ---------- wall/ceiling detection: a segmentation model running in a Worker ----------
  // The photo never leaves the browser. Each photo is analyzed once; after that every
  // color pick is plain pixel math (see recolor.js).

  const MODEL_INPUT_SIZE = 640;
  const MIN_COVERAGE = 0.003; // below this share of the photo, treat the surface as not visible

  let worker = null;
  let analysisSeq = 0;
  let analysis = null; // { id, promise, masks, resolve, reject } for the current photo

  function getWorker() {
    if (worker) return worker;
    const w = new Worker(new URL('./segment-worker.js', import.meta.url), { type: 'module' });
    // After any failure the worker is discarded, so the next attempt reloads everything cleanly.
    const fail = (error) => {
      if (worker !== w) return;
      w.terminate();
      worker = null;
      downloading = false;
      const failed = analysis;
      analysis = null;
      failed?.reject(error);
    };
    w.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        showDownload(data.loaded, data.total);
      } else if (data.type === 'load-error') {
        const error = workerError(data, 'start');
        console.error('Loading the model failed:', error.message);
        fail(error);
        showDownloadError(error);
      } else if (analysis && data.id === analysis.id) { // otherwise it's about a photo already replaced
        if (data.type === 'step') {
          analysis.progress = data.step / data.steps;
          updateProcessingLabel();
        } else if (data.type === 'error') {
          fail(workerError(data, 'processing'));
        } else {
          analysis.masks = { walls: data.walls, ceiling: data.ceiling };
          analysis.resolve(analysis.masks);
        }
      }
    };
    w.onerror = (e) => {
      e.preventDefault();
      fail(workerError({ message: e.message || 'The detection model could not be started' }, 'start'));
    };
    worker = w;
    return w;
  }

  // `message` is English and technical, for the console. What the visitor reads depends on
  // `reason` (a key under "error." in translations.js) and its `params`.
  function workerError({ message, reason, params }, otherReason) {
    return Object.assign(new Error(message), { reason: reason ?? otherReason, params });
  }

  function describeError(err) {
    return t(`error.${err.reason ?? 'processing'}`, err.params);
  }

  function updateProcessingLabel() {
    const progress = analysis?.progress;
    els.processingLabel.textContent = t(`finding.${state.activeSurface}`) + (progress ? ` ${formatPercent(progress)}` : '');
  }

  // ---------- download dialog ----------

  let downloading = false;
  let downloadShare = 0;
  let downloadError = null;

  function openDownloadDialog() {
    if (!els.downloadDialog.open) els.downloadDialog.showModal();
  }

  function showDownload(loaded, total) {
    if (!downloading) {
      downloading = true;
      downloadError = null;
      renderDownloadTexts();
      els.downloadProgress.classList.remove('hidden');
      els.btnRetryDownload.classList.add('hidden');
      openDownloadDialog();
    }
    downloadShare = loaded / total;
    els.downloadProgress.value = downloadShare;
    renderDownloadPercent();
    if (loaded >= total) {
      downloading = false;
      els.downloadDialog.close();
    }
  }

  function renderDownloadTexts() {
    els.downloadTitle.textContent = t(downloadError ? 'download.failed' : 'download.title');
    els.downloadText.textContent = downloadError
      ? t('download.failedText', { reason: describeError(downloadError) })
      : t('download.text');
  }

  function renderDownloadPercent() {
    els.downloadPercent.textContent = downloadError ? '' : formatPercent(Math.floor(downloadShare * 100) / 100);
  }

  function showDownloadError(error) {
    downloading = false;
    downloadError = error;
    renderDownloadTexts();
    renderDownloadPercent();
    els.downloadProgress.classList.add('hidden');
    els.btnRetryDownload.classList.remove('hidden');
    openDownloadDialog();
  }

  function getPixels(canvas) {
    return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  }

  // Squares of the photo for the model, whose input is a square too: the whole photo (padded),
  // then overlapping parts as high (or wide) as the photo, then smaller ones for detail.
  function viewsOf(canvas) {
    const W = canvas.width, H = canvas.height;
    const starts = (length, side) => {
      const count = Math.max(1, Math.ceil((length - side) / (side * 0.75)) + 1);
      return Array.from({ length: count }, (_, i) => Math.round(i * (length - side) / Math.max(1, count - 1)));
    };
    const views = [{ level: 0, x: 0, y: 0, side: Math.max(W, H) }];
    [Math.min(W, H), Math.round(Math.min(W, H) / 1.6)].forEach((side, i) => {
      for (const y of starts(H, side)) for (const x of starts(W, side)) views.push({ level: i + 1, x, y, side });
    });
    const small = document.createElement('canvas');
    small.width = MODEL_INPUT_SIZE; small.height = MODEL_INPUT_SIZE;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    for (const v of views) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
      const scale = MODEL_INPUT_SIZE / v.side;
      const w = Math.min(v.side, W - v.x), h = Math.min(v.side, H - v.y);
      ctx.drawImage(canvas, v.x, v.y, w, h, 0, 0, w * scale, h * scale);
      v.pixels = getPixels(small).data.buffer;
    }
    return views;
  }

  function analyze() {
    const current = { id: ++analysisSeq, masks: null, progress: 0 };
    current.promise = new Promise((resolve, reject) => { current.resolve = resolve; current.reject = reject; });
    current.promise.catch((err) => console.error('Wall detection failed:', err.message));
    analysis = current;

    const guide = getPixels(origCanvas).data.buffer;
    const views = viewsOf(origCanvas);
    getWorker().postMessage(
      { id: current.id, width: origCanvas.width, height: origCanvas.height, guide, views },
      [guide, ...views.map((v) => v.pixels)]
    );
    return current;
  }

  // Always repaints from the untouched original, so trying many colors never degrades the photo.
  function composite(applied, masks) {
    const src = getPixels(origCanvas);
    const out = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
    for (const surface of ['walls', 'ceiling']) {
      if (applied[surface]) paintSurface(src.data, out.data, masks[surface], applied[surface].hex);
    }
    currentCanvas.getContext('2d').putImageData(out, 0, 0);
  }

  function renderAfter() {
    if (!currentCanvas) return;
    const W = currentCanvas.width, H = currentCanvas.height;
    els.canvasAfter.width = W; els.canvasAfter.height = H;
    els.canvasAfter.getContext('2d').drawImage(currentCanvas, 0, 0);
  }

  function renderBefore() {
    if (!origCanvas) return;
    els.canvasBefore.width = origCanvas.width; els.canvasBefore.height = origCanvas.height;
    els.canvasBefore.getContext('2d').drawImage(origCanvas, 0, 0);
  }

  async function applyColor(color) {
    if (state.processing) return; // still waiting for the masks from an earlier pick
    const surface = state.activeSurface;
    const seq = ++requestSeq;

    try {
      const job = analysis || analyze(); // a failed analysis is retried on the next pick
      let masks = job.masks;
      if (!masks) {
        state.processing = true;
        if (downloading) openDownloadDialog(); // it may have been dismissed with Escape
        updateProcessingLabel();
        render();
        masks = await job.promise;
        if (seq !== requestSeq) return; // photo or colors were reset in the meantime
      }

      if (coverage(masks[surface]) < MIN_COVERAGE) {
        showToast(() => t(`notFound.${surface}`));
        return;
      }

      const applied = { ...state.applied, [surface]: color };
      composite(applied, masks);
      state.applied = applied;
      state.history = [{ ...color }, ...state.history.filter((h) => h.hex !== color.hex)].slice(0, 8);
      renderAfter();
    } catch (err) {
      if (seq !== requestSeq) return;
      console.error('Repaint failed:', err.message);
      showToast(() => t(`paintFailed.${surface}`, { reason: describeError(err) }));
    } finally {
      if (seq === requestSeq) {
        state.processing = false;
        render();
      }
    }
  }

  // ---------- render (DOM sync) ----------

  function render() {
    els.editorActions.classList.toggle('hidden', !state.hasImage);
    els.viewEmpty.classList.toggle('hidden', state.hasImage);
    els.viewEditor.classList.toggle('hidden', !state.hasImage);
    els.processingOverlay.classList.toggle('visible', state.processing);

    const applied = state.applied;
    els.wallsIndicator.style.background = applied.walls ? applied.walls.hex : 'transparent';
    els.ceilingIndicator.style.background = applied.ceiling ? applied.ceiling.hex : 'transparent';

    const activeColor = applied[state.activeSurface];
    els.activeColorBadge.classList.toggle('hidden', !activeColor);
    if (activeColor) {
      els.activeColorDot.style.background = activeColor.hex;
      els.activeColorLabel.textContent = `${t(state.activeSurface)} · ${activeColor.code} ${activeColor.name}`;
    }

    renderSwatchGrid();
    renderHistory();
    renderSlider();
  }

  function hueSectionId(group) {
    return `hue-${group.toLowerCase()}`;
  }

  // Rebuilding the full grid is expensive with 2000+ swatches, so it only
  // happens when the palette system or search query actually changed; every
  // other render() (e.g. toggling walls/ceiling, starting/finishing a paint)
  // just flips the existing buttons' disabled state instead of rebuilding.
  function renderSwatchGrid() {
    if (!state.hasImage) return;

    const rebuildNeeded = state.paletteSystem !== lastGridSystem || state.swatchQuery !== lastGridQuery;
    if (!rebuildNeeded) {
      for (const btn of els.swatchGrid.querySelectorAll('.swatch')) btn.disabled = state.processing;
      return;
    }
    lastGridSystem = state.paletteSystem;
    lastGridQuery = state.swatchQuery;

    els.swatchGrid.innerHTML = '';
    if (!palettesLoaded) {
      showGridMessage(palettesFailed ? 'colors.failed' : 'colors.loading');
      els.hueNav.innerHTML = '';
      return;
    }

    const palette = PALETTES[state.paletteSystem];
    const query = state.swatchQuery.trim().toLowerCase();
    const filtered = query
      ? palette.filter((c) => c.code.toLowerCase().includes(query) || c.name.toLowerCase().includes(query))
      : palette;

    const byGroup = new Map();
    for (const item of filtered) {
      if (!byGroup.has(item.hueGroup)) byGroup.set(item.hueGroup, []);
      byGroup.get(item.hueGroup).push(item);
    }

    const presentGroups = HUE_ORDER.filter((g) => byGroup.has(g));
    els.hueNav.innerHTML = '';
    for (const group of presentGroups) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'hue-pill';
      setHueLabel(pill, group, byGroup.get(group).length);
      pill.addEventListener('click', () => {
        document.getElementById(hueSectionId(group))?.scrollIntoView({ behavior: 'instant', block: 'start' });
      });
      els.hueNav.appendChild(pill);
    }

    for (const group of presentGroups) {
      const section = document.createElement('div');
      section.className = 'swatch-section';
      section.id = hueSectionId(group);

      const title = document.createElement('div');
      title.className = 'swatch-section-title';
      setHueLabel(title, group, byGroup.get(group).length);
      section.appendChild(title);

      const grid = document.createElement('div');
      grid.className = 'swatch-section-grid';
      for (const item of byGroup.get(group)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'swatch';
        btn.disabled = state.processing;
        btn.innerHTML = `
          <div class="swatch-chip" style="background:${item.hex}"></div>
          <div class="swatch-code">${item.code}</div>
          <div class="swatch-name">${item.name}</div>
        `;
        btn.addEventListener('click', () => applyColor(item));
        grid.appendChild(btn);
      }
      section.appendChild(grid);
      els.swatchGrid.appendChild(section);
    }

    if (!presentGroups.length) {
      showGridMessage('colors.noMatch');
    }
  }

  function showGridMessage(key) {
    els.swatchGrid.innerHTML = '<div class="swatch-grid-message"></div>';
    els.swatchGrid.firstChild.dataset.i18n = key;
    els.swatchGrid.firstChild.textContent = t(key);
  }

  function setHueLabel(el, group, count) {
    el.dataset.hue = group;
    el.dataset.count = count;
    el.textContent = `${t(`hue.${group}`)} · ${formatNumber(count)}`;
  }

  function renderHistory() {
    els.historyBlock.classList.toggle('hidden', state.history.length === 0);
    els.historyRow.innerHTML = '';
    for (const h of state.history) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'history-swatch';
      btn.disabled = state.processing;
      btn.style.background = h.hex;
      btn.title = `${h.code} ${h.name}`;
      btn.addEventListener('click', () => applyColor(h));
      els.historyRow.appendChild(btn);
    }
  }

  function renderSlider() {
    els.canvasBefore.style.clipPath = `inset(0 ${100 - state.sliderPct}% 0 0)`;
    els.divider.style.left = `${state.sliderPct}%`;
    els.handle.style.left = `${state.sliderPct}%`;
    els.stageWrap.classList.toggle('dragging', state.isDragging);
  }

  // ---------- events ----------

  els.dropzone.addEventListener('click', () => els.fileInput.click());
  els.dropzone.addEventListener('dragover', (e) => { e.preventDefault(); els.dropzone.classList.add('drag-over'); });
  els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('drag-over'));
  els.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('drag-over');
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readFile(f);
  });
  els.fileInput.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) readFile(f);
    e.target.value = '';
  });

  els.sample1.addEventListener('click', () => {
    if (!sample1Canvas) return; // still loading
    loadImage(cloneCanvas(sample1Canvas));
  });
  els.sample2.addEventListener('click', () => {
    if (!sample2Canvas) return; // still loading
    loadImage(cloneCanvas(sample2Canvas));
  });

  els.segPalette.addEventListener('change', (e) => {
    state.paletteSystem = e.target.value;
    render();
  });
  els.segSurface.addEventListener('change', (e) => {
    state.activeSurface = e.target.value;
    render();
  });
  els.swatchSearch.addEventListener('input', (e) => {
    const value = e.target.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.swatchQuery = value;
      render();
    }, 150);
  });

  els.btnNewPhoto.addEventListener('click', () => {
    requestSeq++; // cancel any in-flight paint
    origCanvas = null; currentCanvas = null; analysis = null;
    state.hasImage = false;
    state.processing = false;
    state.applied = { walls: null, ceiling: null };
    state.history = [];
    state.sliderPct = 50;
    render();
  });
  els.btnResetColors.addEventListener('click', () => {
    requestSeq++; // cancel any in-flight paint
    currentCanvas = cloneCanvas(origCanvas);
    state.processing = false;
    state.applied = { walls: null, ceiling: null };
    render();
    renderAfter();
  });
  els.btnRetryDownload.addEventListener('click', () => {
    els.downloadDialog.close();
    if (origCanvas) analyze(); else getWorker();
  });
  els.btnExport.addEventListener('click', () => {
    const url = els.canvasAfter.toDataURL('image/png');
    const a = document.createElement('a'); a.href = url; a.download = 'repaint.png';
    document.body.appendChild(a); a.click(); a.remove();
    els.exportDialog.showModal();
  });
  els.exportSupport.addEventListener('click', () => els.exportDialog.close());
  els.exportDialog.addEventListener('click', (e) => { // a click on the backdrop, not on the padding
    const r = els.exportDialog.getBoundingClientRect();
    const isInside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (e.target === els.exportDialog && !isInside) els.exportDialog.close();
  });

  function updateSliderFromClientX(clientX) {
    const rect = els.stageWrap.getBoundingClientRect();
    let pct = ((clientX - rect.left) / rect.width) * 100;
    pct = Math.max(0, Math.min(100, pct));
    state.sliderPct = pct;
    renderSlider();
  }
  els.stageWrap.addEventListener('pointerdown', (e) => {
    state.isDragging = true;
    updateSliderFromClientX(e.clientX);
  });
  els.stageWrap.addEventListener('pointermove', (e) => {
    if (state.isDragging) updateSliderFromClientX(e.clientX);
  });
  window.addEventListener('pointerup', () => {
    if (state.isDragging) { state.isDragging = false; renderSlider(); }
  });

  // ---------- language ----------
  // Only texts change: the photo, colors, download, and analysis carry on untouched.

  onLanguageChange(() => { // the fixed texts are already translated by now
    updateProcessingLabel();
    renderDownloadTexts();
    if (downloading) renderDownloadPercent();
    if (toastMessage) els.toast.textContent = toastMessage();
    for (const el of document.querySelectorAll('[data-hue]')) setHueLabel(el, el.dataset.hue, Number(el.dataset.count));
    render();
  });

  translatePage();
  createLanguageMenu(document.getElementById('language-menu'));
  createLanguageMenu(document.getElementById('download-language-menu'));
  render();
  getWorker(); // start downloading the model right away, before a photo is chosen
})();
