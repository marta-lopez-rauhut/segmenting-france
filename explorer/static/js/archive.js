// Read individual members from an uncompressed TAR using the offline offset index.
export class TarSource {
  constructor(index) {
    if (
      index.version !== 1 ||
      !Number.isSafeInteger(index.archiveSize) ||
      index.archiveSize <= 0 ||
      !index.entries ||
      typeof index.archive !== 'string'
    ) {
      throw new Error(
        'Invalid archive index. Run python3 scripts/build_tar_index.py.'
      );
    }
    this.index = index;
    this.active = new Map();
    this.generation = 0;
  }
  merge(index) {
    if (
      index.version !== this.index.version ||
      index.archive !== this.index.archive ||
      index.archiveSize !== this.index.archiveSize
    ) {
      throw new Error('Archive index shard does not match the active archive.');
    }
    Object.assign(this.index.entries, index.entries);
  }
  has(path) {
    return Object.prototype.hasOwnProperty.call(this.index.entries, path);
  }
  release(path) {
    const item = this.active.get(path);
    if (!item) return;
    item.controller.abort();
    if (item.url) URL.revokeObjectURL(item.url);
    this.active.delete(path);
  }
  clear() {
    this.generation++;
    for (const path of this.active.keys()) this.release(path);
  }
  async url(path) {
    if (this.active.has(path)) return this.active.get(path).promise;
    const entry = this.index.entries[path];
    if (!this.has(path) || !Array.isArray(entry) || entry.length !== 2)
      throw new Error(`File not indexed: ${path}`);
    const [offset, size] = entry,
      end = offset + size - 1;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(size) ||
      offset < 0 ||
      size <= 0 ||
      end >= this.index.archiveSize
    )
      throw new Error('Invalid archive member offsets.');
    const generation = this.generation;
    const item = { controller: new AbortController(), url: null };
    item.promise = (async () => {
      const response = await fetch(this.index.archive, {
        headers: { Range: `bytes=${offset}-${end}` },
        signal: item.controller.signal
      });
      if (response.status !== 206) {
        // Cancel before consuming a server's accidental full-archive response.
        await response.body?.cancel();
        throw new Error(
          `Archive server returned HTTP ${response.status}; HTTP byte ranges are required.`
        );
      }
      if (
        response.headers.get('Content-Range') !==
          `bytes ${offset}-${end}/${this.index.archiveSize}` ||
        response.headers.get('Content-Length') !== String(size)
      ) {
        await response.body?.cancel();
        throw new Error(
          'Archive size or byte range differs from its index. Rebuild the index.'
        );
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== size)
        throw new Error('Incomplete archive member response.');
      if (generation !== this.generation || item.controller.signal.aborted)
        throw new Error('Archive request superseded.');
      const type = path.endsWith('.png')
        ? 'image/png'
        : path.endsWith('.jpeg')
          ? 'image/jpeg'
          : 'application/octet-stream';
      item.url = URL.createObjectURL(new Blob([bytes], { type }));
      return item.url;
    })();
    this.active.set(path, item);
    try {
      return await item.promise;
    } catch (error) {
      if (this.active.get(path) === item) this.active.delete(path);
      throw error;
    }
  }
}
