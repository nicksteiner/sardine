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
 */

import { createStretchFn } from './stretch.js';
import { toDb } from './stats.js';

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
