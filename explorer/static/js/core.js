// Pure functions shared by the browser and the dependency-free tests.
export const COLLECTIONS = ['Cassini', 'Etat-Major', 'SCAN50'];
// Muted palette with staggered lightness, checked against simulated
// deuteranopia and protanopia.
export const CLASSES = [
  { id: 1, name: 'Forest', color: [63, 117, 86] },
  { id: 2, name: 'Buildings', color: [184, 93, 51] },
  { id: 3, name: 'Hydrography', color: [40, 88, 116] },
  { id: 4, name: 'Roads', color: [176, 122, 148] }
];
export const ANNOTATED_SHEETS = new Set([
  'Cambrai',
  'Clermont',
  'Dunkerque',
  'LaonNoyon',
  'LePuy',
  'SaintMalo',
  'SaintMalo2',
  'SaintOmer'
]);
export function sheetName(tile) {
  return tile.replace(/_\d+_\d+$/, '');
}
export function hasAnnotatedSheet(tile) {
  return ANNOTATED_SHEETS.has(sheetName(tile));
}
export function hasHistoricalLabels(tile, collection) {
  return collection !== 'SCAN50' && hasAnnotatedSheet(tile);
}
export function imagePath(tile, collection, period, labels = false) {
  if (
    !COLLECTIONS.includes(collection) ||
    !['historical', 'modern'].includes(period)
  )
    throw new Error('Invalid image collection or period.');
  if (!/^[\p{L}\p{N}_-]+$/u.test(tile))
    throw new Error('Invalid tile identifier.');
  return `${collection}/${period}/${labels ? 'labels' : 'raster'}/${tile}.${labels ? 'png' : 'jpeg'}`;
}
// Inverse Lambert conformal conic, EPSG:2154 (GRS80). Constants from IGN.
// Result is [latitude, longitude] in degrees for Leaflet.
export function lambert93ToLatLng(x, y) {
  const n = 0.725607765053267,
    c = 11754255.426096,
    e = 0.081819191042816;
  const dx = x - 700000,
    dy = 12655612.049876 - y;
  const radius = Math.hypot(dx, dy);
  const lon = (3 * Math.PI) / 180 + Math.atan2(dx, dy) / n;
  const iso = -Math.log(radius / c) / n;
  let lat = 2 * Math.atan(Math.exp(iso)) - Math.PI / 2;
  for (let i = 0; i < 12; i++) {
    const s = e * Math.sin(lat);
    lat =
      2 * Math.atan(Math.exp(iso) * ((1 + s) / (1 - s)) ** (e / 2)) -
      Math.PI / 2;
  }
  return [(lat * 180) / Math.PI, (lon * 180) / Math.PI];
}
export function tileCorners(tile) {
  const { west: w, south: s, east: e, north: n } = tile;
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n]
  ].map(([x, y]) => lambert93ToLatLng(x, y));
}
function csvRows(text) {
  const rows = [];
  let row = [],
    field = '',
    quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (!quoted && field) throw new Error('Unexpected quote in CSV.');
      else quoted = !quoted;
    } else if (!quoted && (ch === ',' || ch === '\n' || ch === '\r')) {
      row.push(field);
      field = '';
      if (ch !== ',') {
        if (row.some((value) => value.trim())) rows.push(row);
        row = [];
        if (ch === '\r' && text[i + 1] === '\n') i++;
      }
    } else field += ch;
  }
  if (quoted) throw new Error('Unclosed quote in CSV.');
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}
export function parseTileCSV(text) {
  const rows = csvRows(text);
  const header = rows.shift()?.map((s) => s.trim());
  const columns = ['tile', 'west', 'south', 'east', 'north'];
  if (!header || columns.some((c) => !header.includes(c)))
    throw new Error('CSV must contain tile,west,south,east,north.');
  const seen = new Set();
  const tiles = rows.map((row, index) => {
    const tile = Object.fromEntries(
      columns.map((c) => [c, row[header.indexOf(c)]?.trim()])
    );
    if (
      !tile.tile ||
      !/^[\p{L}\p{N}_-]+$/u.test(tile.tile) ||
      seen.has(tile.tile)
    )
      throw new Error(`Invalid or duplicate tile at row ${index + 2}.`);
    seen.add(tile.tile);
    for (const c of columns.slice(1)) {
      if (!tile[c]) throw new Error(`Missing ${c} at row ${index + 2}.`);
      tile[c] = Number(tile[c]);
      if (!Number.isFinite(tile[c]))
        throw new Error(`Invalid ${c} at row ${index + 2}.`);
    }
    if (tile.west >= tile.east || tile.south >= tile.north)
      throw new Error(`Inverted bounds at row ${index + 2}.`);
    const [lat, lon] = lambert93ToLatLng(tile.west, tile.south);
    if (lat < 40 || lat > 53 || lon < -7 || lon > 12)
      throw new Error(
        `Row ${index + 2} is outside metropolitan France. Expected EPSG:2154 coordinates.`
      );
    return tile;
  });
  if (!tiles.length) throw new Error('CSV contains no tiles.');
  return tiles;
}
export function colorizeLabels(rgba, enabled) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue;
    const id = rgba[i];
    if (id !== rgba[i + 1] || id !== rgba[i + 2] || id > 4)
      throw new Error(
        'Expected grayscale label IDs 0–4. This PNG uses another encoding.'
      );
    if (id && enabled.has(id)) {
      out.set(CLASSES[id - 1].color, i);
      out[i + 3] = 255;
    }
  }
  return out;
}
