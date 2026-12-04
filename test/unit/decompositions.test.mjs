/**
 * Polarimetric decompositions (sar-composites.js): Pauli and Freeman-Durden
 * from the full covariance. Covariances are synthesised from known scattering
 * parameters and the decomposition must hand those parameters back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  freemanDurden, pauliPowers, computeRGBBands, getAvailableComposites, pickDefaultDataset,
  getRequiredComplexDatasets, SAR_COMPOSITES,
} from '../../src/utils/sar-composites.js';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

/** Freeman & Durden 1998 forward model. α, β are [re, im]. */
function fdModel({ fs = 0, fd = 0, fv = 0, alpha = [-1, 0], beta = [1, 0] }) {
  const a2 = alpha[0] ** 2 + alpha[1] ** 2;
  const b2 = beta[0] ** 2 + beta[1] ** 2;
  return {
    c11: fs * b2 + fd * a2 + fv,
    c22: fv / 3,
    c33: fs + fd + fv,
    re: fs * beta[0] + fd * alpha[0] + fv / 3,
    im: fs * beta[1] + fd * alpha[1],
  };
}
const run = (m) => freemanDurden(m.c11, m.c22, m.c33, m.re, m.im);

test('Freeman-Durden: pure volume is all volume, 8·fv/3', () => {
  const { Ps, Pd, Pv } = run(fdModel({ fv: 0.3 }));
  near(Pv, 0.8);
  near(Ps, 0, 1e-12);
  near(Pd, 0, 1e-12);
});

test('Freeman-Durden: surface-dominant mix recovers fs, β, fd, fv (α = −1)', () => {
  const p = { fs: 0.5, beta: [1.6, 0], fd: 0.04, alpha: [-1, 0], fv: 0.09 };
  const { Ps, Pd, Pv } = run(fdModel(p));
  near(Ps, p.fs * (1 + 1.6 ** 2));
  near(Pd, p.fd * 2);
  near(Pv, 8 * p.fv / 3);
});

test('Freeman-Durden: double-bounce-dominant mix recovers fd, complex α, fs, fv (β = 1)', () => {
  const p = { fs: 0.03, beta: [1, 0], fd: 0.6, alpha: [-0.7, 0.3], fv: 0.06 };
  const { Ps, Pd, Pv } = run(fdModel(p));
  near(Pd, p.fd * (1 + 0.49 + 0.09));
  near(Ps, p.fs * 2);
  near(Pv, 8 * p.fv / 3);
});

test('Freeman-Durden: the three powers always sum to the span', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 500; i++) {
    const c11 = rnd(), c22 = rnd() * 0.4, c33 = rnd();
    const lim = Math.sqrt(c11 * c33) * 1.3;   // some pixels are not realisable
    const re = (rnd() * 2 - 1) * lim, im = (rnd() * 2 - 1) * lim;
    const { Ps, Pd, Pv } = freemanDurden(c11, c22, c33, re, im);
    assert.ok(Ps >= 0 && Pd >= 0 && Pv >= 0);
    near(Ps + Pd + Pv, c11 + 2 * c22 + c33, 1e-9);
  }
});

test('Freeman-Durden: cross-pol larger than the model allows → all volume', () => {
  const r = freemanDurden(0.1, 0.05, 0.4, 0.02, 0);   // 3·C22 > C11
  assert.deepEqual([r.Ps, r.Pd], [0, 0]);
  near(r.Pv, 0.1 + 0.1 + 0.4);
});

test('Freeman-Durden: the audit case — volume is 8·C22, not 6·C22', () => {
  const { Pv } = freemanDurden(1, 0.1, 1, 0.5, 0);
  near(Pv, 0.8);
});

test('Pauli: matches |HH±VV|²/2 and 2|HV|² of a single scatterer', () => {
  // SHH = 1, SVV = -0.5+0.5i, SHV = 0.2  →  C13 = SHH·conj(SVV) = -0.5-0.5i
  const hh = [1, 0], vv = [-0.5, 0.5], hv = 0.2;
  const c11 = 1, c33 = 0.5, c22 = hv * hv, re = hh[0] * vv[0] + hh[1] * vv[1];
  const p = pauliPowers(c11, c22, c33, re);
  near(p.dbl, ((hh[0] - vv[0]) ** 2 + (hh[1] - vv[1]) ** 2) / 2);
  near(p.odd, ((hh[0] + vv[0]) ** 2 + (hh[1] + vv[1]) ** 2) / 2);
  near(p.vol, 2 * hv * hv);
  near(p.dbl + p.vol + p.odd, c11 + 2 * c22 + c33);
});

test('Pauli: in-phase co-pol is odd bounce, anti-phase is even bounce', () => {
  assert.equal(pauliPowers(1, 0, 1, 1).dbl, 0);
  assert.equal(pauliPowers(1, 0, 1, 1).odd, 2);
  assert.equal(pauliPowers(1, 0, 1, -1).odd, 0);
  assert.equal(pauliPowers(1, 0, 1, -1).dbl, 2);
});

test('computeRGBBands: R = double-bounce, G = volume, B = surface; nodata stays 0', () => {
  const m = fdModel({ fs: 0.5, beta: [1.6, 0], fd: 0.04, fv: 0.09 });
  const bands = {
    HHHH: Float32Array.of(m.c11, 0, NaN),
    HVHV: Float32Array.of(m.c22, 0, NaN),
    VVVV: Float32Array.of(m.c33, 0, NaN),
    HHVV_re: Float32Array.of(m.re, 0, NaN),
    HHVV_im: Float32Array.of(m.im, 0, NaN),
  };
  const fd = computeRGBBands(bands, 'freeman-durden', 3, 3);
  near(fd.R[0], 0.08, 1e-5);
  near(fd.G[0], 0.24, 1e-5);
  near(fd.B[0], 0.5 * (1 + 2.56), 1e-5);
  const pauli = computeRGBBands(bands, 'pauli', 3, 3);
  near(pauli.R[0] + pauli.G[0] + pauli.B[0], m.c11 + 2 * m.c22 + m.c33, 1e-5);
  for (const out of [fd, pauli]) {
    for (const ch of ['R', 'G', 'B']) assert.deepEqual([out[ch][1], out[ch][2]], [0, 0]);
  }
});

test('computeRGBBands: no cross term → empty tile, never a power-only stand-in', () => {
  const bands = { HHHH: Float32Array.of(1), HVHV: Float32Array.of(0.1), VVVV: Float32Array.of(1) };
  for (const id of ['pauli', 'freeman-durden']) {
    const out = computeRGBBands(bands, id, 1, 1);
    assert.deepEqual([out.R[0], out.G[0], out.B[0]], [0, 0, 0]);
  }
});

test('menu: decompositions need HHVV on the selected frequency', () => {
  const ds = (frequency, pols) => pols.map(polarization => ({ frequency, polarization }));
  const quadA = ds('A', ['HHHH', 'HVHV', 'VHVH', 'VVVV', 'HHVV', 'HHHV']);
  const dualB = ds('B', ['HHHH', 'HVHV', 'HHHV']);
  const ids = (list) => list.map(c => c.id);

  assert.deepEqual(ids(getAvailableComposites([...quadA, ...dualB], 'A')),
    ['hh-hv-vv', 'pauli', 'dual-pol-v', 'dual-pol-h', 'freeman-durden', 'dual-pol-h-alpha-gamma']);
  assert.deepEqual(ids(getAvailableComposites([...quadA, ...dualB], 'B')),
    ['dual-pol-h', 'dual-pol-h-alpha-gamma']);
  // H/α/A needs every off-diagonal term, HVVV included
  assert.ok(!ids(getAvailableComposites(quadA, 'A')).includes('h-alpha-entropy'));
  assert.ok(ids(getAvailableComposites([...quadA, ...ds('A', ['HVVV'])], 'A')).includes('h-alpha-entropy'));
  // Quad-pol powers without the off-diagonal terms (isFullCovariance = false)
  assert.deepEqual(ids(getAvailableComposites(ds('A', ['HHHH', 'HVHV', 'VVVV']), 'A')),
    ['hh-hv-vv', 'dual-pol-h']);
  assert.deepEqual(getRequiredComplexDatasets('pauli'), ['HHVV']);
  assert.equal(SAR_COMPOSITES['pauli-power'], undefined);
});

test('default dataset: frequency A (B is the overview, not a choice)', () => {
  const ds = (frequency, pols) => pols.map(polarization => ({ frequency, polarization }));
  const quadA = ds('A', ['HHHV', 'HHHH', 'HVHV', 'VHVH', 'VVVV', 'HHVV']);
  const dualA = ds('A', ['HHHH', 'HVHV']);
  const dualB = ds('B', ['HHHH', 'HVHV']);
  assert.deepEqual(pickDefaultDataset([...quadA, ...dualB]), { frequency: 'A', polarization: 'HHHH' });
  assert.deepEqual(pickDefaultDataset([...dualB, ...dualA]), dualA[0]);
  assert.deepEqual(pickDefaultDataset(ds('A', ['VVVV', 'VHVH'])), { frequency: 'A', polarization: 'VVVV' });
  assert.deepEqual(pickDefaultDataset(dualB), dualB[0]);
  assert.equal(pickDefaultDataset([]), undefined);
});
