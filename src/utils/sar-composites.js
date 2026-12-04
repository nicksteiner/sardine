/**
 * SAR RGB Composite Presets
 *
 * Standard SAR polarimetric color combinations for GCOV power data.
 * GCOV datasets contain backscatter power values:
 *   HHHH = |HH|², HVHV = |HV|², VHVH = |VH|², VVVV = |VV|²
 *
 * Off-diagonal terms (complex):
 *   HHVV = <SHH·SVV*> — stored as CFloat32 in NISAR, de-interleaved
 *   to HHVV_re (real) and HHVV_im (imaginary) by the loader.
 *
 * Includes Cloude-Pottier H/Alpha/Entropy decomposition (eigenanalysis of
 * the 3×3 coherency matrix T3 derived from the full covariance matrix C3).
 */

import { createStretchFn } from './stretch.js';
import { toDb } from './stats.js';
import { computeHAlphaGPU, canUseGPUHAlpha } from '../gpu/polsar-compute.js';

/**
 * Colorblind-safe color matrices for RGB composites.
 * Each matrix maps [dataR, dataG, dataB] → [displayR, displayG, displayB].
 * Rows = output channels, columns = input channels.
 */
export const COLORBLIND_MATRICES = {
  // Deuteranopia / Protanopia (red-green): Orange / Blue / Light
  deuteranopia: [
    [1.0, 0.0, 0.85],   // displayR = 1.0*R + 0.0*G + 0.85*B
    [0.5, 0.35, 0.85],  // displayG = 0.5*R + 0.35*G + 0.85*B
    [0.0, 1.0, 0.75],   // displayB = 0.0*R + 1.0*G + 0.75*B
  ],
  protanopia: [
    [1.0, 0.0, 0.85],
    [0.5, 0.35, 0.85],
    [0.0, 1.0, 0.75],
  ],
  // Tritanopia (blue-yellow): Red / Green / Magenta
  tritanopia: [
    [1.0, 0.1, 0.7],    // displayR
    [0.1, 1.0, 0.0],    // displayG
    [0.1, 0.1, 0.7],    // displayB
  ],
};

/**
 * Freeman-Durden three-component decomposition of one pixel.
 *
 * Freeman & Durden 1998 (IEEE TGRS 36(3), 963–973), solved as in PolSARpro's
 * `freeman_decomposition`. The model, with reflection symmetry assumed:
 *
 *   <|SHH|²>     = fs·|β|² + fd·|α|² + fv
 *   <|SVV|²>     = fs      + fd      + fv
 *   <SHH·SVV*>   = fs·β    + fd·α    + fv/3
 *   <|SHV|²>     =                     fv/3
 *
 * so the volume term comes straight from cross-pol (fv = 3·<|SHV|²>), and the
 * remaining three equations hold four unknowns. The sign of the residual
 * Re<SHH·SVV*> picks the dominant mechanism and fixes one of them: α = −1
 * (surface dominant) or β = 1 (double-bounce dominant).
 *
 *   Ps = fs·(1 + |β|²)    Pd = fd·(1 + |α|²)    Pv = 8·fv/3
 *
 * Ps + Pd + Pv equals the span <|SHH|²> + 2<|SHV|²> + <|SVV|²> exactly.
 *
 * Two departures from the paper, both for pixels the model cannot fit:
 *  - volume larger than a co-pol power (negative residual): all of the span is
 *    reported as volume, so power is conserved (PolSARpro reports 8·fv/3 there);
 *  - |<SHH·SVV*>|² > <|SHH|²>·<|SVV|²> after volume removal (not a realisable
 *    covariance): the cross term is scaled back onto the limit, as PolSARpro does.
 *
 * @param {number} c11 - <|SHH|²>          (HHHH)
 * @param {number} c22 - <|SHV|²>          (HVHV)
 * @param {number} c33 - <|SVV|²>          (VVVV)
 * @param {number} c13re - Re<SHH·SVV*>    (Re HHVV)
 * @param {number} c13im - Im<SHH·SVV*>    (Im HHVV)
 * @returns {{Ps: number, Pd: number, Pv: number}} surface, double-bounce, volume power
 */
export function freemanDurden(c11, c22, c33, c13re, c13im) {
  const span = c11 + 2 * c22 + c33;
  if (!(span > 1e-20)) return { Ps: 0, Pd: 0, Pv: 0 };

  const fv = 3 * c22;
  const hh = c11 - fv;
  const vv = c33 - fv;
  if (hh <= 0 || vv <= 0) return { Ps: 0, Pd: 0, Pv: span };

  let re = c13re - c22;   // fv/3
  let im = c13im;
  let mag2 = re * re + im * im;
  const limit = hh * vv;
  if (mag2 > limit) {
    const k = Math.sqrt(limit / mag2);
    re *= k;
    im *= k;
    mag2 = limit;
  }

  let Ps, Pd;
  if (re >= 0) {
    // Surface dominant, α = −1
    const fd = (limit - mag2) / (hh + vv + 2 * re);
    const fs = vv - fd;
    const bRe = (fd + re) / fs;
    const bIm = im / fs;
    Ps = fs * (1 + bRe * bRe + bIm * bIm);
    Pd = 2 * fd;
  } else {
    // Double-bounce dominant, β = 1
    const fs = (limit - mag2) / (hh + vv - 2 * re);
    const fd = vv - fs;
    const aRe = (re - fs) / fd;
    const aIm = im / fd;
    Pd = fd * (1 + aRe * aRe + aIm * aIm);
    Ps = 2 * fs;
  }

  return { Ps: Math.max(Ps, 0), Pd: Math.max(Pd, 0), Pv: (8 * fv) / 3 };
}

/**
 * Pauli powers of one pixel from the covariance terms.
 *
 *   |SHH − SVV|²/2 = (C11 + C33 − 2·Re C13)/2    even bounce
 *   2·|SHV|²       = 2·C22                        volume / rotated dihedral
 *   |SHH + SVV|²/2 = (C11 + C33 + 2·Re C13)/2    odd bounce
 *
 * The three sum to the span. Noise-subtracted GCOV can push a difference
 * slightly below zero; those are clamped.
 *
 * @returns {{dbl: number, vol: number, odd: number}}
 */
export function pauliPowers(c11, c22, c33, c13re) {
  const co = c11 + c33;
  return {
    dbl: Math.max((co - 2 * c13re) / 2, 0),
    vol: 2 * c22,
    odd: Math.max((co + 2 * c13re) / 2, 0),
  };
}

/**
 * Run a per-pixel decomposition over a tile.
 * R = double-bounce, G = volume, B = surface — the usual colour convention.
 * Pixels with no co-pol/cross-pol data stay 0 (nodata).
 *
 * @param {Object} bands - {HHHH, HVHV, VVVV, HHVV_re, HHVV_im} Float32Arrays
 * @param {(c11, c22, c33, re, im) => [number, number, number]} pixel
 * @returns {{R: Float32Array, G: Float32Array, B: Float32Array}}
 */
function decomposeTile(bands, pixel) {
  const hh = bands['HHHH'];
  const hv = bands['HVHV'];
  const vv = bands['VVVV'];
  const re = bands['HHVV_re'];
  const im = bands['HHVV_im'];
  const n = hh.length;
  const R = new Float32Array(n);
  const G = new Float32Array(n);
  const B = new Float32Array(n);
  // Without the cross term there is nothing to decompose: leave the tile empty
  // instead of drawing a power-only picture under a decomposition's name.
  if (!hv || !vv || !re) return { R, G, B };

  for (let i = 0; i < n; i++) {
    const c11 = hh[i];
    const c22 = hv[i];
    const c33 = vv[i];
    if (!(c11 > 0) || !(c33 > 0) || !(c22 >= 0)) continue;   // nodata (0 or NaN)
    const out = pixel(c11, c22, c33, re[i] || 0, im ? im[i] || 0 : 0);
    R[i] = out[0];
    G[i] = out[1];
    B[i] = out[2];
  }
  return { R, G, B };
}

const computeFreemanDurdenRGB = (bands) => decomposeTile(bands, (c11, c22, c33, re, im) => {
  const { Ps, Pd, Pv } = freemanDurden(c11, c22, c33, re, im);
  return [Pd, Pv, Ps];
});

const computePauliRGB = (bands) => decomposeTile(bands, (c11, c22, c33, re) => {
  const { dbl, vol, odd } = pauliPowers(c11, c22, c33, re);
  return [dbl, vol, odd];
});

/**
 * Cloude-Pottier H/Alpha/Entropy decomposition.
 *
 * Eigenanalysis of the 3×3 coherency matrix T3, derived from the covariance
 * matrix C3 via the Pauli basis transformation:
 *   T = U · C · U†,  U = (1/√2) [[1,0,1],[1,0,-1],[0,√2,0]]
 *
 * Outputs per pixel:
 *   H  — Entropy (0–1):     randomness of scattering mechanism
 *   α  — Alpha angle (0–90°): dominant scattering type
 *   A  — Anisotropy (0–1):   relative importance of 2nd vs 3rd mechanism
 *
 * Reference: Cloude & Pottier 1997, IEEE TGRS 35(1).
 *
 * @param {number} c11 - HHHH (|SHH|²)
 * @param {number} c12re - Re(HHHV)
 * @param {number} c12im - Im(HHHV)
 * @param {number} c13re - Re(HHVV)
 * @param {number} c13im - Im(HHVV)
 * @param {number} c22 - HVHV (|SHV|²)
 * @param {number} c23re - Re(HVVV)
 * @param {number} c23im - Im(HVVV)
 * @param {number} c33 - VVVV (|SVV|²)
 * @returns {{H: number, alpha: number, A: number}}
 */
function hAlphaDecomposition(c11, c12re, c12im, c13re, c13im, c22, c23re, c23im, c33) {
  // ── Build coherency matrix T3 from covariance C3 ──────────────────
  // T = U · C · U† with Pauli basis transformation
  const SQRT2 = Math.SQRT2;
  const t11 = (c11 + c33 + 2 * c13re) / 2;
  const t12re = (c11 - c33) / 2;
  const t12im = -c13im;
  const t13re = (c12re + c23re) / SQRT2;
  const t13im = (c12im - c23im) / SQRT2;
  const t22 = (c11 + c33 - 2 * c13re) / 2;
  const t23re = (c12re - c23re) / SQRT2;
  const t23im = (c12im + c23im) / SQRT2;
  const t33 = c22;

  const trace = t11 + t22 + t33;
  if (trace <= 1e-20) return { H: 0, alpha: 0, A: 0 };

  // ── Eigenvalues via Cardano's trigonometric method ─────────────────
  // Characteristic eq: λ³ - trace·λ² + s2·λ - det = 0
  // All 3 roots real (Hermitian matrix guaranteed)
  const absT12sq = t12re * t12re + t12im * t12im;
  const absT13sq = t13re * t13re + t13im * t13im;
  const absT23sq = t23re * t23re + t23im * t23im;

  const m = trace / 3;
  const d11 = t11 - m;
  const d22 = t22 - m;
  const d33 = t33 - m;

  // p = tr((T - m·I)²) / 6
  const p = (d11 * d11 + d22 * d22 + d33 * d33 + 2 * (absT12sq + absT13sq + absT23sq)) / 6;

  if (p <= 1e-30) {
    // Degenerate: all eigenvalues equal → max entropy, undefined alpha
    return { H: 1, alpha: 45, A: 0 };
  }

  // q = det(T - m·I) / 2
  const reT12T23T13conj = (t12re * t23re - t12im * t23im) * t13re
                        + (t12re * t23im + t12im * t23re) * t13im;
  const detShifted = d11 * (d22 * d33 - absT23sq)
                   - absT12sq * d33 - absT13sq * d22
                   + 2 * reT12T23T13conj;
  const q = detShifted / 2;

  const p32 = p * Math.sqrt(p);
  const r = Math.max(-1, Math.min(1, q / p32));  // clamp for numerics
  const phi = Math.acos(r) / 3;
  const sqrtP = Math.sqrt(p);

  let l1 = m + 2 * sqrtP * Math.cos(phi);
  let l2 = m + 2 * sqrtP * Math.cos(phi - 2.094395102393195);  // -2π/3
  let l3 = m + 2 * sqrtP * Math.cos(phi + 2.094395102393195);  // +2π/3

  // Sort descending: l1 ≥ l2 ≥ l3
  if (l1 < l2) { const tmp = l1; l1 = l2; l2 = tmp; }
  if (l1 < l3) { const tmp = l1; l1 = l3; l3 = tmp; }
  if (l2 < l3) { const tmp = l2; l2 = l3; l3 = tmp; }

  // Clamp negative eigenvalues (numerical noise)
  l1 = Math.max(l1, 0);
  l2 = Math.max(l2, 0);
  l3 = Math.max(l3, 0);

  const span = l1 + l2 + l3;
  if (span <= 1e-20) return { H: 0, alpha: 0, A: 0 };

  // ── Eigenvectors via cofactor method ──────────────────────────────
  // For each λi, eigenvector from first column of adj(T - λi·I):
  //   v0 = (t22-λ)(t33-λ) - |t23|²          [real]
  //   v1 = t13*·t23 - t12*·(t33-λ)           [complex]
  //   v2 = t12*·t23* - t13*·(t22-λ)          [complex]
  // Alpha angle: αi = acos(|v0| / ||v||)

  const lambdas = [l1, l2, l3];
  const alphas = new Array(3);

  for (let k = 0; k < 3; k++) {
    const lam = lambdas[k];

    // v0 (real)
    const v0 = (t22 - lam) * (t33 - lam) - absT23sq;

    // v1 = conj(t13)·t23 - conj(t12)·(t33-λ)
    // conj(t13)·t23 = (t13re - i·t13im)(t23re + i·t23im)
    //               = (t13re·t23re + t13im·t23im) + i·(t13re·t23im - t13im·t23re)
    const v1re = (t13re * t23re + t13im * t23im) - t12re * (t33 - lam);
    const v1im = (t13re * t23im - t13im * t23re) + t12im * (t33 - lam);

    // v2 = conj(t12)·conj(t23) - conj(t13)·(t22-λ)
    // conj(t12)·conj(t23) = (t12re - i·t12im)(t23re - i·t23im)
    //                      = (t12re·t23re + t12im·t23im) - i·(t12re·t23im - t12im·t23re) ... wait

    // Actually: conj(t12)·conj(t23) = (t12re - i·t12im)(t23re - i·t23im)
    //   re: t12re·t23re + t12im·t23im (wait, minus times minus...)
    //   re: t12re·t23re - t12im·(-t23im) = t12re·t23re + t12im·t23im  ... no
    //   (a-bi)(c-di) = (ac - bd) - i(ad + bc) ... wait no:
    //   (a-bi)(c-di) = ac - adi - bci + bdi² = (ac-bd) - i(ad+bc)

    // Hmm, let me be careful:
    // (t12re - i·t12im)(t23re - i·t23im)
    // = t12re·t23re - i·t12re·t23im - i·t12im·t23re + i²·t12im·t23im
    // = (t12re·t23re - t12im·t23im) - i·(t12re·t23im + t12im·t23re)
    const v2re = (t12re * t23re - t12im * t23im) - t13re * (t22 - lam);
    const v2im = -(t12re * t23im + t12im * t23re) + t13im * (t22 - lam);

    const normSq = v0 * v0 + v1re * v1re + v1im * v1im + v2re * v2re + v2im * v2im;

    if (normSq > 1e-30) {
      const cosAlpha = Math.abs(v0) / Math.sqrt(normSq);
      alphas[k] = Math.acos(Math.min(1, cosAlpha)) * (180 / Math.PI); // degrees
    } else {
      // Degenerate eigenvector — use fallback from other cofactor columns
      alphas[k] = 45; // isotropic assumption
    }
  }

  // ── Pseudo-probabilities & derived parameters ─────────────────────
  const p1 = l1 / span;
  const p2 = l2 / span;
  const p3 = l3 / span;

  // Entropy: H = -Σ pi·log₃(pi),  range [0, 1]
  const LOG3 = Math.log(3);
  let H = 0;
  if (p1 > 1e-10) H -= p1 * Math.log(p1) / LOG3;
  if (p2 > 1e-10) H -= p2 * Math.log(p2) / LOG3;
  if (p3 > 1e-10) H -= p3 * Math.log(p3) / LOG3;

  // Mean alpha angle: ᾱ = Σ pi·αi,  range [0°, 90°]
  const alpha = p1 * alphas[0] + p2 * alphas[1] + p3 * alphas[2];

  // Anisotropy: A = (λ2 - λ3) / (λ2 + λ3),  range [0, 1]
  const A = (l2 + l3 > 1e-20) ? (l2 - l3) / (l2 + l3) : 0;

  return { H, alpha, A };
}

/**
 * Compute H/Alpha/Entropy RGB bands for an entire tile.
 *
 * Convention: R = Entropy (H), G = Alpha (α), B = Anisotropy (A)
 * H ∈ [0, 1], α ∈ [0°, 90°], A ∈ [0, 1]
 *
 * @param {Object} bands - {HHHH, HVHV, VVVV, HHHV_re, HHHV_im, HHVV_re, HHVV_im, HVVV_re, HVVV_im}
 * @returns {{R: Float32Array, G: Float32Array, B: Float32Array}}
 */
function computeHAlphaEntropyRGB(bands) {
  const c11 = bands['HHHH'];
  const c22 = bands['HVHV'];
  const c33 = bands['VVVV'];
  const c12re = bands['HHHV_re'];
  const c12im = bands['HHHV_im'];
  const c13re = bands['HHVV_re'];
  const c13im = bands['HHVV_im'];
  const c23re = bands['HVVV_re'];
  const c23im = bands['HVVV_im'];
  const n = c11.length;

  const R = new Float32Array(n);  // H (entropy)
  const G = new Float32Array(n);  // α (alpha angle)
  const B = new Float32Array(n);  // A (anisotropy)

  for (let i = 0; i < n; i++) {
    const hh = c11[i];
    const hv = c22[i];
    const vv = c33[i];

    if (hh <= 0 && hv <= 0 && vv <= 0) continue; // nodata

    const { H, alpha, A } = hAlphaDecomposition(
      hh,
      c12re ? c12re[i] : 0, c12im ? c12im[i] : 0,
      c13re ? c13re[i] : 0, c13im ? c13im[i] : 0,
      hv,
      c23re ? c23re[i] : 0, c23im ? c23im[i] : 0,
      vv
    );

    R[i] = H;
    G[i] = alpha;
    B[i] = A;
  }

  return { R, G, B };
}

/**
 * Dual-pol H/Alpha decomposition from 2×2 covariance matrix C2.
 *
 * C2 = [[C11, C12], [C12*, C22]]  where C11=HHHH, C22=HVHV, C12=HHHV
 *
 * Eigenvalues via quadratic formula (closed-form, no Cardano needed).
 * Entropy uses log base 2 (2 eigenvalues), not log base 3.
 *
 * @param {number} c11 - HHHH (|SHH|²)
 * @param {number} c12re - Re(HHHV)
 * @param {number} c12im - Im(HHHV)
 * @param {number} c22 - HVHV (|SHV|²)
 * @returns {{ H: number, alpha: number }}
 */
function dualPolHAlphaDecomposition(c11, c12re, c12im, c22) {
  const trace = c11 + c22;
  if (trace <= 1e-20) return { H: NaN, alpha: NaN };

  const diff = (c11 - c22) / 2;
  const absC12sq = c12re * c12re + c12im * c12im;
  const disc = Math.sqrt(diff * diff + absC12sq);

  let l1 = trace / 2 + disc;
  let l2 = trace / 2 - disc;
  l1 = Math.max(l1, 0);
  l2 = Math.max(l2, 0);

  const span = l1 + l2;
  if (span <= 1e-20) return { H: NaN, alpha: NaN };

  // Pseudo-probabilities
  const p1 = l1 / span;
  const p2 = l2 / span;

  // Entropy: H = -Σ pi·log₂(pi),  log base 2 for 2×2
  const LN2 = Math.log(2);
  let H = 0;
  if (p1 > 1e-10) H -= p1 * Math.log(p1) / LN2;
  if (p2 > 1e-10) H -= p2 * Math.log(p2) / LN2;

  // Eigenvectors: for eigenvalue λ, v = [l - C22, C12*]
  // Alpha = acos(|v0| / ||v||) where v0 is the co-pol component
  // Eigenvector for l1: v = [l1 - c22, c12re, -c12im]  (conjugate of C12)
  const v0_1 = l1 - c22;
  const normSq1 = v0_1 * v0_1 + absC12sq;
  const alpha1 = normSq1 > 1e-30
    ? Math.acos(Math.min(1, Math.abs(v0_1) / Math.sqrt(normSq1))) * (180 / Math.PI)
    : 45;

  const v0_2 = l2 - c22;
  const normSq2 = v0_2 * v0_2 + absC12sq;
  const alpha2 = normSq2 > 1e-30
    ? Math.acos(Math.min(1, Math.abs(v0_2) / Math.sqrt(normSq2))) * (180 / Math.PI)
    : 45;

  const alpha = p1 * alpha1 + p2 * alpha2;

  return { H, alpha };
}

/**
 * Compute dual-pol H/Alpha/Gamma RGB for an entire tile.
 *
 * R = H (entropy, [0,1]),  G = α (alpha °, [0,90]),  B = γ (coherence, [0,1])
 * Gamma (B channel) comes from auxiliary interferometric coherence data.
 * If no coherence is available, B channel is zero.
 *
 * @param {Object} bands - {HHHH, HVHV, HHHV_re, HHHV_im, _coherence?}
 * @returns {{ R: Float32Array, G: Float32Array, B: Float32Array }}
 */
function computeDualPolHAlphaGammaRGB(bands) {
  const c11 = bands['HHHH'];
  const c22 = bands['HVHV'];
  const c12re = bands['HHHV_re'];
  const c12im = bands['HHHV_im'];
  const coherence = bands['_coherence'];
  const n = c11.length;

  const R = new Float32Array(n);  // H
  const G = new Float32Array(n);  // α
  const B = new Float32Array(n);  // γ

  for (let i = 0; i < n; i++) {
    if (c11[i] <= 0 && c22[i] <= 0) continue; // nodata

    const { H, alpha } = dualPolHAlphaDecomposition(
      c11[i], c12re[i], c12im[i], c22[i]
    );

    if (!isNaN(H)) {
      R[i] = H;
      G[i] = alpha;
    }
    if (coherence) B[i] = coherence[i];
  }

  return { R, G, B };
}

/**
 * SAR composite preset definitions
 * Each preset maps R/G/B channels to polarization datasets or formulas.
 */
export const SAR_COMPOSITES = {
  'hh-hv-vv': {
    name: 'HH / HV / VV',
    description: 'Standard quad-pol RGB',
    required: ['HHHH', 'HVHV', 'VVVV'],
    channels: {
      R: { dataset: 'HHHH' },
      G: { dataset: 'HVHV' },
      B: { dataset: 'VVVV' },
    },
  },
  'pauli': {
    name: 'Pauli',
    description: 'Pauli basis from the full covariance: even bounce / volume / odd bounce',
    required: ['HHHH', 'HVHV', 'VVVV'],
    requiredComplex: ['HHVV'],
    computeAll: true,
    formula: computePauliRGB,
    channelLabels: { R: '|HH−VV|²/2', G: '2·|HV|²', B: '|HH+VV|²/2' },
  },
  'dual-pol-v': {
    name: 'VV / VH / VV÷VH',
    description: 'Dual-pol V-transmit (Sentinel-1 style)',
    required: ['VVVV', 'VHVH'],
    channels: {
      R: { dataset: 'VVVV' },
      G: { dataset: 'VHVH' },
      B: {
        formula: (bands) => {
          const vv = bands['VVVV'];
          const vh = bands['VHVH'];
          const result = new Float32Array(vv.length);
          for (let i = 0; i < vv.length; i++) {
            result[i] = vv[i] / Math.max(vh[i], 1e-10);
          }
          return result;
        },
        datasets: ['VVVV', 'VHVH'],
        label: 'VV/VH',
      },
    },
  },
  'dual-pol-h': {
    name: 'HH / HV / HH÷HV',
    description: 'Dual-pol H-transmit',
    required: ['HHHH', 'HVHV'],
    channels: {
      R: { dataset: 'HHHH' },
      G: { dataset: 'HVHV' },
      B: {
        formula: (bands) => {
          const hh = bands['HHHH'];
          const hv = bands['HVHV'];
          const result = new Float32Array(hh.length);
          for (let i = 0; i < hh.length; i++) {
            result[i] = hh[i] / Math.max(hv[i], 1e-10);
          }
          return result;
        },
        datasets: ['HHHH', 'HVHV'],
        label: 'HH/HV',
      },
    },
  },
  'freeman-durden': {
    name: 'Freeman-Durden',
    description: 'Three-component model fit: double-bounce / volume / surface power',
    required: ['HHHH', 'HVHV', 'VVVV'],
    requiredComplex: ['HHVV'],
    computeAll: true,
    formula: computeFreemanDurdenRGB,
    channelLabels: { R: 'Pd (dbl-bounce)', G: 'Pv (volume)', B: 'Ps (surface)' },
  },
  'h-alpha-entropy': {
    name: 'H / α / A (Cloude-Pottier)',
    description: 'Entropy / Alpha angle / Anisotropy eigendecomposition',
    required: ['HHHH', 'HVHV', 'VVVV'],
    requiredComplex: ['HHHV', 'HHVV', 'HVVV'],
    computeAll: true,
    gpuNative: true,  // Eigendecomp runs in GLSL fragment shader — no CPU math needed
    formula: computeHAlphaEntropyRGB,
    channelLabels: { R: 'H (entropy)', G: 'α (alpha °)', B: 'A (anisotropy)' },
    // H/α/A are normalized parameters, not power — disable dB scaling
    defaultUseDecibels: false,
    defaultContrastLimits: { R: [0, 1], G: [0, 90], B: [0, 1] },
  },
  'dual-pol-h-alpha-gamma': {
    name: 'H / α / γ (dual-pol)',
    description: 'Dual-pol entropy / alpha from 2×2 C2 + interferometric coherence',
    required: ['HHHH', 'HVHV'],
    requiredComplex: ['HHHV'],
    computeAll: true,
    gpuNative: true,
    needsAuxCoherence: true,  // γ comes from external GUNW file
    formula: computeDualPolHAlphaGammaRGB,
    channelLabels: { R: 'H (entropy)', G: 'α (alpha °)', B: 'γ (coherence)' },
    defaultUseDecibels: false,
    defaultContrastLimits: { R: [0, 1], G: [0, 90], B: [0, 1] },
  },
  // Multi-temporal: R/G/B come directly from 3 separate file loads.
  // Required uses sentinel values so getAvailableComposites never surfaces this preset
  // when scanning a single file's polarizations.
  'multi-temporal': {
    name: 'Multi-temporal RGB',
    description: 'Same dataset from 3 acquisitions mapped to R / G / B',
    required: ['__file_R__', '__file_G__', '__file_B__'],
    channels: {
      R: { dataset: 'R' },
      G: { dataset: 'G' },
      B: { dataset: 'B' },
    },
  },
};

/**
 * Auto-select the best composite preset based on available polarization datasets.
 * @param {Array<{frequency: string, polarization: string}>} availableDatasets
 * @returns {string|null} Composite ID or null if only 1 pol available
 */
export function autoSelectComposite(availableDatasets) {
  const pols = new Set(availableDatasets.map(d => d.polarization));

  // Default pattern: R=co-pol, G=cross-pol, B=co-pol/cross-pol (ratio)
  // H-transmit (NISAR primary, ALOS)
  if (pols.has('HHHH') && pols.has('HVHV')) {
    return 'dual-pol-h';
  }

  // V-transmit (Sentinel-1 style)
  if (pols.has('VVVV') && pols.has('VHVH')) {
    return 'dual-pol-v';
  }

  // Not enough bands for RGB
  return null;
}

/**
 * The dataset a freshly opened GCOV file should show first.
 *
 * Frequency A: the full-resolution grid, and where quad-pol covariance lives.
 * Frequency B is not offered as a choice — the loaders draw overview zoom from
 * it automatically (attachCoarseOverview in nisar-loader.js), so opening on A
 * is as quick as B used to be and still resolves to full detail on zoom.
 *
 * @param {Array<{frequency: string, polarization: string}>} datasets
 * @returns {Object|undefined} one of `datasets`
 */
export function pickDefaultDataset(datasets) {
  return datasets.find(d => d.frequency === 'A' && d.polarization === 'HHHH')
    || datasets.find(d => d.frequency === 'A')
    || datasets[0];
}

/**
 * Get the list of available composites for a set of polarizations.
 *
 * Pass `frequency` to list only what that one frequency can form: a composite
 * reads all its terms from a single grid, and NISAR's two frequencies often
 * carry different terms (quad-pol covariance on A, dual-pol on B). Presets that
 * need a complex off-diagonal term are listed only when the term is there.
 *
 * @param {Array<{frequency: string, polarization: string}>} availableDatasets
 * @param {string} [frequency]
 * @returns {Array<{id: string, name: string, description: string}>}
 */
export function getAvailableComposites(availableDatasets, frequency) {
  const pols = new Set(availableDatasets
    .filter(d => frequency == null || d.frequency === frequency)
    .map(d => d.polarization));

  return Object.entries(SAR_COMPOSITES)
    .filter(([, preset]) => !preset.hidden
      && preset.required.every(p => pols.has(p))
      && (preset.requiredComplex || []).every(p => pols.has(p)))
    .map(([id, preset]) => ({ id, name: preset.name, description: preset.description }));
}

/**
 * Get the unique dataset polarizations needed for a composite (real-valued).
 * @param {string} compositeId
 * @returns {string[]} List of polarization names (e.g. ['HHHH', 'HVHV', 'VVVV'])
 */
export function getRequiredDatasets(compositeId) {
  const preset = SAR_COMPOSITES[compositeId];
  if (!preset) return [];
  return preset.required;
}

/**
 * Initial per-channel contrast for an RGB composite from per-band stats
 * (powerBandStats shape, keyed by polarization) — mean±2σ per direct
 * channel, a window around the co/cross ratio for ratio channels.
 *
 * Limits live in the display domain. With dB on, use the dB-domain σ (SAR
 * power is ~log-normal, so a linear window converted to dB collapses to a
 * few dB and renders speckle-saturated), floored at ±3 dB because
 * overview-derived σ underestimates scene variance on large frames.
 *
 * @param {string} compositeId
 * @param {Object} bandStats  {POL: {mean_value, sample_stddev, mean_db, sample_stddev_db}}
 * @param {string[]} polNames  The composite's bands, co-pol first.
 * @param {boolean} useDb
 * @returns {{R: [number, number], G: [number, number], B: [number, number]} | null}
 */
export function rgbContrastFromBandStats(compositeId, bandStats, polNames, useDb) {
  const preset = SAR_COMPOSITES[compositeId];
  if (!preset?.channels || Object.keys(bandStats || {}).length === 0) return null;
  const ratioWindow = (s0, s1) => {
    if (!s0 || !s1) return [0, 1];
    const ratio = s0.mean_value / Math.max(s1.mean_value, 1e-10);
    return useDb ? [toDb(ratio, 0) - 5, toDb(ratio, 0) + 5] : [ratio * 0.3, ratio * 3];
  };
  const lims = {};
  for (const ch of ['R', 'G', 'B']) {
    const chDef = preset.channels[ch];
    if (chDef?.dataset && bandStats[chDef.dataset]) {
      const s = bandStats[chDef.dataset];
      const half = Math.max(2 * s.sample_stddev_db, 3);
      lims[ch] = useDb && Number.isFinite(s.mean_db)
        ? [s.mean_db - half, s.mean_db + half]
        : [Math.max(0, s.mean_value - 2 * s.sample_stddev), s.mean_value + 2 * s.sample_stddev];
    } else if (chDef?.datasets && chDef.datasets.length === 2) {
      lims[ch] = ratioWindow(bandStats[chDef.datasets[0]], bandStats[chDef.datasets[1]]);
    } else {
      // Formula channels (e.g. dual-pol ratio B) without declared datasets
      lims[ch] = ratioWindow(bandStats[polNames[0]], bandStats[polNames[1]]);
    }
  }
  return lims;
}

/**
 * Get the complex (off-diagonal) datasets needed for a composite.
 * @param {string} compositeId
 * @returns {string[]} List of complex term names (e.g. ['HHVV'])
 */
export function getRequiredComplexDatasets(compositeId) {
  const preset = SAR_COMPOSITES[compositeId];
  if (!preset) return [];
  return preset.requiredComplex || [];
}

/**
 * Compute RGB channel values from raw band data.
 *
 * @param {Object} bandData - Map of polarization name → Float32Array
 * @param {string} compositeId - Which composite preset to apply
 * @param {number} tileSize - Tile width (assumes square tile if numPixels not given)
 * @param {number} [numPixels] - Total pixel count (for non-square images)
 * @returns {{R: Float32Array, G: Float32Array, B: Float32Array}}
 */
export function computeRGBBands(bandData, compositeId, tileSize, numPixels) {
  const preset = SAR_COMPOSITES[compositeId];
  if (!preset) {
    throw new Error(`Unknown composite: ${compositeId}`);
  }

  if (numPixels === undefined) numPixels = tileSize * tileSize;

  // Decomposition presets compute all channels at once (e.g. Freeman-Durden)
  if (preset.computeAll && preset.formula) {
    return preset.formula(bandData);
  }

  const result = {};

  for (const channel of ['R', 'G', 'B']) {
    const chDef = preset.channels[channel];

    if (chDef.formula) {
      // Formula-based channel: pass all band data, get computed result
      result[channel] = chDef.formula(bandData);
    } else {
      // Direct dataset mapping
      const data = bandData[chDef.dataset];
      if (data) {
        result[channel] = data;
      } else {
        // Missing band — fill with zeros
        result[channel] = new Float32Array(numPixels);
      }
    }
  }

  return result;
}

/**
 * Async variant of computeRGBBands that uses WebGPU compute when available.
 * Falls back to synchronous CPU computation when GPU is unavailable.
 *
 * Currently accelerates: h-alpha-entropy (eigendecomposition is compute-heavy).
 *
 * @param {Object} bandData - Map of polarization name → Float32Array
 * @param {string} compositeId - Which composite preset to apply
 * @param {number} tileSize - Tile width (assumes square tile if numPixels not given)
 * @param {number} [numPixels] - Total pixel count (for non-square images)
 * @returns {Promise<{R: Float32Array, G: Float32Array, B: Float32Array}>}
 */
export async function computeRGBBandsAsync(bandData, compositeId, tileSize, numPixels) {
  if (numPixels === undefined) numPixels = tileSize * tileSize;

  // Try GPU path for H/Alpha/Entropy
  if (compositeId === 'h-alpha-entropy' && canUseGPUHAlpha()) {
    const gpuResult = await computeHAlphaGPU(bandData, numPixels);
    if (gpuResult) return gpuResult;
  }

  // Fallback to sync CPU path
  return computeRGBBands(bandData, compositeId, tileSize, numPixels);
}

/**
 * Create an RGBA ImageData from three RGB Float32Array bands.
 * Applies per-channel dB scaling, contrast stretch, and optional gamma/stretch mode.
 *
 * @param {{R: Float32Array, G: Float32Array, B: Float32Array}} bands
 * @param {number} width
 * @param {number} height
 * @param {number[]} contrastLimits - [min, max] applied uniformly to all channels
 * @param {boolean} useDecibels - Whether to apply 10*log10 before stretching
 * @param {number} gamma - Gamma exponent (default 1.0)
 * @param {string} stretchMode - Stretch mode (default 'linear')
 * @param {Uint8Array|null} dataMask - Optional mask array (NISAR 3-digit encoding)
 * @param {boolean} maskInvalid - Hide invalid (0) and fill (255) pixels
 * @param {boolean} maskLayoverShadow - Hide layover/shadow pixels (mask < 100)
 * @returns {ImageData}
 */
export function createRGBTexture(bands, width, height, contrastLimits, useDecibels, gamma = 1.0, stretchMode = 'linear', dataMask = null, maskInvalid = false, maskLayoverShadow = false, colorblindMode = 'off') {
  // Support per-channel contrast: {R: [min,max], G: [min,max], B: [min,max]}
  // or uniform: [min, max]
  const channelKeys = ['R', 'G', 'B'];
  const limits = {};
  if (Array.isArray(contrastLimits)) {
    const [min, max] = contrastLimits;
    for (const ch of channelKeys) {
      limits[ch] = [min, max];
    }
  } else {
    for (const ch of channelKeys) {
      limits[ch] = contrastLimits[ch] || [-25, 0];
    }
  }

  const numPixels = width * height;
  const rgba = new Uint8ClampedArray(numPixels * 4);
  const needsStretch = stretchMode !== 'linear' || gamma !== 1.0;
  const stretchFn = needsStretch ? createStretchFn(stretchMode, gamma) : null;
  const cvdMatrix = COLORBLIND_MATRICES[colorblindMode] || null;

  // Hoist per-channel invariants out of the hot loop
  const bandR = bands.R, bandG = bands.G, bandB = bands.B;
  const bandArr = [bandR, bandG, bandB];
  const chMin = [limits.R[0], limits.G[0], limits.B[0]];
  const invRange = [
    1 / (limits.R[1] - limits.R[0] || 1),
    1 / (limits.G[1] - limits.G[0] || 1),
    1 / (limits.B[1] - limits.B[0] || 1),
  ];
  // log10(x) = log2(x) * log10(2) — log2 is faster in JS engines
  const LOG10_2 = Math.log10(2);
  const hasMask = dataMask !== null;

  for (let i = 0; i < numPixels; i++) {
    const idx = i * 4;
    let anyValid = false;
    let v0 = 0, v1 = 0, v2 = 0;

    for (let c = 0; c < 3; c++) {
      const raw = bandArr[c][i];

      if (raw === 0 || raw !== raw) continue; // NaN: raw !== raw

      anyValid = true;

      let value;
      if (useDecibels) {
        const db = 10 * Math.log2(raw > 1e-10 ? raw : 1e-10) * LOG10_2;
        value = (db - chMin[c]) * invRange[c];
      } else {
        value = (raw - chMin[c]) * invRange[c];
      }

      if (value < 0) value = 0;
      else if (value > 1) value = 1;
      if (stretchFn !== null) value = stretchFn(value);
      if (c === 0) v0 = value;
      else if (c === 1) v1 = value;
      else v2 = value;
    }

    // Apply colorblind-safe color matrix
    if (cvdMatrix) {
      const r = v0, g = v1, b = v2;
      const m0 = cvdMatrix[0], m1 = cvdMatrix[1], m2 = cvdMatrix[2];
      v0 = Math.max(0, Math.min(1, m0[0] * r + m0[1] * g + m0[2] * b));
      v1 = Math.max(0, Math.min(1, m1[0] * r + m1[1] * g + m1[2] * b));
      v2 = Math.max(0, Math.min(1, m2[0] * r + m2[1] * g + m2[2] * b));
    }

    rgba[idx]     = (v0 * 255 + 0.5) | 0;
    rgba[idx + 1] = (v1 * 255 + 0.5) | 0;
    rgba[idx + 2] = (v2 * 255 + 0.5) | 0;

    let alpha = anyValid ? 255 : 0;
    if (hasMask) {
      const maskVal = dataMask[i];
      if (maskVal !== undefined) {
        if (maskInvalid && (maskVal < 0.5 || maskVal > 254.5)) alpha = 0;
        if (maskLayoverShadow && maskVal > 1.5 && maskVal < 254.5) alpha = 0;
      }
    }
    rgba[idx + 3] = alpha;
  }

  return new ImageData(rgba, width, height);
}
