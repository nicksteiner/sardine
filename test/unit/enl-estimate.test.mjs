/**
 * enl-estimate.test.mjs — ENL estimated from tile data, so adaptive speckle
 * filters stay adaptive on overviews.
 *
 * Run: node test/unit/enl-estimate.test.mjs
 */
import { estimateLocalENL, levelENL } from '../../src/utils/enl-estimate.js';
import { suite } from './harness.mjs';

const { test, assert, run } = suite('enl-estimate');

let seed = 987654321;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
// L-look speckle: mean of L unit exponentials (gamma, mean 1, variance 1/L).
const speckle = (L) => { let s = 0; for (let i = 0; i < L; i++) s += -Math.log(1 - rnd()); return s / L; };
function image(W, H, L, sigma0 = () => 0.1) {
  const d = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d[y * W + x] = sigma0(x, y) * speckle(L);
  return d;
}
const within = (got, want, tol, msg) => assert.ok(Math.abs(got - want) / want < tol, `${msg}: got ${got?.toFixed?.(2)}, want ≈${want}`);

test('homogeneous speckle: recovers the number of looks', () => {
  for (const L of [1, 4, 16]) within(estimateLocalENL(image(256, 256, L), 256, 256), L, 0.25, `${L}-look`);
});

test('an 8×8-averaged overview of 4-look data has ≈256 looks, not 4', () => {
  const W = 1024, native = image(W, W, 4);
  const o = new Float32Array(128 * 128);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
    let s = 0;
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) s += native[(y * 8 + j) * W + x * 8 + i];
    o[y * 128 + x] = s / 64;
  }
  within(estimateLocalENL(o, 128, 128), 256, 0.3, 'overview');
});

test('texture over half the scene does not pull the estimate down', () => {
  // Left half homogeneous, right half strongly textured (a 4:1 checker at window scale).
  const d = image(256, 256, 4, (x, y) => (x < 128 ? 0.1 : (((x >> 2) + (y >> 2)) & 1 ? 0.4 : 0.1)));
  within(estimateLocalENL(d, 256, 256), 4, 0.3, 'half textured');
});

test('windows touching nodata are skipped; the rest still give the answer', () => {
  const d = image(256, 256, 4);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 100; x++) d[y * 256 + x] = x % 2 ? NaN : 0;
  within(estimateLocalENL(d, 256, 256), 4, 0.25, 'with nodata');
});

test('not power (dB values, all nodata, tiny tiles): null', () => {
  const db = Float32Array.from(image(256, 256, 4), (v) => 10 * Math.log10(v));
  assert.equal(estimateLocalENL(db, 256, 256), null);
  assert.equal(estimateLocalENL(new Float32Array(256 * 256), 256, 256), null);
  assert.equal(estimateLocalENL(image(16, 16, 4), 16, 16), null);
  assert.equal(estimateLocalENL(null, 0, 0), null);
});

test('levelENL: median of the tiles, snapped to half-octaves, clamped', () => {
  assert.equal(levelENL([]), 4);
  assert.equal(levelENL([null, NaN], 7), 7);
  assert.equal(levelENL([3.7, 4.2, 4.4]), 4);
  assert.equal(levelENL([4.2, 3.9, 300]), 4);                       // one odd tile does not move it
  assert.ok(Math.abs(levelENL([5.5, 5.6, 5.9]) - Math.SQRT2 * 4) < 1e-9);
  assert.equal(levelENL([0.2]), 1);
  assert.equal(levelENL([1e9]), 4096);
});

test('levelENL: small changes in the estimates leave it where it was', () => {
  assert.equal(levelENL([15.1, 16.4, 17.0]), levelENL([15.6, 16.0, 17.9, 16.2]));
});

await run();
