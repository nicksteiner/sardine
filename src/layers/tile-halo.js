/**
 * tile-halo.js — a margin of neighbouring pixels around a tile, for filters
 * whose kernel reaches past the tile edge.
 *
 * Each tile is filtered on its own texture. Without a margin the kernel is
 * cut off at the tile edge, so the two sides of a tile boundary are smoothed
 * from different neighbourhoods and the boundary shows as a seam. The halo
 * is the tile's own pixels with `pad` texels added on every side, sampled
 * from whichever loaded neighbour covers them.
 *
 * Tiles are placed by a "source rect": the position of the tile's texture in
 * a coordinate space all tiles of the layer share (image pixels for warped
 * map tiles, the tile bbox otherwise). x0/y0 is the outer edge of the first
 * column/row of the data, x1/y1 the outer edge of the last, so y may run in
 * either direction. Neighbours need not share the tile's grid or size:
 * warped map tiles each read their own pixel window.
 */

/**
 * Where a tile's data sits in the layer's shared coordinate space.
 * @param {Object} tile - deck.gl tile ({bbox})
 * @param {Object} tileData - loader result; `_srcRect` wins when present
 * @returns {{x0:number,x1:number,y0:number,y1:number}|null}
 */
export function tileSourceRect(tile, tileData) {
  if (tileData?._srcRect) return tileData._srcRect;
  const b = tile?.bbox;
  if (!b) return null;
  // Geographic tiles: row 0 is north.
  if (b.west !== undefined) return { x0: b.west, x1: b.east, y0: b.north, y1: b.south };
  // Pixel-world tiles (Y up): row 0 is the larger Y, whichever of top/bottom
  // deck names it.
  return { x0: b.left, x1: b.right, y0: Math.max(b.top, b.bottom), y1: Math.min(b.top, b.bottom) };
}

/** Do two rects overlap once `a` is grown by `margin` (in its own units)? */
export function rectsTouch(a, b, marginX, marginY) {
  const aMinX = Math.min(a.x0, a.x1) - marginX, aMaxX = Math.max(a.x0, a.x1) + marginX;
  const aMinY = Math.min(a.y0, a.y1) - marginY, aMaxY = Math.max(a.y0, a.y1) + marginY;
  const bMinX = Math.min(b.x0, b.x1), bMaxX = Math.max(b.x0, b.x1);
  const bMinY = Math.min(b.y0, b.y1), bMaxY = Math.max(b.y0, b.y1);
  return aMinX < bMaxX && aMaxX > bMinX && aMinY < bMaxY && aMaxY > bMinY;
}

/**
 * Build the padded copy of one band.
 *
 * @param {{data:Float32Array,width:number,height:number,rect:Object}} center
 * @param {Array<{data:Float32Array,width:number,height:number,rect:Object}>} neighbors
 * @param {number} padX - margin in texels of the centre tile, left and right
 * @param {number} [padY=padX] - margin above and below
 * @returns {Float32Array} (width+2·padX) × (height+2·padY); margin texels no
 *   neighbour covers are 0 (nodata), which the filters leave out of a kernel
 */
export function buildHalo(center, neighbors, padX, padY = padX) {
  const { data, width: W, height: H, rect } = center;
  const PW = W + 2 * padX, PH = H + 2 * padY;
  const out = new Float32Array(PW * PH);

  // Interior: the tile itself (short edge-tile arrays leave the rest 0).
  for (let y = 0; y < H; y++) {
    const start = y * W;
    if (start >= data.length) break;
    out.set(data.subarray(start, Math.min(start + W, data.length)), (y + padY) * PW + padX);
  }
  if (!neighbors.length || !(padX || padY)) return out;

  const dx = (rect.x1 - rect.x0) / W;   // shared-space units per texel
  const dy = (rect.y1 - rect.y0) / H;   // negative when Y runs down the rows
  const boxes = neighbors.map((n) => ({
    n,
    minX: Math.min(n.rect.x0, n.rect.x1), maxX: Math.max(n.rect.x0, n.rect.x1),
    minY: Math.min(n.rect.y0, n.rect.y1), maxY: Math.max(n.rect.y0, n.rect.y1),
    sx: n.width / (n.rect.x1 - n.rect.x0),
    sy: n.height / (n.rect.y1 - n.rect.y0),
  }));

  const sample = (i, j) => {
    const X = rect.x0 + (i + 0.5) * dx;
    const Y = rect.y0 + (j + 0.5) * dy;
    for (const b of boxes) {
      if (X < b.minX || X >= b.maxX || Y < b.minY || Y >= b.maxY) continue;
      const col = Math.min(b.n.width - 1, Math.max(0, Math.floor((X - b.n.rect.x0) * b.sx)));
      const row = Math.min(b.n.height - 1, Math.max(0, Math.floor((Y - b.n.rect.y0) * b.sy)));
      const v = b.n.data[row * b.n.width + col];
      // A neighbour's own nodata is not an answer: another one may cover it.
      if (v !== undefined && v === v && v !== 0) return v;
    }
    return 0;
  };

  for (let j = -padY; j < H + padY; j++) {
    const inRows = j >= 0 && j < H;
    const o = (j + padY) * PW + padX;
    if (inRows) {
      for (let i = -padX; i < 0; i++) out[o + i] = sample(i, j);
      for (let i = W; i < W + padX; i++) out[o + i] = sample(i, j);
    } else {
      for (let i = -padX; i < W + padX; i++) out[o + i] = sample(i, j);
    }
  }
  return out;
}
