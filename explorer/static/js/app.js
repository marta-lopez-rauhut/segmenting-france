import { MosaicViewer } from './mosaic.js';
import { TarSource } from './archive.js';
import {
  COLLECTIONS,
  CLASSES,
  sheetName,
  hasHistoricalLabels,
  hasAnnotatedSheet,
  tileCorners,
  parseTileCSV,
  imagePath
} from './core.js';
import { viewBounds } from './view-geometry.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
const state = {
  tiles: [],
  selected: null,
  collection: COLLECTIONS.includes(params.get('collection'))
    ? params.get('collection')
    : 'Cassini',
  filtered: [],
  labels: params.get('labels') === '1',
  enabled: new Set(CLASSES.map((c) => c.id)),
  view: params.get('view') === 'timeline' ? 'timeline' : 'pair',
  map: null,
  polygons: new Map()
};
let renderedCollection = null,
  renderedTiles = null;
let archive,
  viewer,
  predictionViewer,
  timelinePredictionViewer,
  panelSets,
  predictionSources = {},
  predictionBaselines = {},
  predictionPanels = [],
  timelinePredictionPanels = [],
  timelineModernPanel;
const collectionPromises = {},
  timelinePanelMap = {};
function syncOpacity() {
  const raw = Number($('opacity').value),
    value = Number.isFinite(raw) ? raw : 75;
  $('opacity-value').textContent = `${value}%`;
  viewer?.setOpacity(value / 100);
}
function status(message, error = false) {
  const node = $('global-status');
  node.textContent = message;
  node.hidden = !message;
  node.classList.toggle('error', error);
}
function updateHash() {
  if (!state.selected) return;
  const p = new URLSearchParams({
    tile: state.selected.tile,
    collection: state.collection
  });
  if (state.labels) p.set('labels', '1');
  if (state.view === 'timeline') p.set('view', 'timeline');
  history.replaceState(null, '', `#${p}`);
}
function setupMap() {
  if (!window.L) {
    $('map').textContent =
      'The map library could not load. Use the tile list to explore; check access to unpkg.com.';
    return;
  }
  const map = (state.map = L.map('map', {
    preferCanvas: true,
    scrollWheelZoom: false
  }).setView([46.6, 2.5], 5));
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
  // The finder uses a flexible grid height; Leaflet must re-measure when that height settles.
  if (globalThis.ResizeObserver) {
    state.mapObserver = new ResizeObserver(() =>
      map.invalidateSize({ pan: false })
    );
    state.mapObserver.observe($('map'));
  }
}
function footprintStyle(tile, selected = false) {
  return {
    color: selected
      ? '#102d35'
      : hasHistoricalLabels(tile.tile, state.collection)
        ? '#127866'
        : '#64828b',
    weight: selected ? 2.5 : 0.6,
    fillColor: selected ? '#137f73' : '#7aa69f',
    fillOpacity: selected ? 0.7 : 0.16
  };
}
let mapJob = null,
  mapRaf = 0;
function scheduleMapStep() {
  if (mapJob && !mapRaf) mapRaf = requestAnimationFrame(mapStep);
}
function mapStep() {
  const job = mapJob;
  mapRaf = 0;
  if (!job) return;
  const deadline = performance.now() + 10;
  while (job.ri < job.removals.length && performance.now() < deadline) {
    const key = job.removals[job.ri++],
      polygon = state.polygons.get(key);
    if (polygon) {
      polygon.remove();
      state.polygons.delete(key);
    }
  }
  while (job.ai < job.additions.length && performance.now() < deadline) {
    const tile = job.additions[job.ai++];
    if (state.polygons.has(tile.tile)) continue;
    const polygon = L.polygon(
      tileCorners(tile),
      footprintStyle(tile, tile === state.selected)
    );
    polygon.on('click', () => selectTile(tile));
    polygon.addTo(state.map);
    state.polygons.set(tile.tile, polygon);
  }
  if (job.ri < job.removals.length || job.ai < job.additions.length)
    scheduleMapStep();
  else {
    state.polygons.get(state.selected?.tile)?.bringToFront();
    mapJob = null;
  }
}
function renderMap() {
  if (!state.map) return;
  // Reconcile in small batches: 10k polygons in one task would freeze the page.
  const wanted = new Set(state.filtered.map((tile) => tile.tile));
  mapJob = {
    removals: [...state.polygons.keys()].filter((key) => !wanted.has(key)),
    additions: state.filtered.filter((tile) => !state.polygons.has(tile.tile)),
    ri: 0,
    ai: 0
  };
  scheduleMapStep();
}
function focusTile() {
  if (state.map && state.selected)
    state.map.fitBounds(tileCorners(state.selected), {
      padding: [35, 35],
      maxZoom: 10
    });
}
function renderList() {
  const list = $('tile-list');
  if (renderedCollection !== state.collection) {
    list.replaceChildren(
      ...state.tiles.map((tile) => {
        const option = document.createElement('option');
        option.value = tile.tile;
        option.textContent =
          tile.tile +
          (hasHistoricalLabels(tile.tile, state.collection) ? ' · labels' : '');
        return option;
      })
    );
    renderedCollection = state.collection;
    renderedTiles = null;
  }
  if (renderedTiles !== state.filtered) {
    const matches = new Set(state.filtered.map((tile) => tile.tile));
    for (const option of list.children)
      option.hidden = !matches.has(option.value);
    renderedTiles = state.filtered;
  }
  list.value =
    state.selected && state.filtered.includes(state.selected)
      ? state.selected.tile
      : '';
  $('result-count').textContent =
    `${state.filtered.length.toLocaleString()} matching tiles · ${new Set(state.filtered.map((t) => sheetName(t.tile))).size} sheets`;
}
function filterTiles() {
  const normalize = (value) =>
    value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  const query = normalize($('search').value.trim());
  state.filtered = state.tiles.filter(
    (tile) =>
      normalize(tile.tile).includes(query) &&
      (!$('annotated-only').checked || hasAnnotatedSheet(tile.tile))
  );
  renderList();
  renderMap();
}
function selectTile(tile, focus = true) {
  const previous = state.selected;
  state.selected = tile;
  for (const item of [previous, tile]) {
    const polygon = state.polygons.get(item?.tile);
    if (polygon) polygon.setStyle(footprintStyle(item, item === tile));
  }
  state.polygons.get(tile.tile)?.bringToFront();
  renderList();
  if (focus) focusTile();
  $('tile-title').textContent = tile.tile;
  loadImages();
  updateHash();
}
function loadImages(reset = true) {
  if (reset) viewer.select(state.selected, state.collection);
  else viewer.setCollection(state.collection);
  configurePredictions(reset);
  updateLabelAvailability();
}
function labelsAvailable() {
  if (!viewer?.camera || !viewer.index) return false;
  for (const panel of viewer.panels) {
    if ((panel.period || 'historical') !== 'historical') continue;
    if (!panel.viewport.clientWidth || !panel.viewport.clientHeight) continue;
    const collection = panel.collection || state.collection;
    if (collection === 'SCAN50') continue;
    const bounds = viewBounds(
      viewer.camera,
      Math.max(1, panel.viewport.clientWidth),
      Math.max(1, panel.viewport.clientHeight)
    );
    if (
      viewer.index
        .query(bounds)
        .some((tile) => hasHistoricalLabels(tile.tile, collection))
    )
      return true;
  }
  return false;
}
function updateLabelAvailability() {
  const note = $('labels-availability');
  if (note) note.hidden = labelsAvailable();
}
function configurePredictions(reset = false) {
  if (!predictionViewer) return;
  const source = predictionSources[state.collection];
  for (const panel of predictionPanels) {
    panel.collection = state.collection;
    panel.archive = source?.[panel.baseline];
    panel.available = !!panel.archive;
    panel.sourceKey = `${state.collection}:${panel.baseline}`;
    panel.unavailableMessage = `Baseline ${panel.baseline} is not included in the ${state.collection} predictions.`;
  }
  const tile = state.selected;
  if (reset || predictionViewer.tile?.tile !== tile.tile)
    predictionViewer.select(tile, state.collection);
  else predictionViewer.setCollection(state.collection);
  if (viewer?.camera) predictionViewer.setCamera(viewer.camera);
  for (const panel of timelinePredictionPanels) {
    panel.collection = panel.predictionCollection;
    panel.baseline = $(`${panel.baselineSelectId}`).value;
    panel.archive =
      predictionSources[panel.predictionCollection]?.[panel.baseline];
    panel.sourceKey = `${panel.predictionCollection}:${panel.baseline}`;
  }
  if (reset || timelinePredictionViewer.tile?.tile !== tile.tile)
    timelinePredictionViewer.select(tile, state.collection);
  else timelinePredictionViewer.setCollection(state.collection);
  if (viewer?.camera) timelinePredictionViewer.setCamera(viewer.camera);
}
function setupViewer() {
  for (const cls of CLASSES) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'class-card';
    card.setAttribute('aria-pressed', 'true');
    card.append(document.createTextNode(cls.name));
    let on = true;
    const rgb = cls.color.join(',');
    const paint = () => {
      card.style.borderColor = on ? `rgb(${rgb})` : '';
      card.style.backgroundColor = on ? `rgba(${rgb},.18)` : '';
    };
    paint();
    card.addEventListener('click', () => {
      on = !on;
      card.setAttribute('aria-pressed', String(on));
      paint();
      if (on) state.enabled.add(cls.id);
      else state.enabled.delete(cls.id);
      viewer?.setClasses(state.enabled);
      predictionViewer?.setClasses(state.enabled);
      timelinePredictionViewer?.setClasses(state.enabled);
    });
    $('legend').append(card);
  }
  $('show-labels').checked = state.labels;
  $('show-labels').addEventListener('change', () => {
    state.labels = $('show-labels').checked;
    viewer?.setLabels(state.labels);
    timelinePredictionViewer?.setLabels(state.labels);
    updateHash();
  });
  $('opacity').addEventListener('input', syncOpacity);
  window.addEventListener('pageshow', syncOpacity);
  syncOpacity();
  $('zoom-in').onclick = () => viewer?.zoom(1.4);
  $('zoom-out').onclick = () => viewer?.zoom(1 / 1.4);
  $('reset-view').onclick = () => viewer?.fit();
}
function setInspectorView(view, save = true) {
  state.view = view === 'timeline' ? 'timeline' : 'pair';
  for (const name of ['pair', 'timeline']) {
    const active = name === state.view;
    const tab = $(`${name}-tab`);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(`${name}-view`).hidden = !active;
  }
  if (viewer) viewer.setPanels(panelSets[state.view]);
  updateLabelAvailability();
  if (save) updateHash();
}
function setupInspectorTabs() {
  const names = ['pair', 'timeline'];
  const go = async (target) => {
    if (
      target === 'timeline' &&
      !COLLECTIONS.every((collection) => predictionSources[collection])
    ) {
      status('Loading regions…');
      try {
        await ensureAllCollections();
        status('');
      } catch (error) {
        status(`Could not load regions (${error.message}).`, true);
        return;
      }
    }
    setInspectorView(target);
  };
  for (const name of names) {
    const tab = $(`${name}-tab`);
    tab.onclick = () => {
      void go(name);
    };
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))
        return;
      event.preventDefault();
      const target =
        event.key === 'Home'
          ? 'pair'
          : event.key === 'End'
            ? 'timeline'
            : name === 'pair'
              ? 'timeline'
              : 'pair';
      go(target).then(() => $(`${target}-tab`).focus());
    });
  }
  setInspectorView(state.view, false);
}
function updateTabs() {
  document
    .querySelectorAll('[data-collection]')
    .forEach((button) =>
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.collection === state.collection)
      )
    );
}
function installIndex(
  text,
  preferred = state.selected?.tile || params.get('tile')
) {
  const tiles = parseTileCSV(text); // Validate before replacing a working index.
  state.tiles = tiles;
  viewer.setTiles(tiles);
  predictionViewer?.setTiles(tiles);
  timelinePredictionViewer?.setTiles(tiles);
  filterTiles();
  const requested = tiles.find((tile) => tile.tile === preferred);
  selectTile(requested || tiles[0], false);
  // The tile list changes the finder's layout; fit once it has settled, or the view is clipped.
  if (state.map) {
    const bounds = L.latLngBounds(tiles.flatMap((tile) => tileCorners(tile)));
    requestAnimationFrame(() => {
      if (!state.map) return;
      state.map.invalidateSize({ pan: false });
      state.map.fitBounds(bounds, { padding: [8, 8] });
    });
  }
}
async function fetchText(url, optional = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    if (optional && response.status === 404) return null;
    throw new Error(`HTTP ${response.status}`);
  }
  return response.text();
}
function setupControls() {
  let timer;
  $('search').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(filterTiles, 140);
  });
  $('annotated-only').onchange = filterTiles;
  $('tile-list').onchange = () => {
    const tile = state.tiles.find((t) => t.tile === $('tile-list').value);
    if (tile) selectTile(tile);
  };
  $('show-coverage').onclick = () => {
    if (state.map && state.filtered.length)
      state.map.fitBounds(
        L.latLngBounds(state.filtered.flatMap((tile) => tileCorners(tile))),
        { padding: [8, 8] }
      );
  };
  document.querySelectorAll('[data-collection]').forEach(
    (button) =>
      (button.onclick = async () => {
        const collection = button.dataset.collection;
        if (collection === state.collection) return;
        status(`Loading ${collection}…`);
        try {
          await ensureCollection(collection);
          status('');
        } catch (error) {
          status(`Could not load ${collection} (${error.message}).`, true);
          return;
        }
        state.collection = collection;
        updateTabs();
        filterTiles();
        if (state.selected) {
          loadImages(false);
          updateHash();
        }
      })
  );
  window.addEventListener('hashchange', async () => {
    const p = new URLSearchParams(location.hash.slice(1));
    const collection = COLLECTIONS.includes(p.get('collection'))
      ? p.get('collection')
      : state.collection;
    const view = p.get('view') === 'timeline' ? 'timeline' : 'pair';
    try {
      await ensureCollection(collection);
      if (view === 'timeline') await ensureAllCollections();
    } catch (error) {
      status(`Could not load the shared link (${error.message}).`, true);
      return;
    }
    state.collection = collection;
    setInspectorView(view, false);
    state.labels = p.get('labels') === '1';
    $('show-labels').checked = state.labels;
    viewer?.setLabels(state.labels);
    timelinePredictionViewer?.setLabels(state.labels);
    updateTabs();
    filterTiles();
    const tile = state.tiles.find((t) => t.tile === p.get('tile'));
    if (tile) selectTile(tile);
    else if (state.selected) loadImages();
  });
}
async function ensureCollection(collection) {
  if (collectionPromises[collection]) return collectionPromises[collection];
  collectionPromises[collection] = (async () => {
    const shard = JSON.parse(
      await fetchText(`./data/archive-index-${collection}.json`)
    );
    if (!archive) archive = new TarSource(shard);
    else archive.merge(shard);
    if (!predictionSources[collection]) {
      const [primaryText, extraText] = await Promise.all([
        fetchText(`./data/predictions-${collection}.json`),
        fetchText(`./data/predictions-${collection}-extra.json`, true)
      ]);
      const primary = JSON.parse(primaryText),
        extra = extraText ? JSON.parse(extraText) : null;
      const primarySource = new TarSource(primary);
      predictionSources[collection] = {};
      for (const baseline of primary.baselines)
        predictionSources[collection][baseline] = primarySource;
      if (extra) {
        const extraSource = new TarSource(extra);
        for (const baseline of extra.baselines) {
          if (predictionSources[collection][baseline])
            throw new Error(
              `Duplicate ${collection} prediction baseline ${baseline}`
            );
          predictionSources[collection][baseline] = extraSource;
        }
      }
      predictionBaselines[collection] = ['A', 'B', 'C_0', 'C_1', 'C_2'].filter(
        (baseline) => predictionSources[collection][baseline]
      );
      applyTimelineCollection(collection);
    }
    return collection;
  })().catch((error) => {
    collectionPromises[collection] = null;
    throw error;
  });
  return collectionPromises[collection];
}
function ensureAllCollections() {
  return Promise.all(COLLECTIONS.map(ensureCollection));
}
function applyTimelineCollection(collection) {
  const entry = timelinePanelMap[collection];
  if (!entry) return;
  const { panel, select } = entry;
  const baselines = predictionBaselines[collection] || [];
  select.replaceChildren(
    ...baselines.map((baseline) => {
      const option = document.createElement('option');
      option.value = baseline;
      option.textContent =
        baseline === 'C_0'
          ? 'C₀'
          : baseline === 'C_1'
            ? 'C₁'
            : baseline === 'C_2'
              ? 'C₂'
              : baseline;
      return option;
    })
  );
  if (!baselines.includes(panel.baseline))
    panel.baseline = baselines.includes('A')
      ? 'A'
      : baselines.includes('C_0')
        ? 'C_0'
        : baselines[0];
  select.value = panel.baseline || '';
  panel.archive = predictionSources[collection]?.[panel.baseline];
  panel.sourceKey = `${collection}:${panel.baseline || ''}`;
  timelinePredictionViewer?.update(false);
}
function setupPanels() {
  const describePanel = (id, period, collection) => {
    const panel = $(`${id}-panel`);
    return {
      period,
      collection,
      viewport: panel.querySelector('.viewport'),
      canvas: $(`${id}-image`),
      labels: $(`${id}-labels`),
      status: panel.querySelector('.image-status')
    };
  };
  panelSets = {
    pair: [describePanel('historical', 'historical')],
    timeline: [
      describePanel('timeline-cassini', 'historical', 'Cassini'),
      describePanel('timeline-etatmajor', 'historical', 'Etat-Major'),
      describePanel('timeline-scan50', 'historical', 'SCAN50'),
      describePanel('timeline-modern', 'modern', 'SCAN50')
    ]
  };
  predictionPanels = ['A', 'B', 'C_0', 'C_1', 'C_2'].map((baseline) => {
    const id = `prediction-${baseline}`,
      element = $(`${id}-panel`);
    return {
      baseline,
      period: 'prediction',
      prediction: true,
      viewport: element.querySelector('.viewport'),
      canvas: $(`${id}-image`),
      labels: document.createElement('canvas'),
      status: element.querySelector('.image-status'),
      pathFor: (tile) => `${baseline}/${tile.tile}.tif`,
      sourceKey: ''
    };
  });
  timelinePredictionPanels = [
    ['Cassini', 'cassini'],
    ['Etat-Major', 'etatmajor'],
    ['SCAN50', 'scan50']
  ].map(([collection, suffix]) => {
    const id = `timeline-prediction-${suffix}`,
      element = $(`${id}-panel`),
      selectId = `timeline-baseline-${suffix}`,
      select = $(selectId);
    const panel = {
      predictionCollection: collection,
      baseline: undefined,
      baselineSelectId: selectId,
      period: 'prediction',
      prediction: true,
      viewport: element.querySelector('.viewport'),
      canvas: $(`${id}-image`),
      labels: document.createElement('canvas'),
      status: element.querySelector('.image-status'),
      pathFor: (tile) => `${panel.baseline}/${tile.tile}.tif`,
      sourceKey: ''
    };
    select.addEventListener('change', () => {
      panel.baseline = select.value;
      panel.archive = predictionSources[collection]?.[panel.baseline];
      panel.sourceKey = `${collection}:${panel.baseline}`;
      timelinePredictionViewer?.update(false);
    });
    timelinePanelMap[collection] = { panel, select };
    return panel;
  });
  const modernElement = $('timeline-prediction-modern-panel');
  timelineModernPanel = {
    period: 'modern',
    prediction: true,
    collection: 'SCAN50',
    viewport: modernElement.querySelector('.viewport'),
    canvas: $('timeline-prediction-modern-image'),
    labels: $('timeline-prediction-modern-labels'),
    status: modernElement.querySelector('.image-status'),
    archive,
    sourceKey: 'timeline-modern-reference',
    pathFor: (tile) => imagePath(tile.tile, 'SCAN50', 'modern', true)
  };
  predictionViewer = new MosaicViewer({
    archive,
    panels: predictionPanels,
    onViewChange: (camera) => viewer?.setCamera(camera)
  });
  timelinePredictionViewer = new MosaicViewer({
    archive,
    panels: [...timelinePredictionPanels, timelineModernPanel],
    onViewChange: (camera) => viewer?.setCamera(camera)
  });
  timelinePredictionViewer.setLabels(state.labels);
  viewer = new MosaicViewer({
    archive,
    panels: panelSets[state.view],
    onViewChange: (camera) => {
      predictionViewer?.setCamera(camera);
      timelinePredictionViewer?.setCamera(camera);
      updateLabelAvailability();
    }
  });
  viewer.setLabels(state.labels);
  syncOpacity();
  for (const collection of COLLECTIONS) applyTimelineCollection(collection);
}
async function main() {
  setupMap();
  setupViewer();
  setupControls();
  updateTabs();
  try {
    const text = await fetchText('./data/tiles.csv');
    await ensureCollection(state.collection);
    setupPanels();
    if (state.view === 'timeline') await ensureAllCollections();
    setupInspectorTabs();
    installIndex(text);
  } catch (error) {
    status(
      `Data could not load (${error.message}). Check the connection and the archive URLs in data/, or rebuild the indexes with python3 scripts/build_tar_index.py.`,
      true
    );
  }
}
main().catch((error) =>
  status(`Explorer could not start: ${error.message}`, true)
);
