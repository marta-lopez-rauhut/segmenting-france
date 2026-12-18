import { MAX_TILE_REQUESTS } from './viewer-config.js';
import { TileIndex, viewBounds, spanLimits } from './view-geometry.js';
import { imagePath, colorizeLabels, CLASSES } from './core.js';

export class MosaicViewer {
  constructor({ archive, panels, onViewChange = () => {} }) {
    this.archive = archive;
    this.panels = panels;
    this.onViewChange = onViewChange;
    this.assets = new Map();
    this.queue = [];
    this.running = 0;
    this.collection = 'Cassini';
    this.labels = false;
    this.enabled = new Set([1, 2, 3, 4]);
    this.opacity = 0.75;
    this.camera = null;
    this.visible = [];
    this.paintPending = false;
    this.loadTimer = null;
    this.limits = null;
    this.boundPanels = new WeakSet();
    for (const panel of panels) this.bind(panel);
    if (globalThis.ResizeObserver) {
      this.observer = new ResizeObserver(() => this.resize());
      panels.forEach((p) => this.observer.observe(p.viewport));
    } else window.addEventListener('resize', () => this.resize());
  }
  setPanels(panels) {
    if (this.observer)
      for (const panel of this.panels) this.observer.unobserve(panel.viewport);
    this.panels = panels;
    for (const panel of panels) {
      this.bind(panel);
      this.observer?.observe(panel.viewport);
    }
    this.resize();
  }
  sizes() {
    return this.panels.map((p) => [
      Math.max(1, p.viewport.clientWidth),
      Math.max(1, p.viewport.clientHeight)
    ]);
  }
  setTiles(tiles) {
    this.index = new TileIndex(tiles);
  }
  select(tile, collection) {
    this.clear();
    this.tile = tile;
    this.collection = collection;
    const sizes = this.sizes();
    this.limits = spanLimits(tile, sizes);
    this.camera = {
      x: (tile.west + tile.east) / 2,
      y: (tile.south + tile.north) / 2,
      span: this.limits.fit
    };
    this.update(false);
  }
  setCollection(collection) {
    this.clear();
    this.collection = collection;
    this.update();
  }
  setLabels(show) {
    this.labels = show;
    this.update();
  }
  setClasses(enabled) {
    const next = new Set(enabled);
    const changed = [...this.enabled]
      .filter((id) => !next.has(id))
      .concat([...next].filter((id) => !this.enabled.has(id)));
    this.enabled = next;
    if (changed.length) {
      const lut = new Uint32Array(256);
      for (const cls of CLASSES)
        if (next.has(cls.id)) {
          const c = cls.color;
          lut[cls.id] = 0xff000000 | (c[2] << 16) | (c[1] << 8) | c[0];
        }
      for (const asset of this.assets.values()) {
        if (!asset.ids || !asset.maskImage || !asset.counts) continue;
        const ids = asset.ids,
          out = new Uint32Array(asset.maskImage.data.buffer);
        let touched = false;
        for (const id of changed) {
          if (!asset.counts[id]) continue;
          const color = next.has(id) ? lut[id] : 0;
          for (let i = 0; i < ids.length; i++)
            if (ids[i] === id) out[i] = color;
          touched = true;
        }
        if (touched) asset.maskContext.putImageData(asset.maskImage, 0, 0);
      }
    }
    this.paint();
  }
  setOpacity(value) {
    this.opacity = value;
    this.paint();
  }
  clear() {
    clearTimeout(this.loadTimer);
    this.queue = [];
    for (const asset of this.assets.values()) asset.archive.release(asset.path);
    this.assets.clear();
  }
  setCamera(camera) {
    if (!this.camera) return;
    this.camera = { ...camera };
    this.update(false);
  }
  pathFor(panel, tile, mask = false) {
    return panel.pathFor
      ? panel.pathFor(tile, mask)
      : imagePath(
          tile.tile,
          panel.collection || this.collection,
          panel.period,
          mask
        );
  }
  assetKey(panel, path) {
    return `${panel.sourceKey || ''}|${path}`;
  }
  resize() {
    if (!this.tile) return;
    this.limits = spanLimits(this.tile, this.sizes());
    this.camera.span = Math.max(
      this.limits.min,
      Math.min(this.limits.max, this.camera.span)
    );
    this.update();
  }
  fit() {
    if (!this.tile) return;
    this.camera.x = (this.tile.west + this.tile.east) / 2;
    this.camera.y = (this.tile.south + this.tile.north) / 2;
    this.camera.span = this.limits.fit;
    this.update();
  }
  zoom(factor) {
    if (!this.camera) return;
    this.camera.span = Math.max(
      this.limits.min,
      Math.min(this.limits.max, this.camera.span / factor)
    );
    this.update();
  }
  pan(dx, dy, panel) {
    if (!this.camera) return;
    const scale =
      Math.max(panel.viewport.clientWidth, panel.viewport.clientHeight) /
      this.camera.span;
    this.camera.x -= dx / scale;
    this.camera.y += dy / scale;
    this.update();
  }
  bind(panel) {
    if (this.boundPanels.has(panel)) return;
    this.boundPanels.add(panel);
    const viewport = panel.viewport;
    let drag = null,
      pinch = null;
    // Native scrolling is limited to horizontal row swipes, so pinch zoom is
    // handled from raw pointer events.
    const pointers = new Map();
    const clampSpan = (span) =>
      Math.max(
        this.limits?.min ?? 0,
        Math.min(this.limits?.max ?? Infinity, span)
      );
    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.camera) return;
      const touch =
        event.pointerType === 'touch' || event.pointerType === 'pen';
      if (touch)
        pointers.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY
        });
      viewport.setPointerCapture(event.pointerId);
      if (touch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const rect = viewport.getBoundingClientRect(),
          width = Math.max(1, rect.width),
          height = Math.max(1, rect.height),
          midX = (a.x + b.x) / 2 - rect.left,
          midY = (a.y + b.y) / 2 - rect.top,
          bounds = viewBounds(this.camera, width, height);
        pinch = {
          ids: [...pointers.keys()],
          distance: Math.hypot(a.x - b.x, a.y - b.y),
          span: this.camera.span,
          worldX: bounds.west + (midX / width) * (bounds.east - bounds.west),
          worldY:
            bounds.north - (midY / height) * (bounds.north - bounds.south),
          width,
          height
        };
        drag = null;
        viewport.classList.remove('dragging');
        return;
      }
      if (touch && pointers.size > 1) return;
      const scroller = touch ? viewport.closest('.scroll-row') : null;
      drag = {
        x: event.clientX,
        y: event.clientY,
        startX: event.clientX,
        startY: event.clientY,
        axis: null,
        scrolls:
          !!scroller &&
          scroller.scrollWidth > scroller.clientWidth + 1 &&
          getComputedStyle(viewport).touchAction.includes('pan-x')
      };
      viewport.classList.add('dragging');
    });
    viewport.addEventListener('pointermove', (event) => {
      if (pointers.has(event.pointerId))
        pointers.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY
        });
      if (pinch) {
        const [a, b] = pinch.ids.map((id) => pointers.get(id));
        if (!a || !b) return;
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (!distance) return;
        const rect = viewport.getBoundingClientRect(),
          midX = (a.x + b.x) / 2 - rect.left,
          midY = (a.y + b.y) / 2 - rect.top,
          span = clampSpan(pinch.span * (pinch.distance / distance)),
          scale = Math.max(pinch.width, pinch.height) / span,
          w = pinch.width / scale,
          h = pinch.height / scale;
        this.camera.span = span;
        this.camera.x = pinch.worldX - w * (midX / pinch.width - 0.5);
        this.camera.y = pinch.worldY + h * (midY / pinch.height - 0.5);
        this.update();
        return;
      }
      if (!drag) return;
      if (drag.scrolls && !drag.axis) {
        const totalX = event.clientX - drag.startX,
          totalY = event.clientY - drag.startY;
        if (Math.abs(totalX) + Math.abs(totalY) < 8) return;
        drag.axis =
          Math.abs(totalX) > Math.abs(totalY) ? 'horizontal' : 'vertical';
        drag.x = event.clientX;
        drag.y = event.clientY;
        if (drag.axis === 'horizontal') return;
      }
      if (drag.axis === 'horizontal') return;
      this.pan(event.clientX - drag.x, event.clientY - drag.y, panel);
      drag.x = event.clientX;
      drag.y = event.clientY;
    });
    const end = (event) => {
      pointers.delete(event.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size) return;
      drag = null;
      viewport.classList.remove('dragging');
    };
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'])
      viewport.addEventListener(name, end);
    viewport.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        this.zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
      },
      { passive: false }
    );
    viewport.addEventListener('keydown', (event) => {
      const actions = {
        '+': () => this.zoom(1.3),
        '=': () => this.zoom(1.3),
        '-': () => this.zoom(1 / 1.3),
        0: () => this.fit(),
        ArrowLeft: () => this.pan(40, 0, panel),
        ArrowRight: () => this.pan(-40, 0, panel),
        ArrowUp: () => this.pan(0, 40, panel),
        ArrowDown: () => this.pan(0, -40, panel)
      };
      if (actions[event.key]) {
        event.preventDefault();
        actions[event.key]();
      }
    });
  }
  update(notify = true) {
    if (!this.camera || !this.index) return;
    this.paint();
    clearTimeout(this.loadTimer);
    this.loadTimer = setTimeout(() => this.updateVisible(), 80);
    if (notify) this.onViewChange({ ...this.camera });
  }
  updateVisible() {
    if (!this.camera || !this.index) return;
    const sizes = this.sizes();
    const unique = new Map();
    for (const [width, height] of sizes)
      for (const tile of this.index.query(
        viewBounds(this.camera, width, height)
      ))
        unique.set(tile.tile, tile);
    this.visible = [...unique.values()].sort(
      (a, b) =>
        Math.hypot(
          (a.west + a.east) / 2 - this.camera.x,
          (a.south + a.north) / 2 - this.camera.y
        ) -
        Math.hypot(
          (b.west + b.east) / 2 - this.camera.x,
          (b.south + b.north) / 2 - this.camera.y
        )
    );
    const wanted = new Map();
    for (const tile of this.visible)
      for (const panel of this.panels) {
        if (panel.available === false) continue;
        if (!panel.viewport.clientWidth || !panel.viewport.clientHeight)
          continue;
        const path = this.pathFor(panel, tile),
          key = this.assetKey(panel, path),
          archive = panel.archive || this.archive;
        if (!archive.has(path)) continue;
        wanted.set(key, { path, panel, archive });
        const mask = this.pathFor(panel, tile, true);
        if (this.labels && panel.period === 'historical' && archive.has(mask))
          wanted.set(this.assetKey(panel, mask), {
            path: mask,
            panel,
            archive
          });
      }
    // Retain only visible members. Cancelling and revoking offscreen members bounds memory.
    for (const [key, asset] of this.assets)
      if (!wanted.has(key)) {
        this.assets.delete(key);
        asset.archive.release(asset.path);
      }
    this.queue = this.queue.filter((asset) => wanted.has(asset.key));
    for (const [key, source] of wanted)
      if (!this.assets.has(key)) {
        const asset = {
          ...source,
          key,
          status: 'queued',
          image: null,
          ids: null,
          colored: null
        };
        asset.archive.retain(asset.path);
        this.assets.set(key, asset);
        this.queue.push(asset);
      }
    this.drain();
    this.paint();
  }
  drain() {
    while (this.running < MAX_TILE_REQUESTS && this.queue.length) {
      const asset = this.queue.shift();
      if (this.assets.get(asset.key) !== asset) continue;
      this.running++;
      asset.status = 'loading';
      this.read(asset).finally(() => {
        this.running--;
        this.drain();
      });
    }
  }
  async read(asset) {
    try {
      if (asset.path.endsWith('.tif') || asset.path.endsWith('.tiff')) {
        if (!globalThis.GeoTIFF)
          throw new Error(
            'GeoTIFF decoder unavailable; check network access to the TIFF decoder.'
          );
        const url = await asset.archive.url(asset.path);
        if (this.assets.get(asset.key) !== asset) return;
        const response = await fetch(url);
        const tiff = await GeoTIFF.fromBlob(await response.blob());
        const image = await tiff.getImage();
        const rasters = await image.readRasters({ interleave: true });
        const bands = image.getSamplesPerPixel();
        const width = image.getWidth(),
          height = image.getHeight();
        if (!width || !height || width * height > 25000000 || bands !== 1)
          throw new Error('Unexpected prediction TIFF dimensions or bands.');
        asset.ids = new Uint8Array(rasters);
        asset.width = width;
        asset.height = height;
      } else {
        const url = await asset.archive.url(asset.path);
        if (this.assets.get(asset.key) !== asset) return;
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error('Image could not be decoded'));
          image.src = url;
        });
        if (this.assets.get(asset.key) !== asset) return;
        if (asset.path.endsWith('.png')) {
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          if (
            !canvas.width ||
            !canvas.height ||
            canvas.width * canvas.height > 25000000
          )
            throw new Error('Invalid label dimensions');
          const context = canvas.getContext('2d', { willReadFrequently: true });
          context.drawImage(image, 0, 0);
          const rgba = context.getImageData(0, 0, canvas.width, canvas.height);
          colorizeLabels(rgba.data, this.enabled); // Validate IDs before retaining the compact mask.
          asset.ids = new Uint8Array(canvas.width * canvas.height);
          for (let i = 0; i < asset.ids.length; i++)
            asset.ids[i] = rgba.data[i * 4];
          asset.width = canvas.width;
          asset.height = canvas.height;
        } else asset.image = image;
      }
      asset.status = 'ready';
    } catch (error) {
      if (this.assets.get(asset.key) === asset) {
        asset.status = 'error';
        asset.error = error.message;
      }
    }
    this.paint();
  }
  coloredMask(asset) {
    if (asset.colored) return asset.colored;
    const width = asset.width,
      height = asset.height,
      ids = asset.ids;
    let canvas = asset.maskCanvas;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      asset.maskCanvas = canvas;
      asset.maskContext = canvas.getContext('2d');
    }
    let image = asset.maskImage;
    if (!image) {
      image = asset.maskContext.createImageData(width, height);
      asset.maskImage = image;
    }
    const out = new Uint32Array(image.data.buffer),
      lut = new Uint32Array(256),
      counts = new Uint32Array(5);
    for (const cls of CLASSES) {
      if (this.enabled.has(cls.id)) {
        const c = cls.color;
        lut[cls.id] = 0xff000000 | (c[2] << 16) | (c[1] << 8) | c[0];
      }
    }
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id < 5) counts[id]++;
      out[i] = lut[id];
    }
    asset.counts = counts;
    asset.maskContext.putImageData(image, 0, 0);
    asset.colored = canvas;
    return canvas;
  }
  paint() {
    if (this.paintPending) return;
    this.paintPending = true;
    requestAnimationFrame(() => {
      this.paintPending = false;
      this.draw();
    });
  }
  draw() {
    if (!this.camera || !this.index) return;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
    for (const panel of this.panels) {
      const collection = panel.collection || this.collection;
      if (panel.available === false) {
        const width = Math.max(1, panel.viewport.clientWidth),
          height = Math.max(1, panel.viewport.clientHeight);
        if (panel.viewport.clientWidth && panel.viewport.clientHeight)
          for (const canvas of [panel.canvas, panel.labels]) {
            const w = Math.round(width * dpr),
              h = Math.round(height * dpr);
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            const context = canvas.getContext('2d');
            context.setTransform(dpr, 0, 0, dpr, 0, 0);
            context.clearRect(0, 0, width, height);
          }
        panel.status.textContent =
          panel.unavailableMessage || 'Prediction not available';
        continue;
      }
      if (!panel.viewport.clientWidth || !panel.viewport.clientHeight) continue;
      const width = Math.max(1, panel.viewport.clientWidth),
        height = Math.max(1, panel.viewport.clientHeight);
      const bounds = viewBounds(this.camera, width, height),
        scale = width / (bounds.east - bounds.west);
      for (const canvas of [panel.canvas, panel.labels]) {
        const w = Math.round(width * dpr),
          h = Math.round(height * dpr);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const context = canvas.getContext('2d');
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        context.clearRect(0, 0, width, height);
      }
      const context = panel.canvas.getContext('2d'),
        labels = panel.labels.getContext('2d');
      labels.globalAlpha = this.opacity;
      labels.imageSmoothingEnabled = false;
      let errors = 0,
        hasPrediction = false;
      const visible = this.index.query(bounds);
      for (const tile of visible) {
        const x = (tile.west - bounds.west) * scale,
          y = (bounds.north - tile.north) * scale,
          w = (tile.east - tile.west) * scale,
          h = (tile.north - tile.south) * scale;
        const path = this.pathFor(panel, tile),
          asset = this.assets.get(this.assetKey(panel, path));
        if (panel.prediction && (panel.archive || this.archive).has(path))
          hasPrediction = true;
        if (asset?.status === 'ready')
          context.drawImage(
            panel.prediction ? this.coloredMask(asset) : asset.image,
            x,
            y,
            w,
            h
          );
        else {
          if (asset?.status === 'error') errors++;
          context.strokeStyle = '#bccacc';
          context.strokeRect(x, y, w, h);
        }
        const mask =
          panel.period === 'historical'
            ? this.assets.get(
                this.assetKey(panel, this.pathFor(panel, tile, true))
              )
            : null;
        if (this.labels && mask?.status === 'ready') {
          labels.drawImage(this.coloredMask(mask), x, y, w, h);
        } else if (this.labels && mask?.status === 'error') errors++;
      }
      panel.status.textContent = errors
        ? `${errors} tile reads failed. ${[...this.assets.values()].find((a) => a.status === 'error')?.error || ''}`
        : panel.prediction && !hasPrediction && visible.length
          ? 'No prediction for this tile in the selected collection.'
          : visible.length
            ? ''
            : 'No tiles in view';
    }
  }
}
