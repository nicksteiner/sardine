/**
 * enl-estimate.js — equivalent number of looks (ENL) of a tile, from its data.
 *
 * Adaptive speckle filters (Lee, Enhanced Lee, Gamma-MAP) smooth by comparing
 * the local variance with the speckle variance expected for the image's ENL
 * (mean² / ENL). A fixed ENL is wrong as soon as the viewer shows anything
 * but the level it was chosen for: an overview pixel averages many native
 * pixels and has far more looks, the filter then reads real texture as
 * speckle, and every adaptive filter collapses to a plain local mean.
 *
 * Over a homogeneous patch, mean² / variance of the power IS the ENL. Texture
 * only adds variance, so a patch with structure reads low, never high. The
 * estimate is therefore taken from the upper part of the distribution of
 * per-window values, which the homogeneous windows populate.
 */

/**
 * @param {Float32Array} data - linear power; ≤ 0 and NaN are nodata
 * @param {number} width
 * @param {number} height
 * @param {number} [win=16] - window size in pixels
 * @returns {number|null} ENL, or null when it cannot be estimated (too little
 *   valid data, or values that are not power — dB, phase, class maps)
 */
export function estimateLocalENL(data, width, height, win = 16) {
  if (!data || !width || !height) return null;
  const n = win * win;
  const vals = [];
  for (let by = 0; by + win <= height; by += win) {
    for (let bx = 0; bx + win <= width; bx += win) {
      let sum = 0, sumSq = 0, ok = true;
      for (let y = by; ok && y < by + win; y++) {
        const row = y * width;
        for (let x = bx; x < bx + win; x++) {
          const v = data[row + x];
          if (!(v > 0)) { ok = false; break; }   // nodata, or not power: skip the window
          sum += v;
          sumSq += v * v;
        }
      }
      if (!ok) continue;
      const mean = sum / n;
      const variance = (sumSq - sum * mean) / (n - 1);
      if (variance > 0) vals.push((mean * mean) / variance);
    }
  }
  if (vals.length < 8) return null;
  vals.sort((a, b) => a - b);
  const enl = vals[Math.floor(0.75 * vals.length)];
  return Number.isFinite(enl) ? enl : null;
}

/**
 * One ENL for a set of tiles: the median of their estimates, snapped to
 * half-octave steps (…, 2.8, 4, 5.7, 8, …) and clamped to [1, 4096].
 *
 * Snapping keeps the value still while tiles load (each new tile nudges the
 * median; a filter pass per nudge would flicker), and one value for all tiles
 * of a level keeps neighbouring tiles from being smoothed differently.
 *
 * @param {Array<number|null>} estimates
 * @param {number} [fallback=4] - when no tile could be estimated
 */
export function levelENL(estimates, fallback = 4) {
  const v = estimates.filter((e) => Number.isFinite(e) && e > 0).sort((a, b) => a - b);
  if (!v.length) return fallback;
  const median = v[v.length >> 1];
  const snapped = Math.pow(2, Math.round(Math.log2(median) * 2) / 2);
  return Math.min(4096, Math.max(1, snapped));
}
