/**
 * Statistics utilities for SAR imagery
 * Provides auto contrast limits, histogram computation, and data analysis
 */

/**
 * Convert linear SAR power to decibels — the ONE place this formula lives.
 *
 * toDb(v)      → 10·log10(max(v, 1e-10))   nodata-safe: 0/NaN floor to −100 dB
 * toDb(v, 0)   → 10·log10(v)               raw: −Inf/NaN pass through, for
 *                                          values already validated positive
 *
 * @param {number} power - Linear power value
 * @param {number} floor - Minimum clamp before log (0 disables clamping)
 * @returns {number} Value in dB
 */
export function toDb(power, floor = 1e-10) {
  return 10 * Math.log10(floor > 0 ? Math.max(power, floor) : power);
}

/**
 * Power below this (−60 dB) is not signal. Noise-subtracted products (NISAR
 * GCOV) clamp below-noise pixels — calm or flood water — to ~1e-14, i.e.
 * −135 dB. On a flood scene those are several percent of the pixels, enough
 * to drag the 2nd percentile there and wash the whole image out. They are
 * left out of dB statistics; the shader still draws them (as black).
 * Keep in sync with the WGSL copy in gpu/histogram-compute.js.
 */
export const DB_NOISE_FLOOR_POWER = 1e-6;


/**
 * Filter + optionally-dB-convert a value array in one pass, caching valid
 * outputs into a Float32Array. SAR nodata (0 or NaN/Inf) is skipped; dB mode
 * additionally drops non-positive values (log10 undefined).
 *
 * Shared helper — all stats funcs use this so the "valid value" definition
 * stays in one place and all callers benefit from equal performance.
 *
 * @param {Float32Array|number[]} data - Raw input values
 * @param {boolean} useDecibels - Apply 10*log10 before caching
 * @param {number} stride - Sample every Nth value (default 1)
 * @returns {{cached: Float32Array, min: number, max: number, sum: number, sqSum: number, count: number}}
 */
function filterAndConvert(data, useDecibels, stride = 1) {
  const outCap = stride > 1 ? Math.ceil(data.length / stride) : data.length;
  const cached = new Float32Array(outCap);
  let min = Infinity, max = -Infinity, sum = 0, sqSum = 0, count = 0;

  for (let i = 0; i < data.length; i += stride) {
    let val = data[i];
    if (isNaN(val) || !isFinite(val)) continue;
    if (useDecibels) {
      if (val <= DB_NOISE_FLOOR_POWER) continue;
      val = toDb(val, 0);
    } else {
      if (val === 0) continue;
    }
    cached[count] = val;
    if (val < min) min = val;
    if (val > max) max = val;
    sum += val;
    sqSum += val * val;
    count++;
  }
  return { cached, min, max, sum, sqSum, count };
}

/**
 * Bin a cached array of values into `numBins` buckets over [min, max].
 * Assumes cached[0..count) is populated and finite.
 */
function binCached(cached, count, min, max, numBins) {
  const binWidth = (max - min) / numBins || 1;
  const bins = new Array(numBins).fill(0);
  for (let i = 0; i < count; i++) {
    const idx = Math.floor((cached[i] - min) / binWidth);
    bins[Math.max(0, Math.min(numBins - 1, idx))]++;
  }
  return { bins, binWidth };
}

/**
 * Compute basic statistics from SAR data
 * @param {Float32Array|number[]} data - Raw SAR data
 * @param {boolean} useDecibels - Whether to compute stats in dB
 * @returns {Object} Statistics object with min, max, mean, std, median
 */
export function computeStats(data, useDecibels = true) {
  const { cached, min, max, sum, sqSum, count } = filterAndConvert(data, useDecibels);

  if (count === 0) {
    return { min: 0, max: 0, mean: 0, std: 0, median: 0 };
  }

  const mean = sum / count;
  const std = Math.sqrt(Math.max(0, sqSum / count - mean * mean));

  const numBins = 256;
  const { bins, binWidth } = binCached(cached, count, min, max, numBins);

  const medianTarget = Math.floor(count / 2);
  let cumulative = 0;
  let median = mean;
  for (let b = 0; b < numBins; b++) {
    cumulative += bins[b];
    if (cumulative > medianTarget) {
      median = min + (b + 0.5) * binWidth;
      break;
    }
  }

  return { min, max, mean, std, median, count };
}

/**
 * Compute contrast limits automatically from data
 * Uses percentile-based clipping for robust estimation
 * @param {Float32Array|number[]} data - Raw SAR data
 * @param {boolean} useDecibels - Whether to compute limits in dB
 * @param {number} lowPercentile - Lower percentile (default 2)
 * @param {number} highPercentile - Upper percentile (default 98)
 * @returns {number[]} [min, max] contrast limits
 */
export function autoContrastLimits(
  data,
  useDecibels = true,
  lowPercentile = 2,
  highPercentile = 98
) {
  const { cached, min, max, count } = filterAndConvert(data, useDecibels);

  if (count === 0) {
    return useDecibels ? [-30, 0] : [0, 1];
  }

  const numBins = 256;
  const { bins, binWidth } = binCached(cached, count, min, max, numBins);

  const lowTarget = Math.floor((lowPercentile / 100) * count);
  const highTarget = Math.min(Math.floor((highPercentile / 100) * count), count - 1);
  let cumulative = 0;
  let pLow = min, pHigh = max;
  let foundLow = false;

  for (let b = 0; b < numBins; b++) {
    cumulative += bins[b];
    if (!foundLow && cumulative > lowTarget) {
      pLow = min + b * binWidth;
      foundLow = true;
    }
    if (cumulative > highTarget) {
      pHigh = min + (b + 1) * binWidth;
      break;
    }
  }

  return [pLow, pHigh];
}

/**
 * Auto-contrast for a raw GeoTIFF/COG band that ALSO decides whether dB
 * scaling should be on. Mirrors the inline logic in app/main.jsx's
 * handleLocalTIFMultiSelect so per-panel compare-grid viewers match the
 * main viewer's defaults exactly.
 *
 * @param {Float32Array|number[]} data - Raw band samples (power or scaled)
 * @returns {{ useDecibels: boolean, contrastLimits: [number, number] }}
 */
export function autoContrastWithDbDetect(data) {
  if (!data || data.length === 0) {
    return { useDecibels: true, contrastLimits: [-30, 0] };
  }

  // Subsample to ~10k valid values (skip NaN and exact-zero nodata)
  const vals = [];
  const stride = Math.max(1, Math.floor(data.length / 10000));
  for (let i = 0; i < data.length; i += stride) {
    const v = data[i];
    if (!isNaN(v) && v !== 0) vals.push(v);
  }
  if (vals.length === 0) {
    return { useDecibels: true, contrastLimits: [-30, 0] };
  }
  vals.sort((a, b) => a - b);

  const p02 = vals[Math.floor(vals.length * 0.02)] || 0;
  const p98 = vals[Math.floor(vals.length * 0.98)] || 0;

  // Raw SAR power → dB useful; values with negatives or already small → linear.
  const hasNegatives = p02 < 0;
  const useDecibels = !hasNegatives && p98 > 1;

  const displayVals = useDecibels
    ? vals.map((v) => toDb(v))
    : vals;
  const lowIdx = Math.floor(0.02 * displayVals.length);
  const highIdx = Math.floor(0.98 * displayVals.length);
  const contrastLimits = [
    displayVals[lowIdx] ?? (useDecibels ? -30 : 0),
    displayVals[Math.min(highIdx, displayVals.length - 1)] ?? (useDecibels ? 0 : 1),
  ];

  return { useDecibels, contrastLimits };
}

/**
 * Compute histogram of SAR data
 * @param {Float32Array|number[]} data - Raw SAR data
 * @param {boolean} useDecibels - Whether to compute histogram in dB
 * @param {number} numBins - Number of histogram bins (default 256)
 * @param {number[]} range - Optional [min, max] range for histogram
 * @returns {Object} Histogram object with bins, counts, edges
 */
export function computeHistogram(data, useDecibels = true, numBins = 256, range = null) {
  let bins, min, max, binWidth, totalCount = 0;

  if (range) {
    [min, max] = range;
    binWidth = (max - min) / numBins || 1;
    bins = new Array(numBins).fill(0);
    // Range was provided — convert on the fly, no need to cache
    for (let i = 0; i < data.length; i++) {
      let val = data[i];
      if (isNaN(val) || !isFinite(val)) continue;
      if (useDecibels) {
        if (val <= DB_NOISE_FLOOR_POWER) continue;
        val = toDb(val, 0);
      } else {
        if (val === 0) continue;
      }
      const binIdx = Math.floor((val - min) / binWidth);
      bins[Math.max(0, Math.min(numBins - 1, binIdx))]++;
      totalCount++;
    }
  } else {
    const res = filterAndConvert(data, useDecibels);
    if (res.count === 0) {
      return {
        bins: new Array(numBins).fill(0),
        edges: new Array(numBins + 1).fill(0),
        min: 0,
        max: 0,
      };
    }
    min = res.min;
    max = res.max;
    ({ bins, binWidth } = binCached(res.cached, res.count, min, max, numBins));
    totalCount = res.count;
  }

  const edges = new Array(numBins + 1);
  for (let i = 0; i <= numBins; i++) {
    edges[i] = min + i * binWidth;
  }

  return { bins, edges, min, max, binWidth, totalCount };
}

/**
 * Compute statistics from a sample of tiles (for large datasets)
 * @param {Function} getTile - Tile fetcher function
 * @param {number} sampleSize - Number of tiles to sample
 * @param {boolean} useDecibels - Whether to compute stats in dB
 * @returns {Promise<Object>} Combined statistics
 */
export async function sampleTileStats(getTile, sampleSize = 9, useDecibels = true) {
  const numBins = 256;
  const gridSize = Math.ceil(Math.sqrt(sampleSize));

  // Pass 1: stream tiles to find min/max/sum/count (no intermediate array)
  let min = Infinity, max = -Infinity, sum = 0, sqSum = 0, count = 0;
  const tileCache = [];

  for (let y = 0; y < gridSize; y++) {
    for (let x = 0; x < gridSize; x++) {
      if (count >= sampleSize * 65536) break;
      try {
        const tile = await getTile({ x, y, z: 2 });
        if (tile && tile.data) {
          tileCache.push(tile.data);
          for (let i = 0; i < tile.data.length; i++) {
            let val = tile.data[i];
            if (isNaN(val) || !isFinite(val)) continue;
            if (useDecibels) {
              if (val <= DB_NOISE_FLOOR_POWER) continue;
              val = toDb(val, 0);
            } else {
              if (val === 0) continue;
            }
            if (val < min) min = val;
            if (val > max) max = val;
            sum += val;
            sqSum += val * val;
            count++;
          }
        }
      } catch (e) {
        continue;
      }
    }
  }

  if (count === 0) {
    return {
      contrastLimits: useDecibels ? [-30, 0] : [0, 1],
      stats: { min: 0, max: 0, mean: 0, std: 0, median: 0, count: 0 },
    };
  }

  const mean = sum / count;
  const std = Math.sqrt(Math.max(0, sqSum / count - mean * mean));

  // Pass 2: bin directly from tile data (no allValues array)
  const binWidth = (max - min) / numBins || 1;
  const bins = new Array(numBins).fill(0);

  for (const data of tileCache) {
    for (let i = 0; i < data.length; i++) {
      let val = data[i];
      if (isNaN(val) || !isFinite(val)) continue;
      if (useDecibels) {
        if (val <= DB_NOISE_FLOOR_POWER) continue;
        val = toDb(val, 0);
      } else {
        if (val === 0) continue;
      }
      const idx = Math.floor((val - min) / binWidth);
      bins[Math.max(0, Math.min(numBins - 1, idx))]++;
    }
  }

  const p2Target = Math.floor(0.02 * count);
  const medTarget = Math.floor(count / 2);
  const p98Target = Math.min(Math.floor(0.98 * count), count - 1);
  let cumulative = 0, p2 = min, median = mean, p98 = max;
  let foundP2 = false, foundMed = false;

  for (let b = 0; b < numBins; b++) {
    cumulative += bins[b];
    if (!foundP2 && cumulative > p2Target) { p2 = min + b * binWidth; foundP2 = true; }
    if (!foundMed && cumulative > medTarget) { median = min + (b + 0.5) * binWidth; foundMed = true; }
    if (cumulative > p98Target) { p98 = min + (b + 1) * binWidth; break; }
  }

  return {
    contrastLimits: [p2, p98],
    stats: { min, max, mean, std, median, count },
  };
}

/**
 * Compute histogram and percentile statistics for a single channel of values.
 *
 * Uses O(n) two-pass bin-then-walk-CDF instead of O(n log n) sort for percentiles.
 * Pass 1: find min/max/mean and bin values. Pass 2: walk CDF to find p2/p98.
 *
 * @param {number[]} values - Raw float values (will be filtered for valid > 0)
 * @param {boolean} useDecibels - Apply 10*log10 before computing
 * @param {number} numBins - Number of histogram bins
 * @param {number} stride - Sample every Nth value (1 = all, 4 = every 4th)
 * @returns {Object|null} {bins, min, max, mean, binWidth, count, p2, p98}
 */
export function computeChannelStats(values, useDecibels = false, numBins = 128, stride = 1) {
  const { cached, min, max, sum, count } = filterAndConvert(values, useDecibels, stride);

  if (count === 0) return null;

  const mean = sum / count;
  const { bins, binWidth } = binCached(cached, count, min, max, numBins);

  // Walk CDF to find p2/p98
  const p2Target = Math.floor(0.02 * count);
  const p98Target = Math.min(Math.floor(0.98 * count), count - 1);
  let cumulative = 0;
  let p2 = min;
  let p98 = max;
  let foundP2 = false;

  for (let b = 0; b < numBins; b++) {
    cumulative += bins[b];
    if (!foundP2 && cumulative > p2Target) {
      p2 = min + b * binWidth;
      foundP2 = true;
    }
    if (cumulative > p98Target) {
      p98 = min + (b + 1) * binWidth;
      break;
    }
  }

  return { bins, min, max, mean, binWidth, count, p2, p98 };
}

/**
 * Fetch a gridSize×gridSize grid of tiles covering a world-coordinate region.
 *
 * @param {Function} getTile - Tile fetcher ({x, y, z, bbox}) => {data, width, height}
 * @param {number} regionWidth - Width of the region to sample (world-units)
 * @param {number} regionHeight - Height of the region to sample
 * @param {number} originX - Left edge of the region (default 0 for global)
 * @param {number} originY - Top edge of the region (default 0 for global)
 * @param {number} gridSize - Tiles per side (default 3)
 * @returns {Promise<Array<Float32Array|null>>} Tile data in row-major order; null for failed tiles
 */
export async function fetchTileGrid(getTile, regionWidth, regionHeight, originX = 0, originY = 0, gridSize = 3) {
  const stepX = regionWidth / gridSize;
  const stepY = regionHeight / gridSize;

  // Build tile requests — pass world-coordinate bboxes directly.
  const promises = [];
  for (let ty = 0; ty < gridSize; ty++) {
    for (let tx = 0; tx < gridSize; tx++) {
      const left = originX + tx * stepX;
      const right = originX + (tx + 1) * stepX;
      const top = originY + ty * stepY;
      const bottom = originY + (ty + 1) * stepY;

      // background: stats sampling must not preempt viewport tiles or abort
      // the loader's progressive overview refinement (loaders that don't
      // know the flag ignore it).
      promises.push(getTile({
        x: tx, y: ty, z: 0,
        bbox: { left, top, right, bottom },
        background: true,
      }));
    }
  }

  const results = await Promise.allSettled(promises);
  return results.map(r =>
    (r.status === 'fulfilled' && r.value && r.value.data) ? r.value.data : null);
}

/**
 * Sample tile data from an OrthographicView loader and compute histogram stats.
 * Reads a 3x3 grid of tiles covering the specified region.
 *
 * Memory: accumulates min/max/sum inline across tiles (Pass 1), then rebins
 * cached tile data in Pass 2. No full allValues array is built.
 *
 * @param {Function} getTile - Tile fetcher ({x, y, z, bbox}) => {data, width, height}
 * @param {number} regionWidth - Width of the region to sample (pixels/world-units)
 * @param {number} regionHeight - Height of the region to sample
 * @param {boolean} useDecibels - Compute stats in dB
 * @param {number} numBins - Histogram bins
 * @param {number} originX - Left edge of the region (default 0 for global)
 * @param {number} originY - Top edge of the region (default 0 for global)
 * @param {number} fullHeight - Full image height for Y-flip (default = originY + regionHeight)
 * @returns {Promise<Object|null>} Channel stats or null
 */
export async function sampleViewportStats(
  getTile, regionWidth, regionHeight, useDecibels = true, numBins = 128,
  originX = 0, originY = 0, fullHeight = undefined, onProgress = null,
) {
  const gridSize = 3;
  const totalTiles = gridSize * gridSize;

  const tiles = await fetchTileGrid(getTile, regionWidth, regionHeight, originX, originY, gridSize);

  // Pass 1: walk each tile inline, track min/max/sum/count, cache tile data for Pass 2
  let min = Infinity, max = -Infinity, sum = 0, count = 0;
  const tileCache = [];

  for (let i = 0; i < tiles.length; i++) {
    const tileData = tiles[i];
    if (tileData) {
      // Adaptive stride: larger stride for big tiles
      const stride = Math.max(4, Math.floor(tileData.length / 50000));
      tileCache.push({ data: tileData, stride });
      for (let j = 0; j < tileData.length; j += stride) {
        let v = tileData[j];
        if (isNaN(v) || !isFinite(v)) continue;
        if (useDecibels) {
          if (v <= 0) continue;
          v = toDb(v, 0);
        } else {
          if (v === 0) continue;
        }
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        count++;
      }
    }
    if (onProgress) onProgress(i + 1, totalTiles);
  }

  if (count === 0) return null;

  const mean = sum / count;
  const binWidth = (max - min) / numBins || 1;
  const bins = new Array(numBins).fill(0);

  // Pass 2: rebin tile cache at the same stride
  for (const { data, stride } of tileCache) {
    for (let j = 0; j < data.length; j += stride) {
      let v = data[j];
      if (isNaN(v) || !isFinite(v)) continue;
      if (useDecibels) {
        if (v <= 0) continue;
        v = toDb(v, 0);
      } else {
        if (v === 0) continue;
      }
      const idx = Math.floor((v - min) / binWidth);
      bins[Math.max(0, Math.min(numBins - 1, idx))]++;
    }
  }

  // Walk CDF for p2/p98
  const p2Target = Math.floor(0.02 * count);
  const p98Target = Math.min(Math.floor(0.98 * count), count - 1);
  let cumulative = 0;
  let p2 = min;
  let p98 = max;
  let foundP2 = false;

  for (let b = 0; b < numBins; b++) {
    cumulative += bins[b];
    if (!foundP2 && cumulative > p2Target) { p2 = min + b * binWidth; foundP2 = true; }
    if (cumulative > p98Target) { p98 = min + (b + 1) * binWidth; break; }
  }

  return { bins, min, max, mean, binWidth, count, p2, p98 };
}

/**
 * Linear- and dB-domain mean/σ of a power band (positive, non-NaN pixels).
 * Feeds the RGB composite paths' initial per-channel contrast (mean±2σ):
 * SAR power is ~log-normal, so the dB-domain window is the useful one.
 *
 * @param {ArrayLike<number>} data
 * @returns {{mean_value, sample_stddev, mean_db, sample_stddev_db, count} | null}
 */
export function powerBandStats(data) {
  let sum = 0, sumSq = 0, count = 0, dbSum = 0, dbSumSq = 0;
  for (let j = 0; j < data.length; j++) {
    const v = data[j];
    if (!isNaN(v) && v > 0) {
      sum += v; sumSq += v * v; count++;
      const d = toDb(v, 0);
      dbSum += d; dbSumSq += d * d;
    }
  }
  if (count === 0) return null;
  const mean = sum / count;
  const meanDb = dbSum / count;
  return {
    mean_value: mean,
    sample_stddev: Math.sqrt(Math.max(0, sumSq / count - mean * mean)),
    mean_db: meanDb,
    sample_stddev_db: Math.sqrt(Math.max(0, dbSumSq / count - meanDb * meanDb)),
    count,
  };
}

export default {
  computeStats,
  autoContrastLimits,
  computeHistogram,
  sampleTileStats,
  computeChannelStats,
  sampleViewportStats,
};
