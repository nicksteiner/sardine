/**
 * coarse-overview.test.mjs — which GCOV frequency draws a tile.
 *
 * Overview tiles come from the coarser frequency (B) of the granule; the
 * selected one (A) takes over as you zoom in. The switch happens while B is
 * still being decimated COARSE_MIN_DECIMATION×, not at B's own resolution.
 *
 * Run: node test/unit/coarse-overview.test.mjs
 */
import { attachCoarseOverview, COARSE_MIN_DECIMATION } from '../../src/loaders/nisar-loader.js';
import { suite } from './harness.mjs';

const { test, assert, run } = suite('coarse overview');

// A at 10 m (8000 px), B at 80 m (1000 px), same footprint (pixel-edge extents agree).
function scene() {
  const fine = {
    width: 8000, height: 8000, crs: 'EPSG:32618',
    bounds: [0, 0, 8000, 8000],
    worldBounds: [5, 5, 79995, 79995],
    getTile: async () => ({ from: 'A' }),
  };
  const coarse = {
    frequency: 'B', width: 1000, height: 1000, crs: 'EPSG:32618',
    bounds: [0, 0, 1000, 1000],
    worldBounds: [40, 40, 79960, 79960],
    getTile: async (req) => ({ from: 'B', bbox: req.bbox }),
  };
  attachCoarseOverview(fine, ['getTile'], async () => coarse);
  return fine;
}
// A 256-texel tile covering `px` fine pixels a side.
const tile = (px) => ({ bbox: { left: 0, right: px, top: 0, bottom: px } });
const RATIO = 8;   // fine px per coarse px

test('COARSE_MIN_DECIMATION is 2: A takes over one zoom level before B reaches 1:1', () => {
  assert.equal(COARSE_MIN_DECIMATION, 2);
});

test('whole scene: drawn from B', async () => {
  assert.equal((await scene().getTile(tile(8000))).from, 'B');
});

test('B decimated exactly 2×: still B', async () => {
  assert.equal((await scene().getTile(tile(256 * RATIO * 2))).from, 'B');
});

test('B at 1:1 (the level that used to come from B): now A', async () => {
  assert.equal((await scene().getTile(tile(256 * RATIO))).from, 'A');
});

test('anything between 1:1 and 2× decimation: A', async () => {
  assert.equal((await scene().getTile(tile(256 * RATIO * 1.5))).from, 'A');
});

test('zoomed in past B: A', async () => {
  assert.equal((await scene().getTile(tile(256))).from, 'A');
});

test('a B tile is requested in B\'s own bounds', async () => {
  const t = await scene().getTile(tile(8000));
  assert.deepEqual(t.bbox, { left: 0, right: 1000, top: 0, bottom: 1000 });
});

test('overviewInfo still reports the coarse grid', async () => {
  const info = await scene().overviewInfo();
  assert.equal(info.frequency, 'B');
  assert.equal(Math.round(info.spacing), 80);
});

await run();
