(() => {
  'use strict';

  // Full RAL Classic (216 colors) and Pantone TCX-style (2310 colors) datasets,
  // pre-tagged with a hueGroup by server/scripts at build time — see public/data/*.json.
  // Loaded async below; empty until then.
  const PALETTES = { ral: [], pantone: [] };
  let palettesLoaded = false;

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
    els.swatchGrid.innerHTML = '<div class="swatch-grid-message">Failed to load color palettes.</div>';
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
  let currentCanvas = null; // latest AI-painted state — used for the "after" side and as the base for the next paint call
  let requestSeq = 0; // guards against out-of-order responses if paints are fired in quick succession
  let toastTimer = null;
  let searchDebounce = null;
  let lastGridSystem = null; // guards against rebuilding thousands of swatch nodes on every render()
  let lastGridQuery = null;
  let sample1Canvas = null;
  let sample2Canvas = null;

  // ---------- sample rooms ----------

  function makeSampleRoomCanvas(variant) {
    const w = 900, h = 620;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const palette = variant === 1
      ? { ceil: '#e9e6df', wall: '#d7cdb8', floor: '#8a6b4a', win: '#b9cdd6', door: '#e7e2d6', trim: '#f2efe7' }
      : { ceil: '#eceae4', wall: '#c9b79a', floor: '#6f5236', win: '#a9c2ce', door: '#dcd6c6', trim: '#f0ede4' };
    ctx.fillStyle = palette.ceil; ctx.fillRect(0, 0, w, 150);
    ctx.fillStyle = palette.wall; ctx.fillRect(0, 150, w, 350);
    ctx.fillStyle = palette.floor; ctx.fillRect(0, 500, w, 120);
    ctx.fillStyle = palette.trim; ctx.fillRect(0, 150, w, 8);
    if (variant === 1) {
      ctx.fillStyle = palette.win; ctx.fillRect(560, 220, 240, 190);
      ctx.strokeStyle = palette.trim; ctx.lineWidth = 8; ctx.strokeRect(560, 220, 240, 190);
      ctx.fillStyle = palette.door; ctx.fillRect(90, 260, 140, 240);
    } else {
      ctx.fillStyle = palette.win; ctx.fillRect(120, 210, 200, 210);
      ctx.strokeStyle = palette.trim; ctx.lineWidth = 8; ctx.strokeRect(120, 210, 200, 210);
      ctx.fillStyle = palette.door; ctx.fillRect(640, 250, 150, 250);
    }
    return c;
  }

  function drawThumb(container, srcCanvas) {
    const canvasEl = container.querySelector('canvas');
    canvasEl.width = 360; canvasEl.height = 240;
    canvasEl.getContext('2d').drawImage(srcCanvas, 0, 0, canvasEl.width, canvasEl.height);
  }

  sample1Canvas = makeSampleRoomCanvas(1);
  sample2Canvas = makeSampleRoomCanvas(2);
  drawThumb(els.sample1, sample1Canvas);
  drawThumb(els.sample2, sample2Canvas);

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
    els.toast.textContent = message;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 5000);
  }

  // The model isn't guaranteed to return the exact input resolution/aspect ratio. Drawing it
  // in with a plain drawImage(img, 0, 0, W, H) would non-uniformly stretch it to fit, warping
  // geometry (monitors, desks, etc). Instead scale uniformly to cover the target box and crop
  // any overflow, centered — same framing, no distortion, at the cost of a possibly slightly
  // tighter crop than the original.
  function drawCover(img, W, H) {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const scale = Math.max(W / img.width, H / img.height);
    const dw = img.width * scale, dh = img.height * scale;
    const dx = (W - dw) / 2, dy = (H - dh) / 2;
    canvas.getContext('2d').drawImage(img, dx, dy, dw, dh);
    return canvas;
  }

  // ---------- painting: every color pick sends the current image to an AI ----------
  // image-editing model, which repaints the chosen surface in place (no local
  // detection, masking, or recoloring — the model does the whole job).

  const REPAINT_TIMEOUT_MS = 100_000;

  async function repaintRemote(canvas, surface, color) {
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REPAINT_TIMEOUT_MS);
    try {
      const res = await fetch('/api/repaint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, surface, colorHex: color.hex, colorName: `${color.code} ${color.name}` }),
        signal: controller.signal
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Repaint request failed (${res.status})`);
      }
      const { image } = await res.json();
      return await loadImageElement(image);
    } finally {
      clearTimeout(timer);
    }
  }

  // A plain `fetch()` throws a generic TypeError ("Failed to fetch") for connection-level
  // failures — those are usually transient (e.g. Docker Desktop's network proxy dropping a
  // slow long-running request) rather than a real rejection from our server or the model, so
  // they're worth a couple of automatic retries. An AbortError from our own timeout is treated
  // the same way. Anything else (a proper error response, a bad image) fails immediately.
  function isRetryableNetworkError(err) {
    return err.name === 'AbortError' || err instanceof TypeError;
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode the returned image'));
      img.src = src;
    });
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
    if (state.processing) return; // avoid overlapping edits stepping on each other
    const surface = state.activeSurface;
    const seq = ++requestSeq;
    const surfaceLabel = surface === 'ceiling' ? 'ceiling' : 'walls';
    state.processing = true;
    els.processingLabel.textContent = `Painting ${surfaceLabel} with AI…`;
    render();

    const W = currentCanvas.width, H = currentCanvas.height;
    const maxAttempts = 3;

    try {
      let img;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          img = await repaintRemote(currentCanvas, surface, color);
          break;
        } catch (err) {
          const isLastAttempt = attempt === maxAttempts;
          if (!isRetryableNetworkError(err)) throw err;
          if (isLastAttempt) {
            throw err.name === 'AbortError'
              ? new Error('The request timed out. Please try again.')
              : new Error('Lost connection to the server. Please try again.');
          }
          els.processingLabel.textContent = `Painting ${surfaceLabel} with AI… (retrying, connection dropped)`;
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
      if (seq !== requestSeq) return; // a newer paint request superseded this one

      currentCanvas = drawCover(img, W, H);

      state.applied = { ...state.applied, [surface]: color };
      let history = state.history.filter((h) => h.hex !== color.hex);
      history = [{ ...color }, ...history].slice(0, 8);
      state.history = history;
      renderAfter();
    } catch (err) {
      if (seq !== requestSeq) return;
      console.error('AI repaint failed:', err.message);
      showToast(`Couldn't paint ${surfaceLabel}: ${err.message}`);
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
      const label = state.activeSurface === 'walls' ? 'Walls' : 'Ceiling';
      els.activeColorLabel.textContent = `${label} · ${activeColor.code} ${activeColor.name}`;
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
      els.swatchGrid.innerHTML = '<div class="swatch-grid-message">Loading colors…</div>';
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
      pill.textContent = `${group} · ${byGroup.get(group).length}`;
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
      title.textContent = `${group} · ${byGroup.get(group).length}`;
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
      els.swatchGrid.innerHTML = '<div class="swatch-grid-message">No colors match your search.</div>';
    }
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
    const c = document.createElement('canvas'); c.width = sample1Canvas.width; c.height = sample1Canvas.height;
    c.getContext('2d').drawImage(sample1Canvas, 0, 0);
    loadImage(c);
  });
  els.sample2.addEventListener('click', () => {
    const c = document.createElement('canvas'); c.width = sample2Canvas.width; c.height = sample2Canvas.height;
    c.getContext('2d').drawImage(sample2Canvas, 0, 0);
    loadImage(c);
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
    origCanvas = null; currentCanvas = null;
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
  els.btnExport.addEventListener('click', () => {
    const url = els.canvasAfter.toDataURL('image/png');
    const a = document.createElement('a'); a.href = url; a.download = 'repaint.png';
    document.body.appendChild(a); a.click(); a.remove();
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

  render();
})();
