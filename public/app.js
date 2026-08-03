(() => {
  'use strict';

  const PALETTES = {
    ral: [
      { code: 'RAL 9010', name: 'Pure White', hex: '#F0EEE4' },
      { code: 'RAL 9016', name: 'Traffic White', hex: '#F1F0EA' },
      { code: 'RAL 9001', name: 'Cream', hex: '#E9E5CE' },
      { code: 'RAL 1013', name: 'Oyster White', hex: '#E3D9C6' },
      { code: 'RAL 7047', name: 'Telegrey 4', hex: '#CFD0CF' },
      { code: 'RAL 7035', name: 'Light Grey', hex: '#D7D7D7' },
      { code: 'RAL 7040', name: 'Window Grey', hex: '#9DA3A6' },
      { code: 'RAL 7016', name: 'Anthracite Grey', hex: '#383E42' },
      { code: 'RAL 9005', name: 'Jet Black', hex: '#0A0A0A' },
      { code: 'RAL 5014', name: 'Pigeon Blue', hex: '#6C7C98' },
      { code: 'RAL 5013', name: 'Cobalt Blue', hex: '#1E3160' },
      { code: 'RAL 6021', name: 'Pale Green', hex: '#89AC76' },
      { code: 'RAL 6019', name: 'Pastel Green', hex: '#B7D9B1' },
      { code: 'RAL 1015', name: 'Light Ivory', hex: '#E6D2B5' },
      { code: 'RAL 8025', name: 'Pale Brown', hex: '#967969' },
      { code: 'RAL 3020', name: 'Traffic Red', hex: '#C1121C' },
      { code: 'RAL 4009', name: 'Pastel Violet', hex: '#8C7F8E' },
      { code: 'RAL 2001', name: 'Red Orange', hex: '#BE4E20' }
    ],
    pantone: [
      { code: '11-0601', name: 'Bright White', hex: '#F5F4F0' },
      { code: '11-0602', name: 'Vanilla Ice', hex: '#EDE6D6' },
      { code: '13-0908', name: 'Marzipan', hex: '#E6D2B0' },
      { code: '14-1107', name: 'Fawn', hex: '#C7AE94' },
      { code: '16-1332', name: 'Nutria', hex: '#9C8168' },
      { code: '19-3906', name: 'Excalibur', hex: '#6E6E6E' },
      { code: '17-4405', name: 'Monument', hex: '#7C858A' },
      { code: '19-4008', name: 'Ebony', hex: '#2C2C2E' },
      { code: '19-4052', name: 'Classic Blue', hex: '#2E4374' },
      { code: '15-4020', name: 'Little Boy Blue', hex: '#7FA8C9' },
      { code: '16-5804', name: 'Frosty Green', hex: '#A8B5A2' },
      { code: '15-6316', name: 'Basil', hex: '#6E8B5C' },
      { code: '13-0917', name: 'Buff', hex: '#DCC49A' },
      { code: '18-1550', name: 'Fiesta', hex: '#C6432A' },
      { code: '17-1462', name: 'Autumn Glaze', hex: '#B85C38' },
      { code: '18-3838', name: 'Ultra Violet', hex: '#5F4B8B' },
      { code: '12-0620', name: 'Pale Banana', hex: '#E8D9A0' },
      { code: '19-1664', name: 'True Red', hex: '#B22234' }
    ]
  };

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
    isDragging: false
  };

  let origCanvas = null; // pristine, never modified — used for the "before" side
  let currentCanvas = null; // latest AI-painted state — used for the "after" side and as the base for the next paint call
  let requestSeq = 0; // guards against out-of-order responses if paints are fired in quick succession
  let toastTimer = null;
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

  // ---------- painting: every color pick sends the current image to an AI ----------
  // image-editing model, which repaints the chosen surface in place (no local
  // detection, masking, or recoloring — the model does the whole job).

  async function repaintRemote(canvas, surface, color) {
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const res = await fetch('/api/repaint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: dataUrl, surface, colorHex: color.hex, colorName: `${color.code} ${color.name}` })
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Repaint request failed (${res.status})`);
    }
    const { image } = await res.json();
    return loadImageElement(image);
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

    try {
      const W = currentCanvas.width, H = currentCanvas.height;
      const img = await repaintRemote(currentCanvas, surface, color);
      if (seq !== requestSeq) return; // a newer paint request superseded this one

      const next = document.createElement('canvas'); next.width = W; next.height = H;
      next.getContext('2d').drawImage(img, 0, 0, W, H);
      currentCanvas = next;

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

    els.swatchGrid.classList.toggle('busy', state.processing);
    els.historyRow.classList.toggle('busy', state.processing);

    renderSwatchGrid();
    renderHistory();
    renderSlider();
  }

  function renderSwatchGrid() {
    const palette = PALETTES[state.paletteSystem];
    els.swatchGrid.innerHTML = '';
    for (const item of palette) {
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
      els.swatchGrid.appendChild(btn);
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
