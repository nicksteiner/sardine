/**
 * tile-halo.test.mjs — the margin a tile borrows from its neighbours so a
 * speckle-filter kernel is not cut off at the tile edge.
 *
 * Run: node test/unit/tile-halo.test.mjs
 */
import { buildHalo, tileSourceRect, rectsTouch } from '../../src/layers/tile-halo.js';
import { suite } from './harness.mjs';

const { test, assert, run } = suite('tile-halo');

// One "scene": value at image pixel (col,row) = 1 + col + 1000·row.
const scene = (col, row) => 1 + col + 1000 * row;
// Cut a tile out of the scene: `n` texels a side covering image pixels
// [c0, c0+n·step) × [r0, r0+n·step), nearest-sampled at texel centres.
function cut(c0, r0, n, step = 1) {
  const data = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    data[j * n + i] = scene(Math.floor(c0 + (i + 0.5) * step), Math.floor(r0 + (j + 0.5) * step));
  }
  return { data, width: n, height: n, rect: { x0: c0, x1: c0 + n * step, y0: r0, y1: r0 + n * step } };
}
const at = (halo, n, pad, i, j) => halo[(j + pad) * (n + 2 * pad) + (i + pad)];

test('interior is the tile, untouched', () => {
  const c = cut(16, 16, 8);
  const halo = buildHalo(c, [], 3);
  assert.equal(halo.length, 14 * 14);
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) assert.equal(at(halo, 8, 3, i, j), c.data[j * 8 + i]);
});

test('no neighbours: the margin is nodata (0)', () => {
  const halo = buildHalo(cut(16, 16, 8), [], 3);
  assert.equal(at(halo, 8, 3, -1, 0), 0);
  assert.equal(at(halo, 8, 3, 8, 8), 0);
});

test('all eight neighbours: the margin continues the scene exactly', () => {
  const c = cut(16, 16, 8);
  const nb = [];
  for (const dr of [-8, 0, 8]) for (const dc of [-8, 0, 8]) if (dr || dc) nb.push(cut(16 + dc, 16 + dr, 8));
  const halo = buildHalo(c, nb, 3);
  for (let j = -3; j < 11; j++) for (let i = -3; i < 11; i++) {
    assert.equal(at(halo, 8, 3, i, j), scene(16 + i, 16 + j), `texel ${i},${j}`);
  }
});

test('a missing neighbour leaves only its side as nodata', () => {
  const c = cut(16, 16, 8);
  const halo = buildHalo(c, [cut(24, 16, 8)], 2);   // east only
  assert.equal(at(halo, 8, 2, 8, 4), scene(24, 20));
  assert.equal(at(halo, 8, 2, -1, 4), 0);
  assert.equal(at(halo, 8, 2, 4, -1), 0);
});

test('rows that run upward in Y (pixel-world tiles) still line up', () => {
  // World Y up: row 0 at the larger Y. The tile above in the image has larger Y.
  const flip = (t, H = 100) => ({ ...t, rect: { x0: t.rect.x0, x1: t.rect.x1, y0: H - t.rect.y0, y1: H - t.rect.y1 } });
  const c = flip(cut(16, 16, 8));
  const north = flip(cut(16, 8, 8));
  const south = flip(cut(16, 24, 8));
  const halo = buildHalo(c, [north, south], 2);
  assert.equal(at(halo, 8, 2, 3, -1), scene(19, 15));
  assert.equal(at(halo, 8, 2, 3, 8), scene(19, 24));
});

test('neighbours on a different grid and scale (warped map tiles)', () => {
  const c = cut(16, 16, 8);
  // East neighbour: window offset by half a texel-pair, 2 image px per texel, overlapping the centre.
  const east = cut(22, 12, 8, 2);
  const halo = buildHalo(c, [east], 2);
  // Margin texel centre at image col 24.5, row 18.5 → neighbour texel covering cols 24–26, rows 18–20.
  assert.equal(at(halo, 8, 2, 8, 2), east.data[3 * 8 + 1]);
});

test('a neighbour\'s nodata falls through to another neighbour', () => {
  const c = cut(16, 16, 8);
  const hole = cut(24, 16, 8);
  hole.data.fill(NaN);
  const halo = buildHalo(c, [hole, cut(24, 16, 8)], 1);
  assert.equal(at(halo, 8, 1, 8, 0), scene(24, 16));
});

test('short edge-tile data does not throw and pads with nodata', () => {
  const c = cut(16, 16, 8);
  c.data = c.data.subarray(0, 20);
  const halo = buildHalo(c, [], 1);
  assert.equal(at(halo, 8, 1, 3, 2), c.data[19]);
  assert.equal(at(halo, 8, 1, 4, 2), 0);
});

test('tileSourceRect: fetcher rect wins, then geographic, then pixel-world', () => {
  assert.deepEqual(tileSourceRect({ bbox: { west: 1, east: 2, south: 3, north: 4 } }, { _srcRect: { x0: 9, x1: 8, y0: 7, y1: 6 } }), { x0: 9, x1: 8, y0: 7, y1: 6 });
  assert.deepEqual(tileSourceRect({ bbox: { west: 1, east: 2, south: 3, north: 4 } }, {}), { x0: 1, x1: 2, y0: 4, y1: 3 });
  assert.deepEqual(tileSourceRect({ bbox: { left: 0, right: 256, top: 0, bottom: 256 } }, {}), { x0: 0, x1: 256, y0: 256, y1: 0 });
  assert.deepEqual(tileSourceRect({ bbox: { left: 0, right: 256, top: 256, bottom: 0 } }, {}), { x0: 0, x1: 256, y0: 256, y1: 0 });
});

test('rectsTouch: adjacent tiles touch only once a margin is added', () => {
  const a = { x0: 0, x1: 8, y0: 8, y1: 0 }, b = { x0: 8, x1: 16, y0: 8, y1: 0 }, far = { x0: 32, x1: 40, y0: 8, y1: 0 };
  assert.equal(rectsTouch(a, b, 0, 0), false);
  assert.equal(rectsTouch(a, b, 1, 1), true);
  assert.equal(rectsTouch(a, far, 1, 1), false);
});

await run();
