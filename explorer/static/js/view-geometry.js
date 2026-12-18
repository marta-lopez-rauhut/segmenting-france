import { MAX_VIEW_TILES } from './viewer-config.js';

export function viewBounds(camera, width, height) {
  const scale = Math.max(width, height) / camera.span;
  const w = width / scale,
    h = height / scale;
  return {
    west: camera.x - w / 2,
    east: camera.x + w / 2,
    south: camera.y - h / 2,
    north: camera.y + h / 2
  };
}
export function spanLimits(tile, sizes, limit = MAX_VIEW_TILES) {
  const w = tile.east - tile.west,
    h = tile.north - tile.south;
  const max = Math.min(
    ...sizes.map(([width, height]) =>
      Math.min(
        (limit * w * Math.max(width, height)) / width,
        (limit * h * Math.max(width, height)) / height
      )
    )
  );
  const fit = Math.max(
    ...sizes.map(([width, height]) =>
      Math.max(
        (w * Math.max(width, height)) / width,
        (h * Math.max(width, height)) / height
      )
    )
  );
  return { min: Math.min(w, h) / 12, max, fit: Math.min(fit, max) };
}
export function intersects(a, b) {
  return (
    a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south
  );
}
export class TileIndex {
  constructor(tiles, cellSize = 10000) {
    this.cellSize = cellSize;
    this.buckets = new Map();
    for (const tile of tiles)
      for (const key of this.keys(tile)) {
        if (!this.buckets.has(key)) this.buckets.set(key, []);
        this.buckets.get(key).push(tile);
      }
  }
  *keys(bounds) {
    for (
      let x = Math.floor(bounds.west / this.cellSize);
      x <= Math.floor(bounds.east / this.cellSize);
      x++
    )
      for (
        let y = Math.floor(bounds.south / this.cellSize);
        y <= Math.floor(bounds.north / this.cellSize);
        y++
      )
        yield `${x},${y}`;
  }
  query(bounds) {
    const found = new Set();
    for (const key of this.keys(bounds))
      for (const tile of this.buckets.get(key) || [])
        if (intersects(tile, bounds)) found.add(tile);
    return [...found];
  }
}
