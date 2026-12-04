/**
 * NISAR GCOV HDF5 Loader
 *
 * Loads NISAR Level-2 Geocoded Polarimetric Covariance (GCOV) HDF5 files
 * using two approaches:
 *
 * 1. STREAMING (h5chunk): For large files (>100MB)
 *    - Reads only metadata page (~8MB) at file start
 *    - Builds chunk index from HDF5 B-tree
 *    - Fetches data chunks on-demand via File.slice()
 *    - Works like Cloud Optimized GeoTIFF streaming
 *
 * 2. FULL LOAD (h5wasm): For smaller files (<100MB)
 *    - Loads entire file into memory
 *    - Uses h5wasm for full HDF5 feature support
 *
 * NISAR files use "paged aggregation" which consolidates metadata at the
 * front of the file, enabling efficient streaming access.
 *
 * Product path hierarchy (JPL D-102274 Rev E, §3.5, §5):
 *
 *   /science/{band}/identification/         — file-level metadata
 *   /science/{band}/GCOV/grids/frequency{A|B}/  — imagery + grid metadata
 *   /science/{band}/GCOV/metadata/          — calibration, processing, radar grid
 *
 * where {band} ∈ {LSAR, SSAR} (never both in one granule).
 */

import h5wasm from 'h5wasm';
import { openH5ChunkFile, openH5ChunkUrl } from './h5chunk.js';
import { wktToBbox, validateWKT } from '../utils/wkt.js';
import { bboxToPixelRange, reprojectBbox, roiIntersectsFile, computeSubsetBounds, scopeBboxToChunkRange } from '../utils/roi-subset.js';
import { loadMetadataCube } from '../utils/metadata-cube.js';
import { normalizeS3Url } from '../utils/s3-url.js';
import { createPersistentChunkCache } from './chunk-cache-idb.js';
import { SAR_INDICES, computeRVI, rviRequiredPols } from '../utils/sar-indices.js';
import { debugLog } from '../utils/debug-log.js';
import { toDb } from '../utils/stats.js';

// ─── NISAR GCOV Product Specification (JPL D-102274 Rev E) ──────────────
// All paths below are derived from Tables 5-1 through 5-8 of the spec.

/** SAR bands — NISAR carries L-band (LSAR) and S-band (SSAR). */
const SAR_BANDS = ['LSAR', 'SSAR'];

// ── W030: load progress reporting ───────────────────────────────────────────
// Percentage budget per load phase. Opening/metadata/index are bounded and
// quick; the chunk stream owns the rest, which is where a >500 MB granule
// actually spends its time.
const LOAD_PHASE_BASE = {
  opening: 0,
  metadata: 5,
  index: 10,
  chunks: 15,
  done: 100,
};

/**
 * Build the progress reporter threaded through the NISAR loaders.
 *
 * Mirrors the established COG/TIF/NITF convention — `onProgress(pct)` — and
 * adds a second argument with the counts a SAR user actually wants
 * ("142 / 380 chunks · 412 MB"). Percentages are clamped monotonic: totals grow
 * as new chunk batches are announced, and a bar that walks backwards reads as
 * broken.
 *
 * @param {(pct: number, detail: object) => void} [onProgress]
 */
function createLoadProgress(onProgress) {
  let total = 0, done = 0, bytes = 0, cached = 0;
  let phase = 'opening';
  let lastPct = 0;

  const emit = () => {
    if (!onProgress) return;
    let pct;
    if (phase === 'chunks') {
      const span = LOAD_PHASE_BASE.done - LOAD_PHASE_BASE.chunks;
      pct = total > 0
        ? LOAD_PHASE_BASE.chunks + span * (done / total)
        : LOAD_PHASE_BASE.chunks;
      pct = Math.min(99, pct); // 100 is reserved for the explicit finish()
    } else {
      pct = LOAD_PHASE_BASE[phase] ?? 0;
    }
    pct = Math.max(lastPct, pct);
    lastPct = pct;
    // All chunks served from the L2 cache → this load touched no network.
    const fromCache = done > 0 && cached === done;
    onProgress(pct, {
      phase, chunksDone: done, chunksTotal: total, bytes,
      cachedChunks: cached, fromCache,
    });
  };

  return {
    get enabled() { return !!onProgress; },
    setPhase(p) { phase = p; emit(); },
    /** Announce N more chunks that this load will have to fetch/decode. */
    addTotal(n) {
      if (!(n > 0)) return;
      total += n;
      phase = 'chunks';
      emit();
    },
    /** One chunk finished. `isCached` marks an L2 (IndexedDB) hit. */
    chunkDone(n = 1, nBytes = 0, isCached = false) {
      done += n;
      bytes += nBytes;
      if (isCached) cached += n;
      // L2 cache hits are counted before their batch is announced (the batch
      // only ever sees the misses), so keep the denominator honest.
      if (done > total) total = done;
      if (phase !== 'chunks') phase = 'chunks';
      emit();
    },
    /** Bytes that crossed the wire, independent of chunk completion. */
    addBytes(nBytes) {
      if (!(nBytes > 0)) return;
      bytes += nBytes;
      emit();
    },
    /** Terminal 100% report. Safe to call more than once. */
    finish() {
      if (!onProgress || lastPct >= 100) return;
      lastPct = 100;
      phase = 'done';
      onProgress(100, {
        phase: 'done', chunksDone: done, chunksTotal: total || done, bytes,
        cachedChunks: cached, fromCache: done > 0 && cached === done,
      });
    },
    /** Attach to an H5Chunk reader so per-chunk decode completion reports. */
    attach(reader) {
      if (!onProgress || !reader?.setProgressSink) return;
      reader.setProgressSink((ev) => {
        if (ev.type === 'batch') this.addTotal(ev.total);
        else if (ev.type === 'chunk') this.chunkDone(1, ev.bytes || 0, false);
        else if (ev.type === 'bytes') this.addBytes(ev.bytes || 0);
      });
    },
    /** Stop reporting — background tile reads must not drive the load bar. */
    detach(reader) {
      reader?.setProgressSink?.(null);
    },
  };
}

/** Throw a cancellation error if the caller's load-scoped signal has fired. */
function throwIfAborted(signal) {
  if (signal?.aborted) {
    const e = new Error('Load cancelled');
    e.name = 'AbortError';
    throw e;
  }
}

/**
 * Diagonal (real-valued) covariance terms — backscatter power.
 * Type: Float32, Shape: (length, width), units: gamma0 (linear).
 *
 * Linear-pol terms come from H/V-transmit modes; RHRH/RVRV come from NISAR's
 * compact-pol mode (circular transmit) — a granule carries one mode or the
 * other, never both, and compact-pol backscatter has a different dynamic
 * range than linear co-pol, so linear defaults (dB range, composites) should
 * not be assumed for them.
 */
const LINEAR_DIAGONAL_TERMS = ['HHHH', 'HVHV', 'VHVH', 'VVVV'];
const COMPACT_DIAGONAL_TERMS = ['RHRH', 'RVRV'];
const DIAGONAL_TERMS = [...LINEAR_DIAGONAL_TERMS, ...COMPACT_DIAGONAL_TERMS];

/**
 * Off-diagonal (complex-valued) covariance terms.
 * Type: CFloat32, Shape: (length, width). RHRV is compact-pol.
 * Present only when isFullCovariance = true.
 */
const OFFDIAG_TERMS = ['HHHV', 'HHVH', 'HHVV', 'HVVH', 'HVVV', 'VHVV', 'RHRV'];

/** All possible covariance term names. */
const ALL_COV_TERMS = [...DIAGONAL_TERMS, ...OFFDIAG_TERMS];

/** Set for O(1) membership checks. */
const COV_TERM_SET = new Set(ALL_COV_TERMS);

/**
 * Build spec-compliant HDF5 paths for a given band and product type.
 *
 * @param {string} band  — 'LSAR' or 'SSAR'
 * @param {string} productType — 'GCOV' (future: 'GSLC', 'GUNW')
 * @returns {Object} Path templates for product groups
 */
function nisarPaths(band = 'LSAR', productType = 'GCOV') {
  const base = `/science/${band}/${productType}`;
  return {
    base,
    identification:  `/science/${band}/identification`,
    grids:           `${base}/grids`,
    freqGrid: (f) => `${base}/grids/frequency${f}`,
    dataset:  (f, term) => `${base}/grids/frequency${f}/${term}`,
    metadata:        `${base}/metadata`,
    processing:      `${base}/metadata/processingInformation/parameters`,
    calibration: (f) => `${base}/metadata/calibrationInformation/frequency${f}`,
    radarGrid:       `${base}/metadata/radarGrid`,
    sourceData:      `${base}/metadata/sourceData`,
    // Per-frequency grid metadata datasets
    listOfPolarizations: (f) => `${base}/grids/frequency${f}/listOfPolarizations`,
    listOfCovarianceTerms: (f) => `${base}/grids/frequency${f}/listOfCovarianceTerms`,
    numberOfLooks:   (f) => `${base}/grids/frequency${f}/numberOfLooks`,
    mask:            (f) => `${base}/grids/frequency${f}/mask`,
    projection:      (f) => `${base}/grids/frequency${f}/projection`,
    xCoordinates:    (f) => `${base}/grids/frequency${f}/xCoordinates`,
    yCoordinates:    (f) => `${base}/grids/frequency${f}/yCoordinates`,
    xCoordinateSpacing: (f) => `${base}/grids/frequency${f}/xCoordinateSpacing`,
    yCoordinateSpacing: (f) => `${base}/grids/frequency${f}/yCoordinateSpacing`,
    rtcFactor:       (f) => `${base}/grids/frequency${f}/rtcGammaToSigmaFactor`,
    // Identification-level metadata (Table 5-2, JPL D-102274 Rev E §5.2)
    listOfFrequencies: `/science/${band}/identification/listOfFrequencies`,
    productType:     `/science/${band}/identification/productType`,
    absoluteOrbitNumber: `/science/${band}/identification/absoluteOrbitNumber`,
    trackNumber:     `/science/${band}/identification/trackNumber`,
    frameNumber:     `/science/${band}/identification/frameNumber`,
    missionId:       `/science/${band}/identification/missionId`,
    processingCenter: `/science/${band}/identification/processingCenter`,
    granuleId:       `/science/${band}/identification/granuleId`,
    productDoi:      `/science/${band}/identification/productDoi`,
    productVersion:  `/science/${band}/identification/productVersion`,
    productSpecificationVersion: `/science/${band}/identification/productSpecificationVersion`,
    lookDirection:   `/science/${band}/identification/lookDirection`,
    orbitPassDirection: `/science/${band}/identification/orbitPassDirection`,
    zeroDopplerStartTime: `/science/${band}/identification/zeroDopplerStartTime`,
    zeroDopplerEndTime: `/science/${band}/identification/zeroDopplerEndTime`,
    processingDateTime: `/science/${band}/identification/processingDateTime`,
    radarBand:       `/science/${band}/identification/radarBand`,
    platformName:    `/science/${band}/identification/platformName`,
    instrumentName:  `/science/${band}/identification/instrumentName`,
    processingType:  `/science/${band}/identification/processingType`,
    productLevel:    `/science/${band}/identification/productLevel`,
    isGeocoded:      `/science/${band}/identification/isGeocoded`,
    isUrgentObservation: `/science/${band}/identification/isUrgentObservation`,
    isDithered:      `/science/${band}/identification/isDithered`,
    isMixedMode:     `/science/${band}/identification/isMixedMode`,
    isFullFrame:     `/science/${band}/identification/isFullFrame`,
    isJointObservation: `/science/${band}/identification/isJointObservation`,
    compositeReleaseId: `/science/${band}/identification/compositeReleaseId`,
    boundingPolygon: `/science/${band}/identification/boundingPolygon`,
    diagnosticModeFlag: `/science/${band}/identification/diagnosticModeFlag`,
    // Processing flags (§5.6)
    isFullCovariance: `${base}/metadata/processingInformation/parameters/isFullCovariance`,
    polSymApplied: `${base}/metadata/processingInformation/parameters/polarimetricSymmetrizationApplied`,
    rtcApplied:    `${base}/metadata/processingInformation/parameters/radiometricTerrainCorrectionApplied`,
    rfiApplied:    `${base}/metadata/processingInformation/parameters/rfiCorrectionApplied`,
    ionoRangeApplied: `${base}/metadata/processingInformation/parameters/rangeIonosphericGeolocationCorrectionApplied`,
    ionoAzApplied: `${base}/metadata/processingInformation/parameters/azimuthIonosphericGeolocationCorrectionApplied`,
    dryTropoApplied: `${base}/metadata/processingInformation/parameters/dryTroposphericGeolocationCorrectionApplied`,
    wetTropoApplied: `${base}/metadata/processingInformation/parameters/wetTroposphericGeolocationCorrectionApplied`,
    backscatterConvention: `${base}/metadata/processingInformation/parameters/outputBackscatterExpressionConvention`,
    softwareVersion: `${base}/metadata/processingInformation/algorithms/softwareVersion`,
    // Orbit metadata (§5.7)
    orbitType:       `${base}/metadata/orbit/orbitType`,
  };
}

// Legacy aliases — keep for backward compat during transition
const GCOV_BASE = '/science/LSAR/GCOV';
const GRID_PATH = `${GCOV_BASE}/grids`;
const METADATA_PATH = `${GCOV_BASE}/metadata`;
const PROCESSING_PARAMS = `${METADATA_PATH}/processingInformation/parameters`;
const POLARIZATIONS = ALL_COV_TERMS;

/**
 * Read product identification metadata from HDF5 file.
 *
 * Reads from /science/{band}/identification/ (§5.1, Table 5-1) and
 * processing flags from /science/{band}/GCOV/metadata/ (§5.2).
 *
 * Works with both h5chunk (streaming) and h5wasm readers.
 *
 * @param {Object} reader — h5chunk streamReader or h5wasm File object
 * @param {Object} paths — from nisarPaths()
 * @param {string} freq — active frequency letter ('A' or 'B')
 * @param {'streaming'|'h5wasm'} mode — which reader type
 * @returns {Object} identification metadata
 */
async function readProductIdentification(reader, paths, freq = 'A', mode = 'streaming') {
  const id = {};

  debugLog(`[NISAR Loader] Reading product identification (mode=${mode})...`);

  if (mode === 'streaming') {
    // h5chunk streaming reader — use same proven pattern as detectFrequencies.
    // Read a small dataset by path, returning { data, shape, dtype } or null.
    const readDs = async (path) => {
      try {
        const dsId = reader.findDatasetByPath(path);
        if (dsId == null) return null;
        return await reader.readSmallDataset(dsId);
      } catch (e) {
        console.warn(`[NISAR Loader] Failed to read ${path}:`, e.message);
        return null;
      }
    };

    // Extract string value from readSmallDataset result
    const asString = (result) => {
      if (!result || !result.data) return undefined;
      const d = result.data;
      // readSmallDataset returns { data: ['string'], dtype: 'string' } for string datasets
      if (d.length > 0 && typeof d[0] === 'string') return d[0].trim() || undefined;
      // For non-string dtypes, try decoding raw bytes as text
      if (d.length > 0 && typeof d[0] === 'number') {
        try {
          const bytes = new Uint8Array(d.buffer ? d.buffer : d);
          let str = '';
          for (let i = 0; i < bytes.length; i++) {
            if (bytes[i] === 0) break;
            str += String.fromCharCode(bytes[i]);
          }
          return str.trim() || undefined;
        } catch { return undefined; }
      }
      return undefined;
    };

    // Extract numeric value
    const asNumber = (result) => {
      if (!result || !result.data || result.data.length === 0) return undefined;
      const v = result.data[0];
      if (typeof v === 'string') { const n = Number(v); return isNaN(n) ? undefined : n; }
      if (typeof v === 'number' && !isNaN(v)) return v;
      return undefined;
    };

    // Extract boolean value
    const asBool = (result) => {
      if (!result || !result.data || result.data.length === 0) return undefined;
      const v = result.data[0];
      if (typeof v === 'string') return v.trim().toLowerCase() === 'true';
      if (typeof v === 'number') return v !== 0;
      if (typeof v === 'boolean') return v;
      return undefined;
    };

    // ── Read ALL metadata fields in parallel (avoids 38 sequential round-trips) ──
    const allFields = [
      // Identification string fields (§5.2, Table 5-2)
      { key: 'productType', path: paths.productType, type: 'string' },
      { key: 'lookDirection', path: paths.lookDirection, type: 'string' },
      { key: 'orbitPassDirection', path: paths.orbitPassDirection, type: 'string' },
      { key: 'zeroDopplerStartTime', path: paths.zeroDopplerStartTime, type: 'string' },
      { key: 'zeroDopplerEndTime', path: paths.zeroDopplerEndTime, type: 'string' },
      { key: 'missionId', path: paths.missionId, type: 'string' },
      { key: 'processingCenter', path: paths.processingCenter, type: 'string' },
      { key: 'granuleId', path: paths.granuleId, type: 'string' },
      { key: 'productDoi', path: paths.productDoi, type: 'string' },
      { key: 'productVersion', path: paths.productVersion, type: 'string' },
      { key: 'productSpecificationVersion', path: paths.productSpecificationVersion, type: 'string' },
      { key: 'processingDateTime', path: paths.processingDateTime, type: 'string' },
      { key: 'radarBand', path: paths.radarBand, type: 'string' },
      { key: 'platformName', path: paths.platformName, type: 'string' },
      { key: 'instrumentName', path: paths.instrumentName, type: 'string' },
      { key: 'processingType', path: paths.processingType, type: 'string' },
      { key: 'productLevel', path: paths.productLevel, type: 'string' },
      { key: 'compositeReleaseId', path: paths.compositeReleaseId, type: 'string' },
      { key: 'boundingPolygon', path: paths.boundingPolygon, type: 'string' },
      // Identification numeric fields
      { key: 'absoluteOrbitNumber', path: paths.absoluteOrbitNumber, type: 'number' },
      { key: 'trackNumber', path: paths.trackNumber, type: 'number' },
      { key: 'frameNumber', path: paths.frameNumber, type: 'number' },
      { key: 'diagnosticModeFlag', path: paths.diagnosticModeFlag, type: 'number' },
      // Identification boolean fields
      { key: 'isGeocoded', path: paths.isGeocoded, type: 'bool' },
      { key: 'isUrgentObservation', path: paths.isUrgentObservation, type: 'bool' },
      { key: 'isDithered', path: paths.isDithered, type: 'bool' },
      { key: 'isMixedMode', path: paths.isMixedMode, type: 'bool' },
      { key: 'isFullFrame', path: paths.isFullFrame, type: 'bool' },
      { key: 'isJointObservation', path: paths.isJointObservation, type: 'bool' },
      // Processing parameters (§5.6)
      { key: 'softwareVersion', path: paths.softwareVersion, type: 'string' },
      { key: 'backscatterConvention', path: paths.backscatterConvention, type: 'string' },
      { key: 'orbitType', path: paths.orbitType, type: 'string' },
      { key: 'isFullCovariance', path: paths.isFullCovariance, type: 'bool' },
      { key: 'polSymApplied', path: paths.polSymApplied, type: 'bool' },
      { key: 'rtcApplied', path: paths.rtcApplied, type: 'bool' },
      { key: 'rfiApplied', path: paths.rfiApplied, type: 'bool' },
      { key: 'ionoRangeApplied', path: paths.ionoRangeApplied, type: 'bool' },
      { key: 'ionoAzApplied', path: paths.ionoAzApplied, type: 'bool' },
      { key: 'dryTropoApplied', path: paths.dryTropoApplied, type: 'bool' },
      { key: 'wetTropoApplied', path: paths.wetTropoApplied, type: 'bool' },
    ];

    const results = await Promise.all(
      allFields.map(({ path }) => readDs(path))
    );

    for (let i = 0; i < allFields.length; i++) {
      const { key, type } = allFields[i];
      const result = results[i];
      let v;
      if (type === 'string') v = asString(result);
      else if (type === 'number') v = asNumber(result);
      else if (type === 'bool') v = asBool(result);
      if (v != null && v !== undefined) id[key] = v;
    }

    // ── Fallback: try h5chunk attributes on the identification group ──
    // Some HDF5 files store metadata as group attributes rather than datasets.
    if (Object.keys(id).length === 0) {
      console.warn('[NISAR Loader] No identification datasets found, trying group attributes...');
      const attrs = reader.getAttributes?.(paths.identification);
      if (attrs) {
        debugLog('[NISAR Loader] Found identification group attributes:', Object.keys(attrs));
        for (const [key, val] of Object.entries(attrs)) {
          if (val != null && val !== '') id[key] = val;
        }
      }
    }

  } else {
    // h5wasm reader — use safeGet-like pattern
    const tryRead = (path) => {
      try {
        const ds = reader.get(path);
        if (!ds) return undefined;
        const val = ds.value;
        return Array.isArray(val) ? val[0] : val;
      } catch { return undefined; }
    };

    // String fields
    const stringKeys = [
      ['productType', paths.productType],
      ['lookDirection', paths.lookDirection],
      ['orbitPassDirection', paths.orbitPassDirection],
      ['zeroDopplerStartTime', paths.zeroDopplerStartTime],
      ['zeroDopplerEndTime', paths.zeroDopplerEndTime],
      ['missionId', paths.missionId],
      ['processingCenter', paths.processingCenter],
      ['granuleId', paths.granuleId],
      ['productDoi', paths.productDoi],
      ['productVersion', paths.productVersion],
      ['productSpecificationVersion', paths.productSpecificationVersion],
      ['processingDateTime', paths.processingDateTime],
      ['radarBand', paths.radarBand],
      ['platformName', paths.platformName],
      ['instrumentName', paths.instrumentName],
      ['processingType', paths.processingType],
      ['productLevel', paths.productLevel],
      ['compositeReleaseId', paths.compositeReleaseId],
      ['boundingPolygon', paths.boundingPolygon],
      ['softwareVersion', paths.softwareVersion],
      ['backscatterConvention', paths.backscatterConvention],
      ['orbitType', paths.orbitType],
    ];
    for (const [key, path] of stringKeys) {
      const v = tryRead(path);
      if (v != null) id[key] = v.toString().trim();
    }

    // Numeric fields
    const numKeys = [
      ['absoluteOrbitNumber', paths.absoluteOrbitNumber],
      ['trackNumber', paths.trackNumber],
      ['frameNumber', paths.frameNumber],
      ['diagnosticModeFlag', paths.diagnosticModeFlag],
    ];
    for (const [key, path] of numKeys) {
      const v = tryRead(path);
      if (v != null) id[key] = Number(v);
    }

    // Boolean fields (identification + processing)
    const boolKeys = [
      ['isGeocoded', paths.isGeocoded],
      ['isUrgentObservation', paths.isUrgentObservation],
      ['isDithered', paths.isDithered],
      ['isMixedMode', paths.isMixedMode],
      ['isFullFrame', paths.isFullFrame],
      ['isJointObservation', paths.isJointObservation],
      ['isFullCovariance', paths.isFullCovariance],
      ['polSymApplied', paths.polSymApplied],
      ['rtcApplied', paths.rtcApplied],
      ['rfiApplied', paths.rfiApplied],
      ['ionoRangeApplied', paths.ionoRangeApplied],
      ['ionoAzApplied', paths.ionoAzApplied],
      ['dryTropoApplied', paths.dryTropoApplied],
      ['wetTropoApplied', paths.wetTropoApplied],
    ];
    for (const [key, path] of boolKeys) {
      const v = tryRead(path);
      if (v != null) {
        id[key] = typeof v === 'string' ? v.trim().toLowerCase() === 'true' : Boolean(v);
      }
    }
  }

  // Clean undefined/null/empty values
  for (const k of Object.keys(id)) {
    if (id[k] === undefined || id[k] === null || id[k] === '') delete id[k];
  }

  const count = Object.keys(id).length;
  debugLog(`[NISAR Loader] Product identification: ${count} fields`, count > 0 ? id : '(empty — datasets may not be in h5chunk catalog)');
  return id;
}

/**
 * Size above which local files take the h5chunk streaming path instead of the
 * h5wasm full load. Overridable so the streaming path can be exercised against
 * the whole local corpus (W031): set `SARDINE_FULL_LOAD_MAX = 0` to force every
 * local file through streaming, which is the end state once h5wasm is dropped.
 *
 * NISAR granules are paged-aggregation HDF5 by spec (D-102274 Rev E), which is
 * exactly what h5chunk targets — and every URL path already streams, so the
 * streaming reader is the proven one. The full-load branch is a local-file-only
 * fallback on its way out.
 */
export const DEFAULT_FULL_LOAD_MAX = 500 * 1024 * 1024; // 500MB

export function fullLoadMaxBytes() {
  const override = globalThis.SARDINE_FULL_LOAD_MAX;
  return typeof override === 'number' && override >= 0 ? override : DEFAULT_FULL_LOAD_MAX;
}

// h5wasm module singleton
let h5wasmModule = null;

/**
 * Initialize h5wasm module (loads WASM, cached for reuse)
 */
async function initH5wasm() {
  if (!h5wasmModule) {
    debugLog('[NISAR Loader] Initializing h5wasm...');
    await h5wasm.ready;
    h5wasmModule = h5wasm;
    debugLog('[NISAR Loader] h5wasm ready');
  }
  return h5wasmModule;
}

/**
 * Open HDF5 file by loading it into memory
 * @param {File} file - Local file from input[type="file"]
 * @returns {Promise<{h5file: h5wasm.File, file: File, fullLoaded: boolean, loadedSize: number}>}
 */
async function openHDF5File(file) {
  const H5 = await initH5wasm();

  debugLog(`[NISAR Loader] Opening HDF5: ${file.name}`);
  debugLog(`[NISAR Loader] File size: ${(file.size / 1e9).toFixed(2)} GB`);

  // Check file size - warn for very large files
  const MAX_RECOMMENDED_SIZE = fullLoadMaxBytes() || DEFAULT_FULL_LOAD_MAX;
  if (file.size > MAX_RECOMMENDED_SIZE) {
    console.warn(`[NISAR Loader] Large file (${(file.size / 1e9).toFixed(2)} GB) - this may use significant memory`);
  }

  // Check available heap if the API is present (Chrome/Edge only)
  if (performance.memory) {
    const available = performance.memory.jsHeapSizeLimit - performance.memory.usedJSHeapSize;
    // h5wasm needs roughly 2× file size (ArrayBuffer + WASM copy)
    if (file.size * 2 > available) {
      throw new Error(
        `Not enough browser memory to load ${(file.size / 1e6).toFixed(0)} MB file. ` +
        `Available heap: ${(available / 1e6).toFixed(0)} MB, ` +
        `needed: ~${(file.size * 2 / 1e6).toFixed(0)} MB. ` +
        `Try closing other tabs or use streaming mode for large files.`
      );
    }
  }

  // Load the entire file - h5wasm requires complete files
  debugLog('[NISAR Loader] Loading file into memory...');
  const startTime = performance.now();

  let arrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch (e) {
    throw new Error(`Failed to read file into memory: ${e.message}. File may be too large for browser.`);
  }

  const loadTime = performance.now() - startTime;
  debugLog(`[NISAR Loader] File loaded in ${(loadTime / 1000).toFixed(1)}s`);

  try {
    // Create h5wasm File directly from buffer
    // h5wasm handles the virtual filesystem internally
    const h5file = new H5.File(arrayBuffer, file.name);

    // Test if we can access the root group
    const root = h5file.get('/');
    if (!root) {
      throw new Error('Failed to access root group');
    }

    debugLog('[NISAR Loader] HDF5 file opened successfully');

    return {
      h5file,
      file,
      fullLoaded: true,
      loadedSize: file.size,
    };
  } catch (e) {
    throw new Error(`Failed to open HDF5 file: ${e.message}`);
  }
}

/**
 * Open HDF5 file - wrapper that handles errors gracefully
 * @param {File} file - Local file from input[type="file"]
 * @returns {Promise<{h5file: h5wasm.File, file: File, fullLoaded: boolean, loadedSize: number}>}
 */
async function openHDF5Chunked(file) {
  // Note: Chunked/partial loading is not supported by h5wasm
  // The file must be loaded entirely into memory
  return openHDF5File(file);
}

/**
 * Safely get an HDF5 dataset or group
 */
function safeGet(h5file, path) {
  try {
    return h5file.get(path);
  } catch (e) {
    return null;
  }
}

/**
 * Safely get an attribute value from an HDF5 object
 */
function safeGetAttr(obj, attrName) {
  try {
    if (obj && obj.attrs && obj.attrs[attrName]) {
      return obj.attrs[attrName].value;
    }
  } catch (e) {
    // Attribute doesn't exist
  }
  return undefined;
}

/**
 * Get dataset layout info (for chunked reading)
 */
function getDatasetLayout(dataset) {
  try {
    return {
      shape: dataset.shape,
      dtype: dataset.dtype,
      chunks: dataset.chunks, // Chunk dimensions if chunked storage
      filters: dataset.filters,
      // h5wasm doesn't expose raw offset, but we can get chunk info
    };
  } catch (e) {
    return null;
  }
}

/**
 * Detect which SAR band (LSAR or SSAR) is present in the HDF5 file.
 *
 * NISAR products never contain both bands in one granule (§3.3).
 * This checks dataset paths discovered by h5chunk for '/science/LSAR/' or
 * '/science/SSAR/' prefixes. Falls back to 'LSAR' (L-band, primary mission).
 *
 * @param {Array} h5Datasets — from streamReader.getDatasets()
 * @returns {string} 'LSAR' or 'SSAR'
 */
function detectBand(h5Datasets) {
  for (const ds of h5Datasets) {
    if (!ds.path) continue;
    if (ds.path.includes('/SSAR/')) return 'SSAR';
    if (ds.path.includes('/LSAR/')) return 'LSAR';
  }
  return 'LSAR'; // default: L-band
}

/**
 * Detect which frequencies (A, B, or both) are present.
 *
 * Per spec §5.2, `/science/{band}/identification/listOfFrequencies` is a
 * string array of available frequency designators. We try to read that first;
 * if unavailable, we infer from dataset paths.
 *
 * @param {Object} streamReader — h5chunk reader
 * @param {Array} h5Datasets — from streamReader.getDatasets()
 * @param {Object} paths — from nisarPaths()
 * @returns {string[]} e.g. ['A'], ['A', 'B']
 */
async function detectFrequencies(streamReader, h5Datasets, paths) {
  // Strategy 1: read listOfFrequencies metadata dataset
  const dsId = streamReader.findDatasetByPath(paths.listOfFrequencies);
  if (dsId) {
    const result = await streamReader.readSmallDataset(dsId);
    if (result && result.data && result.data.length > 0) {
      const freqs = result.data.filter(f => f === 'A' || f === 'B');
      if (freqs.length > 0) {
        debugLog(`[NISAR Loader] Frequencies from metadata: [${freqs.join(', ')}]`);
        return freqs;
      }
    }
  }

  // Strategy 2: infer from dataset paths
  const freqs = new Set();
  for (const ds of h5Datasets) {
    if (!ds.path) continue;
    const m = ds.path.match(/frequency([AB])/);
    if (m) freqs.add(m[1]);
  }

  if (freqs.size > 0) {
    const result = Array.from(freqs).sort();
    debugLog(`[NISAR Loader] Frequencies from paths: [${result.join(', ')}]`);
    return result;
  }

  // No frequency evidence anywhere in the file — report nothing rather than
  // asserting frequency A exists (see detectCovarianceTerms).
  debugLog('[NISAR Loader] No frequencies detected');
  return [];
}

/**
 * Detect which covariance terms are present for a given frequency.
 *
 * Per spec §5.3, `listOfCovarianceTerms` and `listOfPolarizations` at
 * `/science/{band}/GCOV/grids/frequency{f}/` enumerate the available terms.
 * We try those first; if unavailable, we scan dataset paths.
 *
 * @param {Object} streamReader
 * @param {Array} h5Datasets
 * @param {Object} paths — from nisarPaths()
 * @param {string} freq — 'A' or 'B'
 * @returns {string[]} e.g. ['HHHH', 'HVHV', 'VHVH', 'VVVV']
 */
async function detectCovarianceTerms(streamReader, h5Datasets, paths, freq) {
  // Strategy 1: listOfCovarianceTerms (covers both diagonal + off-diagonal)
  let dsId = streamReader.findDatasetByPath(paths.listOfCovarianceTerms(freq));
  if (dsId) {
    const result = await streamReader.readSmallDataset(dsId);
    if (result && result.data && result.data.length > 0) {
      const terms = result.data.filter(t => COV_TERM_SET.has(t));
      if (terms.length > 0) {
        debugLog(`[NISAR Loader] Covariance terms (freq ${freq}) from metadata: [${terms.join(', ')}]`);
        return terms;
      }
    }
  }

  // Strategy 2: listOfPolarizations (subset — only diagonal terms HH, HV, VH, VV)
  dsId = streamReader.findDatasetByPath(paths.listOfPolarizations(freq));
  if (dsId) {
    const result = await streamReader.readSmallDataset(dsId);
    if (result && result.data && result.data.length > 0) {
      // listOfPolarizations contains e.g. ['HH', 'HV', 'VH', 'VV']
      // Map to diagonal covariance terms: HH → HHHH, HV → HVHV, etc.
      const terms = result.data
        .map(p => p.trim())
        .filter(p => p.length === 2)
        .map(p => `${p}${p}`); // HH → HHHH
      if (terms.length > 0) {
        debugLog(`[NISAR Loader] Polarizations (freq ${freq}) from metadata: [${terms.join(', ')}]`);
        return terms;
      }
    }
  }

  // Strategy 3: scan dataset paths for known term names
  const freqPrefix = paths.freqGrid(freq);
  const found = [];
  for (const ds of h5Datasets) {
    if (!ds.path) continue;
    if (!ds.path.startsWith(freqPrefix)) continue;
    const tail = ds.path.slice(freqPrefix.length + 1); // +1 for '/'
    if (COV_TERM_SET.has(tail)) {
      found.push(tail);
    }
  }
  if (found.length > 0) {
    debugLog(`[NISAR Loader] Covariance terms (freq ${freq}) from paths: [${found.join(', ')}]`);
    return found;
  }

  // Strategy 4: look at dataset shapes — 2D Float32 datasets under this frequency
  // whose names match known patterns
  const shapeCandidates = h5Datasets.filter(ds =>
    ds.shape?.length === 2 && ds.dtype === 'float32'
  );
  if (shapeCandidates.length >= 4) {
    debugLog(`[NISAR Loader] Falling back to shape-based detection (${shapeCandidates.length} 2D float32 datasets)`);
    return DIAGONAL_TERMS.slice(0, 4); // conservative default
  }

  // No evidence of any covariance term. Previously this returned a full
  // quad-pol default, so a file that yielded nothing — a truncated download,
  // most commonly — was reported as containing HHHH/HVHV/VHVH/VVVV. That is
  // fabricated: listNISARDatasets "succeeded" while the actual load failed,
  // which sends the reader hunting for a loader defect. Report nothing found.
  debugLog(`[NISAR Loader] No covariance terms detected for freq ${freq}`);
  return [];
}

/**
 * List available datasets in a NISAR GCOV file
 * Uses streaming for large files, full load for small files.
 *
 * Reads product structure from spec-defined metadata paths:
 *   - listOfFrequencies → which frequencies exist
 *   - listOfCovarianceTerms / listOfPolarizations → which terms per frequency
 *
 * @param {File} file - HDF5 file
 * @returns {Promise<Array<{frequency: string, polarization: string, band: string}>>}
 */
export async function listNISARDatasets(file) {
  debugLog('[NISAR Loader] Listing available datasets...');
  debugLog(`[NISAR Loader] File size: ${(file.size / 1e6).toFixed(1)} MB`);

  // For large files, we MUST use streaming - h5wasm will crash
  const MAX_FULL_LOAD_SIZE = fullLoadMaxBytes();
  if (file.size > MAX_FULL_LOAD_SIZE) {
    debugLog('[NISAR Loader] Large file - using streaming mode');

    try {
      // Use lazy tree-walking for fast, efficient metadata loading
      const streamReader = await openH5ChunkFile(file);
      const h5Datasets = streamReader.getDatasets();

      debugLog(`[h5chunk] Found ${h5Datasets.length} datasets`);
      h5Datasets.forEach(d => {
        debugLog(`[h5chunk]   - ${d.path || d.id}: ${d.shape?.join('x')} ${d.dtype}, ${d.numChunks} chunks`);
      });

      // Detect product structure from spec paths
      const band = detectBand(h5Datasets);
      const paths = nisarPaths(band, 'GCOV');
      const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);

      const datasets = [];
      for (const freq of frequencies) {
        const terms = await detectCovarianceTerms(streamReader, h5Datasets, paths, freq);
        for (const term of terms) {
          const dsPath = paths.dataset(freq, term);
          const dsId = streamReader.findDatasetByPath(dsPath);
          const attrs = dsId != null ? (streamReader.getDatasetAttributes?.(dsId) || {}) : {};
          const stats = (attrs.mean_value != null && attrs.sample_stddev != null)
            ? { mean_value: attrs.mean_value, sample_stddev: attrs.sample_stddev }
            : null;
          datasets.push({ frequency: freq, polarization: term, band, stats });
        }
      }

      debugLog(`[NISAR Loader] Detected ${datasets.length} datasets (${band}, freq ${frequencies.join('+')})`);
      return datasets;

    } catch (e) {
      console.error('[NISAR Loader] Streaming mode failed:', e);
      const sizeGB = (file.size / 1e9).toFixed(2);
      const msg = e.message || '';
      let detail;
      if (msg.includes('abort') || msg.includes('timeout') || msg.includes('network')) {
        detail = `Network error reading ${sizeGB} GB file: ${msg}. Check your connection and try again.`;
      } else if (msg.includes('signature') || msg.includes('superblock') || msg.includes('Invalid HDF5')) {
        detail = `Corrupted or non-HDF5 file (${sizeGB} GB): ${msg}. Verify the file is a valid NISAR GCOV product.`;
      } else if (msg.includes('memory') || msg.includes('heap') || msg.includes('allocat')) {
        detail = `Out of memory loading ${sizeGB} GB file: ${msg}. Close other tabs or use a smaller file.`;
      } else {
        detail = `Streaming failed for ${sizeGB} GB file: ${msg}. ` +
          `Consider using a smaller file (<500MB) or converting to Cloud Optimized GeoTIFF.`;
      }
      throw new Error(detail);
    }
  }

  // Small files: use h5wasm
  const { h5file, loadedSize } = await openHDF5Chunked(file);
  debugLog(`[NISAR Loader] File opened with ${(loadedSize / 1e6).toFixed(1)} MB loaded`);

  // Detect band
  let band = 'LSAR';
  if (safeGet(h5file, '/science/SSAR')) band = 'SSAR';

  const paths = nisarPaths(band, 'GCOV');
  const datasets = [];

  try {
    // Read listOfFrequencies if available
    let frequencies = ['A', 'B']; // check both
    const freqDs = safeGet(h5file, paths.listOfFrequencies);
    if (freqDs) {
      try {
        const val = freqDs.value;
        if (val && val.length > 0) {
          frequencies = Array.isArray(val) ? val : [val];
        }
      } catch (e) { /* use default */ }
    }

    for (const freq of frequencies) {
      const freqPath = paths.freqGrid(freq);
      const freqGroup = safeGet(h5file, freqPath);

      if (freqGroup) {
        // Try to read listOfCovarianceTerms first
        let terms = null;
        const termsDs = safeGet(h5file, paths.listOfCovarianceTerms(freq));
        if (termsDs) {
          try {
            const val = termsDs.value;
            if (val && val.length > 0) {
              terms = Array.isArray(val) ? val : [val];
            }
          } catch (e) { /* fall through */ }
        }

        // Fall back to scanning for known polarization datasets
        if (!terms) {
          terms = ALL_COV_TERMS;
        }

        for (const term of terms) {
          const datasetPath = `${freqPath}/${term}`;
          const dataset = safeGet(h5file, datasetPath);

          if (dataset && dataset.shape && dataset.shape.length === 2) {
            const dsStats = getDatasetStats(dataset);
            const stats = (dsStats.mean_value != null && dsStats.sample_stddev != null)
              ? { mean_value: dsStats.mean_value, sample_stddev: dsStats.sample_stddev }
              : null;
            datasets.push({ frequency: freq, polarization: term, band, stats });
            debugLog(`[NISAR Loader] Found dataset: frequency${freq}/${term}`);
          }
        }
      }
    }
  } catch (e) {
    console.error('[NISAR Loader] Error listing datasets:', e);
  }

  debugLog(`[NISAR Loader] Found ${datasets.length} datasets`);
  return datasets;
}

/**
 * Extract geospatial metadata from NISAR GCOV file
 */
/**
 * Extract geospatial metadata from NISAR GCOV file.
 *
 * Per spec §5.3, projection and coordinates live directly under the
 * frequency grid group:
 *   .../grids/frequency{f}/projection   (UInt32 scalar, EPSG + attrs)
 *   .../grids/frequency{f}/xCoordinates (Float64 1D, meters in projection)
 *   .../grids/frequency{f}/yCoordinates (Float64 1D, meters in projection)
 *   .../grids/frequency{f}/xCoordinateSpacing (Float64 scalar, meters)
 *   .../grids/frequency{f}/yCoordinateSpacing (Float64 scalar, meters)
 *
 * @param {h5wasm.File} h5file
 * @param {string} frequency — 'A' or 'B'
 * @param {string} [band='LSAR'] — 'LSAR' or 'SSAR'
 */
async function extractMetadata(h5file, frequency, band = 'LSAR') {
  debugLog(`[NISAR Loader] Extracting metadata (${band}, freq ${frequency})...`);

  const paths = nisarPaths(band, 'GCOV');

  // ── 1. Projection (spec §5.3, Table 5-3) ──
  // Primary location per spec: grids/frequency{f}/projection
  let projDataset = safeGet(h5file, paths.projection(frequency));

  // Fallback: try the other frequency
  if (!projDataset) {
    const otherFreq = frequency === 'A' ? 'B' : 'A';
    projDataset = safeGet(h5file, paths.projection(otherFreq));
  }

  // Last resort fallbacks (legacy/non-standard files)
  if (!projDataset) {
    projDataset = safeGet(h5file, `${paths.processing}/projection`);
  }
  if (!projDataset) {
    projDataset = safeGet(h5file, `${paths.radarGrid}/projection`);
  }

  let epsgCode = null;
  let utmZone = null;

  if (projDataset) {
    // Try reading the projection dataset value (UInt32 scalar = EPSG code)
    try {
      const projVal = projDataset.value;
      if (typeof projVal === 'number' && projVal > 1000) {
        epsgCode = projVal;
      }
    } catch (e) { /* attribute fallback below */ }

    // Also check attributes (some files store EPSG as attribute)
    const attrEpsg = safeGetAttr(projDataset, 'epsg_code');
    if (!epsgCode && attrEpsg > 1000) epsgCode = attrEpsg;

    // Parse spatial_ref WKT for EPSG code
    if (!epsgCode) {
      const spatialRef = safeGetAttr(projDataset, 'spatial_ref');
      if (spatialRef) {
        const wktEpsg = parseEpsgFromWkt(String(spatialRef));
        if (wktEpsg) epsgCode = wktEpsg;
      }
    }

    utmZone = safeGetAttr(projDataset, 'utm_zone_number');
    debugLog(`[NISAR Loader] Projection: EPSG:${epsgCode}, UTM Zone: ${utmZone}`);
  }

  // ── 2. Coordinate arrays (spec §5.3, Table 5-3) ──
  // Primary: grids/frequency{f}/xCoordinates, yCoordinates
  let xCoordsDataset = safeGet(h5file, paths.xCoordinates(frequency));
  let yCoordsDataset = safeGet(h5file, paths.yCoordinates(frequency));

  // Fallback: other frequency
  if (!xCoordsDataset) {
    const otherFreq = frequency === 'A' ? 'B' : 'A';
    xCoordsDataset = safeGet(h5file, paths.xCoordinates(otherFreq));
    yCoordsDataset = safeGet(h5file, paths.yCoordinates(otherFreq));
  }

  // Legacy fallbacks
  if (!xCoordsDataset) {
    xCoordsDataset = safeGet(h5file, `${paths.processing}/xCoordinates`);
    yCoordsDataset = safeGet(h5file, `${paths.processing}/yCoordinates`);
  }
  if (!xCoordsDataset) {
    xCoordsDataset = safeGet(h5file, `${paths.radarGrid}/xCoordinates`);
    yCoordsDataset = safeGet(h5file, `${paths.radarGrid}/yCoordinates`);
  }

  let xCoords = null, yCoords = null;
  let width, height;
  let bounds;

  if (xCoordsDataset && yCoordsDataset) {
    xCoords = xCoordsDataset.value;
    yCoords = yCoordsDataset.value;

    width = xCoords.length;
    height = yCoords.length;

    // Calculate bounds from coordinate arrays
    const minX = Math.min(xCoords[0], xCoords[xCoords.length - 1]);
    const maxX = Math.max(xCoords[0], xCoords[xCoords.length - 1]);
    const minY = Math.min(yCoords[0], yCoords[yCoords.length - 1]);
    const maxY = Math.max(yCoords[0], yCoords[yCoords.length - 1]);

    bounds = [minX, minY, maxX, maxY];
    debugLog(`[NISAR Loader] Bounds from coordinates: [${bounds.join(', ')}]`);
  } else {
    // Get dimensions from a dataset — try spec-standard diagonal terms
    const freqGridPath = paths.freqGrid(frequency);
    const sampleDataset =
      safeGet(h5file, `${freqGridPath}/HHHH`) ||
      safeGet(h5file, `${freqGridPath}/VVVV`) ||
      safeGet(h5file, `${freqGridPath}/RHRH`) ||
      safeGet(h5file, `${freqGridPath}/RVRV`);

    if (sampleDataset && sampleDataset.shape) {
      height = sampleDataset.shape[0];
      width = sampleDataset.shape[1];
      debugLog(`[NISAR Loader] Dimensions from dataset: ${width}x${height}`);
    } else {
      throw new Error('Could not determine image dimensions');
    }

    // Try coordinate spacing to compute bounds (spec §5.3)
    const xSpacingDs = safeGet(h5file, paths.xCoordinateSpacing(frequency));
    const ySpacingDs = safeGet(h5file, paths.yCoordinateSpacing(frequency));

    if (xSpacingDs && ySpacingDs) {
      const dx = xSpacingDs.value;
      const dy = ySpacingDs.value; // negative for north-up
      // Without origin coordinates, use pixel-coordinate bounds
      bounds = [0, 0, width * Math.abs(dx), height * Math.abs(dy)];
      debugLog(`[NISAR Loader] Bounds from spacing: [${bounds.join(', ')}]`);
    } else {
      // Use dummy bounds - this shouldn't happen with valid GCOV files
      console.warn('[NISAR Loader] Could not find coordinate or spacing info');
      bounds = [0, 0, width, height];
    }
  }

  // Finalize EPSG: infer from UTM zone + bounds if not yet determined
  if (!epsgCode && utmZone && bounds) {
    epsgCode = inferUtmEpsg(utmZone, bounds);
    debugLog(`[NISAR Loader] EPSG inferred from utm_zone=${utmZone}: ${epsgCode}`);
  }
  if (!epsgCode) {
    epsgCode = 4326;
    if (bounds[0] >= 100000 && bounds[2] <= 900000) {
      console.warn(`[NISAR Loader] Coordinates appear UTM but no CRS detected!`);
    }
    console.warn(`[NISAR Loader] No projection found, using fallback: EPSG:${epsgCode}`);
  }

  // Calculate pixel size
  const pixelSizeX = (bounds[2] - bounds[0]) / (width - 1 || 1);
  const pixelSizeY = (bounds[3] - bounds[1]) / (height - 1 || 1);

  return {
    bounds,
    crs: `EPSG:${epsgCode}`,
    width,
    height,
    xCoords,
    yCoords,
    utmZone,
    pixelSizeX,
    pixelSizeY,
  };
}

/**
 * Extract EPSG code from a WKT CRS string (spatial_ref attribute).
 * Handles both WKT1 (AUTHORITY["EPSG","32718"]) and WKT2 (ID["EPSG",32718]) formats.
 * @param {string} wkt
 * @returns {number|null}
 */
function parseEpsgFromWkt(wkt) {
  if (!wkt || typeof wkt !== 'string') return null;
  // WKT1: AUTHORITY["EPSG","32718"]
  const wkt1 = wkt.match(/AUTHORITY\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]/i);
  if (wkt1) return parseInt(wkt1[1]);
  // WKT2: ID["EPSG",32718]
  const wkt2 = wkt.match(/ID\s*\[\s*"EPSG"\s*,\s*(\d+)\s*\]/i);
  if (wkt2) return parseInt(wkt2[1]);
  return null;
}

/**
 * Infer UTM EPSG code from UTM zone number and coordinate bounds.
 * @param {number} zone — UTM zone (1-60)
 * @param {number[]} bounds — [minX, minY, maxX, maxY] in meters
 * @returns {number} EPSG code (326xx for north, 327xx for south)
 */
function inferUtmEpsg(zone, bounds) {
  // Southern hemisphere: northing < ~5,500,000 with false northing 10M → actual northing > 5M
  // In practice: southern hemisphere has northing values > 1,100,000 and < 10,000,000
  // Northern hemisphere: northing < 9,400,000 (typically < 5,000,000)
  const maxY = bounds[3];
  const isSouth = maxY > 5500000; // southern hemisphere UTM uses 10M false northing
  return isSouth ? 32700 + zone : 32600 + zone;
}

/**
 * Parse WKT POLYGON to bounds [minX, minY, maxX, maxY]
 */
function parseBoundingBoxWKT(wkt) {
  // WKT format: POLYGON ((x1 y1, x2 y2, x3 y3, x4 y4, x1 y1))
  const match = wkt.match(/POLYGON\s*\(\(([^)]+)\)\)/i);
  if (!match) {
    console.warn('[NISAR Loader] Could not parse WKT:', wkt);
    return [0, 0, 1, 1];
  }

  const coords = match[1].split(',').map(pair => {
    const [x, y] = pair.trim().split(/\s+/).map(Number);
    return { x, y };
  });

  const xs = coords.map(c => c.x);
  const ys = coords.map(c => c.y);

  return [
    Math.min(...xs),
    Math.min(...ys),
    Math.max(...xs),
    Math.max(...ys),
  ];
}

/**
 * Get statistics from dataset attributes
 */
function getDatasetStats(dataset) {
  return {
    min_value: safeGetAttr(dataset, 'min_value'),
    max_value: safeGetAttr(dataset, 'max_value'),
    mean_value: safeGetAttr(dataset, 'mean_value'),
    sample_stddev: safeGetAttr(dataset, 'sample_stddev'),
  };
}

/**
 * Resample source data to a fixed tile size.
 *
 * Two modes controlled by `multiLook`:
 *   false → nearest-neighbour (fast preview, raw speckle)
 *   true  → box-filter area average (spatial multi-looking, suppresses
 *           speckle by ~1/√N where N = source pixels per output pixel)
 *
 * All averaging is done in LINEAR POWER space.  The dB transform is
 * applied later in createSARTexture, which is the correct order —
 * mean(log(x)) ≠ log(mean(x)).
 *
 * When upsampling (src smaller than dst) always uses bilinear
 * interpolation since there's no averaging to do.
 */
function resampleToTileSize(srcData, srcWidth, srcHeight, tileSize, fillValue, multiLook = false) {
  const dstData = new Float32Array(tileSize * tileSize);

  const scaleX = srcWidth / tileSize;
  const scaleY = srcHeight / tileSize;

  // If upsampling or 1:1, use bilinear (same for both modes)
  if (scaleX <= 1 && scaleY <= 1) {
    for (let dstY = 0; dstY < tileSize; dstY++) {
      for (let dstX = 0; dstX < tileSize; dstX++) {
        const srcX = dstX * scaleX;
        const srcY = dstY * scaleY;
        const x0 = Math.floor(srcX);
        const y0 = Math.floor(srcY);
        const x1 = Math.min(x0 + 1, srcWidth - 1);
        const y1 = Math.min(y0 + 1, srcHeight - 1);
        const fx = srcX - x0;
        const fy = srcY - y0;
        const v00 = srcData[y0 * srcWidth + x0];
        const v10 = srcData[y0 * srcWidth + x1];
        const v01 = srcData[y1 * srcWidth + x0];
        const v11 = srcData[y1 * srcWidth + x1];
        const isValid = v => v !== fillValue && !isNaN(v) && isFinite(v);
        if (isValid(v00) && isValid(v10) && isValid(v01) && isValid(v11)) {
          dstData[dstY * tileSize + dstX] =
            v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) +
            v01 * (1 - fx) * fy + v11 * fx * fy;
        } else {
          const vals = [v00, v10, v01, v11].filter(isValid);
          dstData[dstY * tileSize + dstX] = vals.length > 0 ? vals[0] : 0;
        }
      }
    }
    return dstData;
  }

  // Fast preview: nearest-neighbour (one sample per output pixel)
  if (!multiLook) {
    for (let dstY = 0; dstY < tileSize; dstY++) {
      const srcY = Math.min(Math.floor((dstY + 0.5) * scaleY), srcHeight - 1);
      const rowOffset = srcY * srcWidth;
      for (let dstX = 0; dstX < tileSize; dstX++) {
        const srcX = Math.min(Math.floor((dstX + 0.5) * scaleX), srcWidth - 1);
        const v = srcData[rowOffset + srcX];
        dstData[dstY * tileSize + dstX] = (v > 0 && !isNaN(v) && isFinite(v)) ? v : 0;
      }
    }
    return dstData;
  }

  // Multi-look: box-filter (area average)
  // Average ALL source pixels whose centers fall inside the output pixel footprint.
  for (let dstY = 0; dstY < tileSize; dstY++) {
    const srcY0 = Math.floor(dstY * scaleY);
    const srcY1 = Math.min(Math.floor((dstY + 1) * scaleY), srcHeight);

    for (let dstX = 0; dstX < tileSize; dstX++) {
      const srcX0 = Math.floor(dstX * scaleX);
      const srcX1 = Math.min(Math.floor((dstX + 1) * scaleX), srcWidth);

      let sum = 0;
      let count = 0;

      for (let sy = srcY0; sy < srcY1; sy++) {
        const rowOffset = sy * srcWidth;
        for (let sx = srcX0; sx < srcX1; sx++) {
          const v = srcData[rowOffset + sx];
          if (v !== fillValue && !isNaN(v) && isFinite(v) && v > 0) {
            sum += v;
            count++;
          }
        }
      }

      // Majority rule: a box with under half valid pixels is past the swath
      // edge — averaging the few valid ones would dilate the edge outward.
      const boxArea = (srcY1 - srcY0) * (srcX1 - srcX0);
      dstData[dstY * tileSize + dstX] =
        (count > 0 && count * 2 >= boxArea) ? sum / count : 0;
    }
  }

  return dstData;
}

/**
 * Load a NISAR GCOV HDF5 file using streaming mode (h5chunk)
 * This is used for large files that would crash h5wasm
 * @private
 */
/**
 * The other frequency of a GCOV file, if it holds every listed term.
 * Whether it is actually coarser is checked once it is opened.
 */
function coarseFrequencyFor(h5Datasets, frequencies, activeFreq, terms) {
  const other = frequencies.find(f => f !== activeFreq);
  if (!other) return null;
  const has = (term) => h5Datasets.some(d => d.path && d.path.endsWith(`/frequency${other}/${term}`));
  return terms.every(has) ? other : null;
}

/**
 * Draw overview tiles from the coarser frequency of the same granule.
 *
 * NISAR GCOV carries a second frequency on a coarser grid over the same
 * footprint (e.g. A at 10 m, B at 80 m). HDF5 chunks are deflated whole, so an
 * overview drawn from the fine grid costs every chunk under the tile: the full
 * extent of a 31824×31680 RGB scene was 11.7k chunk reads (3.4 GB), against
 * 192 reads from the coarse grid. Tiles at least COARSE_MIN_DECIMATION times
 * coarser than the coarse grid are served from it; everything else (zoomed-in
 * tiles, pixel values, export) stays on `fine`. The coarse frequency is a
 * different sub-band, so its radiometry differs slightly (≈0.1 dB in the mean
 * on the scene measured).
 *
 * Mutates `fine` in place — its accessors (onRefine) must survive.
 *
 * @param {Object} fine - loader result
 * @param {string[]} tileFns - names of its tile functions to wrap
 * @param {() => Promise<Object>} loadCoarse - opens the coarse loader (lazily, once)
 */
// The coarse grid draws a tile only while it is decimated at least this much
// to do so. At 1 it was used right up to its own resolution, so the zoom
// level just before the switch showed the coarse sub-band at 1:1. At 2 the
// fine frequency takes over one zoom level sooner, at up to 4× the chunk
// reads for tiles of that one level. Each further doubling moves the switch
// one more level out and costs 4× again.
export const COARSE_MIN_DECIMATION = 2;

/** Exported for tests. */
export function attachCoarseOverview(fine, tileFns, loadCoarse) {
  const TILE = 256;
  let coarse = null;            // loader, or false once ruled out
  let pending = null;
  const getCoarse = () => {
    if (coarse !== null) return Promise.resolve(coarse);
    if (!pending) {
      pending = loadCoarse().then((ov) => {
        // Usable only if coarser, same CRS, and the same footprint
        // (pixel-edge extents agree to within one coarse pixel).
        const edges = (l) => {
          // worldBounds are pixel centres; not every loader reports pixelSpacing.
          const [x0, y0, x1, y1] = l.worldBounds;
          const sx = (x1 - x0) / Math.max(1, l.width - 1) / 2, sy = (y1 - y0) / Math.max(1, l.height - 1) / 2;
          return [x0 - sx, y0 - sy, x1 + sx, y1 + sy];
        };
        const a = edges(fine), b = edges(ov);
        const tol = (ov.worldBounds[2] - ov.worldBounds[0]) / Math.max(1, ov.width - 1);
        const ok = ov.crs === fine.crs && ov.width * 2 <= fine.width
          && a.every((v, i) => Math.abs(v - b[i]) <= tol);
        if (!ok) return false;
        // Repaints from the coarse loader's own refinement reach the app.
        if ('onRefine' in ov) ov.onRefine = (...args) => fine.onRefine?.(...args);
        debugLog(`[NISAR Loader] Overview tiles from the ${ov.width}×${ov.height} grid`);
        return ov;
      }).catch((e) => {
        console.warn('[NISAR Loader] Coarse-frequency overview unavailable:', e.message);
        return false;
      }).then((ov) => { coarse = ov; return ov; });
    }
    return pending;
  };

  for (const name of tileFns) {
    const fineTile = fine[name];
    fine[name] = async (req = {}) => {
      const ov = coarse === false ? false : await getCoarse();
      if (!ov) return fineTile(req);
      // Source pixels per tile pixel on the fine grid (same maths as the loaders).
      const { bbox, z = 0 } = req;
      const [aX0, aY0, aX1, aY1] = fine.bounds;
      const hasBbox = bbox && bbox.left !== undefined;
      const fracW = hasBbox ? Math.abs(bbox.right - bbox.left) / ((aX1 - aX0) || 1) : 1 / Math.pow(2, z);
      const fracH = hasBbox ? Math.abs(bbox.bottom - bbox.top) / ((aY1 - aY0) || 1) : 1 / Math.pow(2, z);
      const step = Math.min(fracW * fine.width, fracH * fine.height) / TILE;
      if (step < COARSE_MIN_DECIMATION * fine.width / ov.width) return fineTile(req);
      let ovReq = req;
      if (hasBbox) {
        // bbox is in the fine loader's bounds; map it by fraction.
        const [bX0, bY0, bX1, bY1] = ov.bounds;
        const fx = (v) => bX0 + ((v - aX0) / ((aX1 - aX0) || 1)) * (bX1 - bX0);
        const fy = (v) => bY0 + ((v - aY0) / ((aY1 - aY0) || 1)) * (bY1 - bY0);
        ovReq = { ...req, bbox: { left: fx(bbox.left), right: fx(bbox.right), top: fy(bbox.top), bottom: fy(bbox.bottom) } };
      }
      return (await ov[name](ovReq)) || fineTile(req);
    };
  }

  // The warm-up belongs to whichever grid draws the overview.
  const finePrefetch = fine.prefetchOverviewChunks;
  if (finePrefetch) {
    fine.prefetchOverviewChunks = async (...args) => {
      const ov = await getCoarse();
      return ov?.prefetchOverviewChunks ? ov.prefetchOverviewChunks(...args) : finePrefetch(...args);
    };
  }

  /** Resolves to { frequency, width, height, spacing } of the overview grid, or null. */
  fine.overviewInfo = () => getCoarse().then(ov => ov
    ? { frequency: ov.frequency, width: ov.width, height: ov.height,
        spacing: (ov.worldBounds[2] - ov.worldBounds[0]) / Math.max(1, ov.width - 1) }
    : null);
}

async function loadNISARGCOVStreaming(file, options = {}) {
  const {
    frequency = 'A',
    polarization = 'HHHH',
    onProgress,
    signal,
    // false for the inner overview loader (it must not look for its own).
    overview: allowOverview = true,
  } = options;

  const progress = createLoadProgress(onProgress);
  throwIfAborted(signal);
  progress.setPhase('opening');

  debugLog('[NISAR Loader] Opening with h5chunk streaming...');

  // Open with h5chunk - uses lazy tree-walking by default
  // With lazy mode: reads ~10KB + remote object headers (~1-2MB) + on-demand B-trees
  const streamReader = await openH5ChunkFile(file); // Let h5chunk decide based on lazyTreeWalking flag
  // W030: the load-scoped user-cancel signal reaches the range reads themselves;
  // the per-tile deck.gl signal (W003) is a separate channel and stays out of here.
  streamReader.setLoadSignal?.(signal || null);
  throwIfAborted(signal);
  progress.setPhase('metadata');

  // Get discovered datasets
  const h5Datasets = streamReader.getDatasets();
  debugLog(`[NISAR Loader] h5chunk discovered ${h5Datasets.length} datasets`);

  // Detect product structure from spec paths
  const band = detectBand(h5Datasets);
  const paths = nisarPaths(band, 'GCOV');
  const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);
  const activeFreq = frequencies.includes(frequency) ? frequency : frequencies[0];

  debugLog(`[NISAR Loader] Detected: band=${band}, frequencies=[${frequencies}], active=${activeFreq}`);

  // Read product identification metadata EARLY (before coordinate loading)
  // This allows metadata panel to populate instantly while other data loads
  const identification = await readProductIdentification(streamReader, paths, activeFreq, 'streaming');
  debugLog(`[NISAR Loader] Product identification loaded: ${Object.keys(identification).length} fields`);

  // Find the requested dataset by spec path
  let selectedDataset = null;
  let selectedDatasetId = null;

  // Strategy 1: Find by exact spec path
  const targetPath = paths.dataset(activeFreq, polarization);
  selectedDatasetId = streamReader.findDatasetByPath(targetPath);
  if (selectedDatasetId) {
    const ds = h5Datasets.find(d => d.id === selectedDatasetId);
    if (ds && ds.shape?.length === 2) {
      selectedDataset = ds;
      debugLog(`[NISAR Loader] Matched ${polarization} by spec path: ${targetPath}`);
    }
  }

  // Strategy 2: Match by path tail, preferring the correct frequency
  if (!selectedDataset) {
    let fallback = null;
    for (const ds of h5Datasets) {
      if (ds.shape?.length === 2 && ds.path) {
        const tail = ds.path.split('/').pop();
        if (tail === polarization) {
          // Prefer datasets under the active frequency
          if (ds.path.includes(`frequency${activeFreq}`)) {
            selectedDataset = ds;
            selectedDatasetId = ds.id;
            debugLog(`[NISAR Loader] Matched ${polarization} by path tail (freq ${activeFreq}): ${ds.path}`);
            break;
          } else if (!fallback) {
            fallback = ds;
          }
        }
      }
    }
    if (!selectedDataset && fallback) {
      selectedDataset = fallback;
      selectedDatasetId = fallback.id;
      debugLog(`[NISAR Loader] Matched ${polarization} by path tail (fallback freq): ${fallback.path}`);
    }
  }

  // Strategy 3: Fall back to largest 2D dataset
  if (!selectedDataset) {
    for (const ds of h5Datasets) {
      if (ds.shape?.length === 2) {
        const [h, w] = ds.shape;
        if (w >= 1000 && h >= 1000) {
          if (!selectedDataset || (w * h > selectedDataset.shape[0] * selectedDataset.shape[1])) {
            selectedDataset = ds;
            selectedDatasetId = ds.id;
          }
        }
      }
    }
  }

  if (!selectedDataset) {
    const datasets2D = h5Datasets.filter(d => d.shape?.length === 2);
    if (datasets2D.length > 0) {
      datasets2D.sort((a, b) => (b.shape[0] * b.shape[1]) - (a.shape[0] * a.shape[1]));
      selectedDataset = datasets2D[0];
      selectedDatasetId = selectedDataset.id;
    }
  }

  if (!selectedDataset) {
    throw new Error('No suitable 2D dataset found in HDF5 file');
  }

  const [height, width] = selectedDataset.shape;
  const chunkH = selectedDataset.chunkDims?.[0] || 512;
  const chunkW = selectedDataset.chunkDims?.[1] || 512;

  debugLog(`[NISAR Loader] Selected dataset: ${selectedDatasetId}`);
  debugLog(`[NISAR Loader] Dimensions: ${width}x${height}`);
  debugLog(`[NISAR Loader] Data type: ${selectedDataset.dtype}`);
  debugLog(`[NISAR Loader] Chunk size: ${chunkW}x${chunkH}`);
  debugLog(`[NISAR Loader] Chunks: ${selectedDataset.numChunks}`);

  // ── Read CRS from projection dataset + attributes (NISAR spec §3.2.5) ──
  let crs = null;
  let utmZoneFromAttr = null;
  const projId = streamReader.findDatasetByPath(paths.projection(activeFreq));
  try {
    if (projId != null) {
      // Primary: read the projection dataset value (EPSG code as uint32 scalar)
      const projData = await streamReader.readSmallDataset(projId);
      if (projData?.data?.[0] > 0) {
        // _decodeData converts uint32→float32, so round to integer EPSG code
        const epsgVal = Math.round(projData.data[0]);
        if (epsgVal > 1000 && epsgVal < 100000) {
          crs = `EPSG:${epsgVal}`;
          debugLog(`[NISAR Loader] CRS from projection dataset value: ${crs}`);
        }
      }
      // Also read projection attributes (epsg_code, spatial_ref, utm_zone_number, etc.)
      const projAttrs = streamReader.getDatasetAttributes(projId);
      if (projAttrs) {
        debugLog(`[NISAR Loader] Projection attributes:`, Object.keys(projAttrs).join(', '));
        // Use epsg_code attribute as fallback if dataset value wasn't readable
        if (!crs && projAttrs.epsg_code > 0) {
          crs = `EPSG:${Math.round(projAttrs.epsg_code)}`;
          debugLog(`[NISAR Loader] CRS from epsg_code attribute: ${crs}`);
        }
        // Parse spatial_ref WKT for EPSG code
        if (!crs && projAttrs.spatial_ref) {
          debugLog(`[NISAR Loader] spatial_ref: ${String(projAttrs.spatial_ref).substring(0, 100)}...`);
          const epsgFromWkt = parseEpsgFromWkt(String(projAttrs.spatial_ref));
          if (epsgFromWkt) {
            crs = `EPSG:${epsgFromWkt}`;
            debugLog(`[NISAR Loader] CRS from spatial_ref WKT: ${crs}`);
          }
        }
        // Store utm_zone_number for later inference
        if (projAttrs.utm_zone_number > 0) {
          utmZoneFromAttr = Math.round(projAttrs.utm_zone_number);
          debugLog(`[NISAR Loader] UTM zone from attribute: ${utmZoneFromAttr}`);
        }
      }
    } else {
      console.warn(`[NISAR Loader] Projection dataset not found at: ${paths.projection(activeFreq)}`);
    }
  } catch (e) {
    console.warn(`[NISAR Loader] Could not read projection:`, e.message);
  }
  // CRS will be finalized after reading coordinates (UTM inference needs worldBounds)

  // ── Read geolocation: coordinate arrays + spacing (NISAR spec §3.2.5) ──
  // Uses a 3-tier fallback chain per CF 1.7 conventions:
  //   1. Full xCoordinates/yCoordinates arrays (exact bounds)
  //   2. Endpoint reading: just first/last element of coordinate arrays (efficient)
  //   3. Spacing datasets + first coordinate element (computed bounds)
  let bounds = [0, 0, width, height];
  let worldBounds = null;
  let pixelSizeX = 1;
  let pixelSizeY = 1;
  let xCoords = null;
  let yCoords = null;

  const xCoordId = streamReader.findDatasetByPath(paths.xCoordinates(activeFreq));
  const yCoordId = streamReader.findDatasetByPath(paths.yCoordinates(activeFreq));

  // ── Authoritative pixel spacing from xCoordinateSpacing / yCoordinateSpacing ──
  // These scalar datasets encode the true posting (bandwidth-dependent: 20m for
  // 80/20 MHz, 10m for 40 MHz).  Read them FIRST so Tiers 1–2 don't need to
  // infer spacing from extent / dimensions (which fails when coordinate arrays
  // have more elements than the data grid).
  let spacingFromFile = false;
  try {
    const xSpacingId = streamReader.findDatasetByPath(paths.xCoordinateSpacing(activeFreq));
    const ySpacingId = streamReader.findDatasetByPath(paths.yCoordinateSpacing(activeFreq));
    if (xSpacingId != null && ySpacingId != null) {
      const xSpData = await streamReader.readSmallDataset(xSpacingId);
      const ySpData = await streamReader.readSmallDataset(ySpacingId);
      if (xSpData?.data?.[0] && ySpData?.data?.[0]) {
        pixelSizeX = Math.abs(xSpData.data[0]);
        pixelSizeY = Math.abs(ySpData.data[0]);
        spacingFromFile = true;
        debugLog(`[NISAR Loader] Pixel spacing from file: ${pixelSizeX.toFixed(1)}m x ${pixelSizeY.toFixed(1)}m`);
      }
    }
  } catch (e) {
    console.warn(`[NISAR Loader] Could not read spacing datasets:`, e.message);
  }

  // ── Bounds extraction (3-tier fallback) ──

  // Tier 1: Try reading full coordinate arrays
  try {
    if (xCoordId != null && yCoordId != null) {
      const xCoordsResult = await streamReader.readSmallDataset(xCoordId);
      const yCoordsResult = await streamReader.readSmallDataset(yCoordId);

      if (xCoordsResult?.data?.length > 0 && yCoordsResult?.data?.length > 0) {
        xCoords = xCoordsResult.data;
        yCoords = yCoordsResult.data;
        const minX = Math.min(xCoords[0], xCoords[xCoords.length - 1]);
        const maxX = Math.max(xCoords[0], xCoords[xCoords.length - 1]);
        const minY = Math.min(yCoords[0], yCoords[yCoords.length - 1]);
        const maxY = Math.max(yCoords[0], yCoords[yCoords.length - 1]);
        worldBounds = [minX, minY, maxX, maxY];
        if (!spacingFromFile) {
          // Fall back: derive spacing from coordinate array lengths
          pixelSizeX = (maxX - minX) / (xCoords.length - 1 || 1);
          pixelSizeY = (maxY - minY) / (yCoords.length - 1 || 1);
        }
        debugLog(`[NISAR Loader] World bounds from full coordinate arrays: [${worldBounds.join(', ')}]`);
        debugLog(`[NISAR Loader] Pixel spacing: ${pixelSizeX.toFixed(1)}m x ${pixelSizeY.toFixed(1)}m`);
        if (xCoords.length !== width || yCoords.length !== height) {
          console.warn(`[NISAR Loader] Coordinate/data dimension mismatch: coords=${xCoords.length}x${yCoords.length}, data=${width}x${height}`);
        }
      }
    }
  } catch (e) {
    console.warn(`[NISAR Loader] Tier 1 (full arrays) failed:`, e.message);
  }

  // Tier 2: Read just the endpoints of coordinate arrays (handles large arrays)
  if (!worldBounds && xCoordId != null && yCoordId != null) {
    try {
      const xEndpoints = await streamReader.readDatasetEndpoints(xCoordId);
      const yEndpoints = await streamReader.readDatasetEndpoints(yCoordId);

      if (xEndpoints && yEndpoints) {
        const minX = Math.min(xEndpoints.first, xEndpoints.last);
        const maxX = Math.max(xEndpoints.first, xEndpoints.last);
        const minY = Math.min(yEndpoints.first, yEndpoints.last);
        const maxY = Math.max(yEndpoints.first, yEndpoints.last);
        worldBounds = [minX, minY, maxX, maxY];
        if (!spacingFromFile) {
          // Fall back: derive spacing from coordinate array lengths
          pixelSizeX = (maxX - minX) / (xEndpoints.length - 1 || 1);
          pixelSizeY = (maxY - minY) / (yEndpoints.length - 1 || 1);
        }
        debugLog(`[NISAR Loader] World bounds from coordinate endpoints: [${worldBounds.join(', ')}]`);
        debugLog(`[NISAR Loader] Pixel spacing: ${pixelSizeX.toFixed(1)}m x ${pixelSizeY.toFixed(1)}m`);
        if (xEndpoints.length !== width || yEndpoints.length !== height) {
          console.warn(`[NISAR Loader] Coordinate/data dimension mismatch: coords=${xEndpoints.length}x${yEndpoints.length}, data=${width}x${height}`);
        }
      }
    } catch (e) {
      console.warn(`[NISAR Loader] Tier 2 (endpoints) failed:`, e.message);
    }
  }

  // Tier 3: Use first coordinate element + spacing to compute bounds
  if (!worldBounds && spacingFromFile) {
    try {
      let x0 = null, y0 = null;
      let xLen = width, yLen = height;
      if (xCoordId != null) {
        const xEp = await streamReader.readDatasetEndpoints(xCoordId);
        if (xEp) { x0 = xEp.first; xLen = xEp.length; }
      }
      if (yCoordId != null) {
        const yEp = await streamReader.readDatasetEndpoints(yCoordId);
        if (yEp) { y0 = yEp.first; yLen = yEp.length; }
      }
      if (x0 != null && y0 != null) {
        // Use coordinate array lengths — may differ from data dimensions
        const xEnd = x0 + (xLen - 1) * pixelSizeX;
        const yEnd = y0 - (yLen - 1) * pixelSizeY;
        worldBounds = [
          Math.min(x0, xEnd),
          Math.min(y0, yEnd),
          Math.max(x0, xEnd),
          Math.max(y0, yEnd),
        ];
        debugLog(`[NISAR Loader] World bounds from spacing + first coord: [${worldBounds.join(', ')}]`);
      }
    } catch (e) {
      console.warn(`[NISAR Loader] Tier 3 (spacing + origin) failed:`, e.message);
    }
  }

  if (!worldBounds) {
    console.warn(`[NISAR Loader] WARNING: Could not determine world coordinates. Export will lack georeferencing.`);
  }

  // ── Finalize CRS: infer from UTM zone + coordinates if not yet determined ──
  if (!crs && utmZoneFromAttr && worldBounds) {
    const epsg = inferUtmEpsg(utmZoneFromAttr, worldBounds);
    crs = `EPSG:${epsg}`;
    debugLog(`[NISAR Loader] CRS inferred from utm_zone_number=${utmZoneFromAttr} + bounds hemisphere: ${crs}`);
  }
  if (!crs && worldBounds) {
    // Coordinates are clearly UTM if easting is in [100000, 900000] range
    const [minX, , maxX] = worldBounds;
    if (minX >= 100000 && maxX <= 900000) {
      console.warn(`[NISAR Loader] Coordinates appear to be UTM but no CRS detected. Easting: ${minX.toFixed(0)}-${maxX.toFixed(0)}`);
      // Without zone info, we can't determine exact EPSG — flag it clearly
      console.warn(`[NISAR Loader] Using EPSG:4326 fallback — exported GeoTIFF will have wrong CRS!`);
      console.warn(`[NISAR Loader] To fix: check that projection dataset is readable in HDF5 file`);
    }
  }
  if (!crs) {
    crs = 'EPSG:4326';
    console.warn(`[NISAR Loader] No projection found, using fallback: ${crs}`);
  }

  // ── Normalize bounds to world coordinates ──
  // All loaders must use world-coordinate bounds so deck.gl positions tiles
  // correctly in a shared coordinate space (required for multi-granule mosaicing).
  // When worldBounds is available, use it as bounds; keep pixel-space as fallback.
  if (worldBounds) {
    bounds = worldBounds;
    debugLog(`[NISAR Loader] Bounds normalized to world coordinates: [${bounds.join(', ')}]`);
  }

  // Compute initial stats from a center chunk for auto-contrast
  const stats = { min_value: undefined, max_value: undefined, mean_value: undefined, sample_stddev: undefined };
  try {
    const midRow = Math.floor(height / chunkH / 2);
    const midCol = Math.floor(width / chunkW / 2);
    const sampleChunk = await streamReader.readChunk(selectedDatasetId, midRow, midCol);
    if (sampleChunk) {
      let sum = 0, sumSq = 0, count = 0, min = Infinity, max = -Infinity;
      for (let i = 0; i < sampleChunk.length; i++) {
        const v = sampleChunk[i];
        if (isNaN(v) || v <= 0) continue;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        sumSq += v * v;
        count++;
      }
      if (count > 0) {
        stats.min_value = min;
        stats.max_value = max;
        stats.mean_value = sum / count;
        stats.sample_stddev = Math.sqrt(sumSq / count - (sum / count) ** 2);
        debugLog(`[NISAR Loader] Stats from center chunk: mean=${stats.mean_value.toFixed(4)}, std=${stats.sample_stddev.toFixed(4)}`);
      }
    }
  } catch (e) {
    console.warn('[NISAR Loader] Could not compute initial stats:', e.message);
  }

  // Build availableDatasets using spec-driven detection
  const detectedTerms = await detectCovarianceTerms(streamReader, h5Datasets, paths, activeFreq);

  const availableDatasets = detectedTerms.map(term => ({
    frequency: activeFreq,
    polarization: term,
    band,
  }));

  // ── Mask dataset (NISAR spec §4.3.3) ──
  // uint8 layer with same grid/chunks as data. Rendering convention (shared
  // with SARGPULayer + createRGBTexture): 0=invalid, 1=valid (unflagged),
  // 2-254=valid but geometry-flagged (hidden only when the user enables
  // "mask layover/shadow"), 255=fill.
  // TODO: verify per-code meanings against the NISAR GCOV product spec mask
  // table before treating individual codes (water/layover/shadow) differently.
  let maskDatasetId = null;
  try {
    const maskId = streamReader.findDatasetByPath(paths.mask(activeFreq));
    if (maskId != null) {
      const maskDs = h5Datasets.find(d => d.id === maskId);
      if (maskDs?.shape?.length === 2) {
        maskDatasetId = maskId;
        debugLog(`[NISAR Loader] Mask dataset found: ${maskDs.path} [${maskDs.shape.join(', ')}] dtype=${maskDs.dtype}`);
      }
    }
  } catch (e) {
    console.warn('[NISAR Loader] Could not find mask dataset:', e.message);
  }

  // Chunk-level cache: shared across tiles so zoomed views reuse data
  // LRU cache: Map maintains insertion order, move accessed items to end
  const chunkCache = new Map();
  const MAX_CHUNK_CACHE = 500;

  // Mask chunk cache (separate from data to avoid key collisions)
  const maskChunkCache = new Map();

  // Tile cache for rendered tiles (LRU with bounded size)
  const tileCache = new Map();
  const MAX_TILE_CACHE = 200;  // ~200MB at 256x256 Float32 tiles

  // Progressive refinement: coarse → fine without requiring zoom
  const refinedTiles = new Map();
  let _onRefine = null;
  let _pendingRefinement = null;

  /**
   * Read a single chunk with caching (LRU)
   */
  async function getCachedChunk(chunkRow, chunkCol) {
    const key = `${chunkRow},${chunkCol}`;

    // LRU: If chunk exists, move it to end (most recently used)
    if (chunkCache.has(key)) {
      const chunk = chunkCache.get(key);
      chunkCache.delete(key);
      chunkCache.set(key, chunk);
      return chunk;
    }

    let chunk;
    try {
      chunk = await streamReader.readChunk(selectedDatasetId, chunkRow, chunkCol);
    } catch (e) {
      // Chunk read failed — do NOT cache the error so it can be retried
      console.warn(`[NISAR Loader] Chunk (${chunkRow},${chunkCol}) read failed:`, e.message);
      return null;
    }
    // Only cache successful reads (including null for sparse/missing chunks)
    // LRU cache eviction: remove oldest entries (from beginning of Map)
    if (chunkCache.size >= MAX_CHUNK_CACHE) {
      let evicted = 0;
      for (const k of chunkCache.keys()) {
        chunkCache.delete(k);
        if (++evicted >= 100) break;
      }
    }
    chunkCache.set(key, chunk);
    return chunk;
  }

  /**
   * Read a mask chunk with caching (LRU). Returns null if no mask dataset.
   */
  async function getCachedMaskChunk(chunkRow, chunkCol) {
    if (!maskDatasetId) return null;
    const key = `${chunkRow},${chunkCol}`;
    if (maskChunkCache.has(key)) {
      const chunk = maskChunkCache.get(key);
      maskChunkCache.delete(key);
      maskChunkCache.set(key, chunk);
      return chunk;
    }
    let chunk;
    try {
      chunk = await streamReader.readChunk(maskDatasetId, chunkRow, chunkCol);
    } catch (e) {
      return null;
    }
    if (maskChunkCache.size >= MAX_CHUNK_CACHE) {
      const oldestKeys = Array.from(maskChunkCache.keys()).slice(0, 100);
      oldestKeys.forEach(k => maskChunkCache.delete(k));
    }
    maskChunkCache.set(key, chunk);
    return chunk;
  }

  /**
   * Get tile data using h5chunk streaming.
   * For small regions (high zoom): reads full region via readRegion.
   * For large regions (low zoom): samples individual chunks for efficiency.
   */
  async function getTile({ x, y, z, bbox, multiLook = false }) {
    const ml = multiLook ? 'ml' : 'nn';
    // Include bbox in cache key so histogram samples from different regions aren't conflated
    const bboxSuffix = bbox ? `,${bbox.left|0},${bbox.top|0},${bbox.right|0},${bbox.bottom|0}` : '';
    const tileKey = `${x},${y},${z},${ml}${bboxSuffix}`;

    // Return refined tile if progressive refinement has completed
    if (refinedTiles.has(tileKey)) {
      return refinedTiles.get(tileKey);
    }

    // LRU: If tile exists, move it to end (most recently used)
    if (tileCache.has(tileKey)) {
      const tile = tileCache.get(tileKey);
      tileCache.delete(tileKey);
      tileCache.set(tileKey, tile);
      return tile;
    }

    try {
      const tileSize = 256;

      // Use bbox from deck.gl (world coordinates = pixel coordinates)
      // For OrthographicView: bbox = {left, top, right, bottom}
      // For geographic view: bbox = {west, south, east, north}
      let left, top, right, bottom;
      if (bbox) {
        if (bbox.left !== undefined) {
          // OrthographicView bbox: top = min world Y (south), bottom = max world Y (north).
          // Convert world coordinates to pixel coordinates using bounds.
          // bounds may be world coords (UTM/latlon) or pixel coords (fallback).
          const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
          const bSpanX = bMaxX - bMinX || 1;
          const bSpanY = bMaxY - bMinY || 1;
          // X: linear map from world → pixel
          left = Math.max(0, Math.floor(((bbox.left - bMinX) / bSpanX) * width));
          right = Math.min(width, Math.ceil(((bbox.right - bMinX) / bSpanX) * width));
          // Y: world Y increases north (up), image rows increase south (down)
          // bbox.bottom = max world Y (north) → small row index (top of image)
          // bbox.top = min world Y (south) → large row index (bottom of image)
          top = Math.max(0, Math.floor(((bMaxY - bbox.bottom) / bSpanY) * height));
          bottom = Math.min(height, Math.ceil(((bMaxY - bbox.top) / bSpanY) * height));
        } else {
          left = Math.max(0, Math.floor(bbox.west));
          top = Math.max(0, Math.floor(bbox.south));
          right = Math.min(width, Math.ceil(bbox.east));
          bottom = Math.min(height, Math.ceil(bbox.north));
        }
      } else {
        // Fallback: geographic tile scheme
        const scale = Math.pow(2, z);
        const pixelX = x * width / scale;
        const pixelY = y * height / scale;
        const pixelW = width / scale;
        const pixelH = height / scale;
        left = Math.max(0, Math.floor(pixelX));
        top = Math.max(0, Math.floor(pixelY));
        right = Math.min(width, Math.ceil(pixelX + pixelW));
        bottom = Math.min(height, Math.ceil(pixelY + pixelH));
      }

      if (left >= width || top >= height || right <= 0 || bottom <= 0) return null;

      const sliceW = right - left;
      const sliceH = bottom - top;
      if (sliceW <= 0 || sliceH <= 0) return null;

      let tileData;
      let maskData = null;

      // For small regions, read directly with readRegion (fast path)
      const MAX_DIRECT_PIXELS = 1024 * 1024; // 1M pixels max for direct read
      if (sliceW * sliceH <= MAX_DIRECT_PIXELS) {
        // debugLog(`[NISAR Loader] Tile ${tileKey}: direct read [${top}:${bottom}, ${left}:${right}] (${sliceW}x${sliceH})`);
        const readPromises = [streamReader.readRegion(selectedDatasetId, top, left, sliceH, sliceW)];
        if (maskDatasetId) readPromises.push(streamReader.readRegion(maskDatasetId, top, left, sliceH, sliceW));
        const [regionResult, maskRegion] = await Promise.all(readPromises);
        if (!regionResult?.data) return null;
        tileData = resampleToTileSize(regionResult.data, sliceW, sliceH, tileSize, NaN, multiLook);
        if (maskRegion?.data) {
          // Nearest-neighbor resample for mask (categorical, no averaging)
          maskData = resampleToTileSize(maskRegion.data, sliceW, sliceH, tileSize, 0, false);
        }
      } else {
        // For large regions, use coarse grid + GPU-native upscale when many chunks needed.
        const startCR = Math.floor(top / chunkH);
        const endCR = Math.floor((bottom - 1) / chunkH);
        const startCC = Math.floor(left / chunkW);
        const endCC = Math.floor((right - 1) / chunkW);
        const totalCR = endCR - startCR + 1;
        const totalCC = endCC - startCC + 1;
        const totalChunks = totalCR * totalCC;

        if (totalChunks > 32) {
          // Coarse grid: sample 8×8 chunks max, build small mosaic, let GPU GL_LINEAR upscale.
          const COARSE_MAX = 8;
          const coarseStrideR = Math.max(1, Math.ceil(totalCR / COARSE_MAX));
          const coarseStrideC = Math.max(1, Math.ceil(totalCC / COARSE_MAX));
          const coarseRows = [];
          for (let cr = startCR; cr <= endCR; cr += coarseStrideR) coarseRows.push(cr);
          const coarseCols = [];
          for (let cc = startCC; cc <= endCC; cc += coarseStrideC) coarseCols.push(cc);

          // Batch-fetch coarse grid chunks
          const coarseGrid = new Map();
          const uncachedCoords = [];
          for (const cr of coarseRows) {
            for (const cc of coarseCols) {
              const key = `${cr},${cc}`;
              if (chunkCache.has(key)) {
                coarseGrid.set(key, chunkCache.get(key));
              } else {
                uncachedCoords.push([cr, cc]);
              }
            }
          }
          if (uncachedCoords.length > 0 && streamReader.readChunksBatch) {
            const batchMap = await streamReader.readChunksBatch(selectedDatasetId, uncachedCoords);
            for (const [key, data] of batchMap) {
              const result = data?.data || data;
              if (chunkCache.size >= MAX_CHUNK_CACHE) {
                let evicted = 0;
                for (const k of chunkCache.keys()) {
                  chunkCache.delete(k);
                  if (++evicted >= 100) break;
                }
              }
              chunkCache.set(key, result);
              if (result) coarseGrid.set(key, result);
            }
          } else if (uncachedCoords.length > 0) {
            await Promise.all(uncachedCoords.map(([cr, cc]) =>
              getCachedChunk(cr, cc).then(data => {
                if (data) coarseGrid.set(`${cr},${cc}`, data);
              })
            ));
          }

          // Geometry-correct mosaic: place each sampled chunk at its true
          // pixel position and interpolate to the tile grid. Returning the
          // raw strided sub-mosaic for the GPU to stretch uniformly over the
          // tile mis-registers data by up to stride×chunk at the last
          // row/col, which pushed the swath edge outward in chunk-sized
          // spikes that jumped as refinement climbed levels.
          tileData = buildMosaicTile(coarseGrid, coarseRows, coarseCols,
            top, left, sliceH, sliceW, tileSize, chunkH, chunkW, 'bilinear', height, width);

          // Mask from cached chunks only: fetching the full mask grid doubles
          // first-render bytes for a layover/shadow overlay that is invisible
          // at overview zoom. The fine refinement pass (and any zoomed-in
          // tile) reads the mask normally.
          if (maskDatasetId) {
            maskData = sampleMaskTileFromCache(maskChunkCache,
              top, left, sliceH, sliceW, tileSize, chunkH, chunkW, height, width);
          }

          debugLog(`[NISAR Loader] Coarse mosaic: ${coarseRows.length}×${coarseCols.length} grid → ${tileSize}×${tileSize} tile (${totalChunks} total chunks)`);
          const tile = { data: tileData, width: tileSize, height: tileSize };
          if (maskData) tile.mask = maskData;
          if (tileCache.size >= MAX_TILE_CACHE) {
            const oldestKeys = Array.from(tileCache.keys()).slice(0, 50);
            oldestKeys.forEach(k => tileCache.delete(k));
          }
          tileCache.set(tileKey, tile);

          // Multi-level progressive refinement: 8→16→32→full
          // Each level doubles grid density, updating the display at each step.
          // Runs automatically — no zoom required.
          if (_pendingRefinement) {
            // Cancel previous refinement if still running (e.g. tile re-requested)
            _pendingRefinement = null;
          }
          const refinementId = Date.now();
          _pendingRefinement = refinementId;
          (async () => {
            try {
              await new Promise(r => setTimeout(r, 50)); // yield to render coarse first
              if (_pendingRefinement !== refinementId) return; // cancelled

              // Refinement levels: grid sizes to iterate through
              const levels = [16, 32, 64];
              // Final level: point-sample at full tileSize resolution
              const allLevels = levels.filter(g => g < Math.min(totalCR, totalCC));

              // Decode budget per refinement level. A full-res 10 m GCOV spans
              // thousands of chunks at full-scene zoom (74×74 = 5,476 for a
              // 7 GB granule); inflating them all to point-sample a screen-
              // resolution texture chokes the tab (each decoded chunk is ~1 MB
              // Float32, and the batch fetch materializes the whole level at
              // once). Stop the ladder when a level would need more than this
              // many uncached chunks — buildMosaicTile extracts full tile
              // resolution from the chunks the budget allows, and zoomed-in
              // tiles span fewer chunks so they still refine fully.
              const REFINE_CHUNK_BUDGET = 512;

              for (const gridMax of allLevels) {
                if (_pendingRefinement !== refinementId) return; // cancelled
                const strR = Math.max(1, Math.ceil(totalCR / gridMax));
                const strC = Math.max(1, Math.ceil(totalCC / gridMax));
                const rows = [];
                for (let cr = startCR; cr <= endCR; cr += strR) rows.push(cr);
                const cols = [];
                for (let cc = startCC; cc <= endCC; cc += strC) cols.push(cc);

                // Fetch uncached chunks for this level
                const uncached = [];
                for (const cr of rows) {
                  for (const cc of cols) {
                    if (!chunkCache.has(`${cr},${cc}`)) uncached.push([cr, cc]);
                  }
                }
                if (uncached.length > REFINE_CHUNK_BUDGET) {
                  debugLog(`[NISAR Loader] Refinement level ${gridMax} skipped: ${uncached.length} chunks > budget ${REFINE_CHUNK_BUDGET} (zoom in to refine further)`);
                  return;
                }
                if (uncached.length > 0) {
                  if (streamReader.readChunksBatch) {
                    const bm = await streamReader.readChunksBatch(selectedDatasetId, uncached);
                    for (const [key, data] of bm) {
                      if (chunkCache.size >= MAX_CHUNK_CACHE) {
                        const oldest = Array.from(chunkCache.keys()).slice(0, 100);
                        oldest.forEach(k => chunkCache.delete(k));
                      }
                      chunkCache.set(key, data);
                    }
                  } else {
                    await Promise.all(uncached.map(([cr, cc]) => getCachedChunk(cr, cc)));
                  }
                }

                // Geometry-correct level tile (see coarse entry above):
                // sampled chunks land at their true pixel positions.
                const lvlData = buildMosaicTile(chunkCache, rows, cols,
                  top, left, sliceH, sliceW, tileSize, chunkH, chunkW, 'bilinear', height, width);

                // Mask at this level: fetch, then sample at tile resolution
                let lvlMask = null;
                if (maskDatasetId) {
                  const maskUncached = [];
                  for (const cr of rows) {
                    for (const cc of cols) {
                      if (!maskChunkCache.has(`${cr},${cc}`)) maskUncached.push([cr, cc]);
                    }
                  }
                  if (maskUncached.length > 0 && streamReader.readChunksBatch) {
                    try {
                      const mbm = await streamReader.readChunksBatch(maskDatasetId, maskUncached);
                      for (const [key, data] of mbm) {
                        if (maskChunkCache.size >= MAX_CHUNK_CACHE) maskChunkCache.delete(maskChunkCache.keys().next().value);
                        maskChunkCache.set(key, data);
                      }
                    } catch (_) { /* mask fetch is best-effort */ }
                  }
                  lvlMask = sampleMaskTileFromCache(maskChunkCache,
                    top, left, sliceH, sliceW, tileSize, chunkH, chunkW, height, width);
                }

                const lvlTile = { data: lvlData, width: tileSize, height: tileSize };
                if (lvlMask) lvlTile.mask = lvlMask;
                refinedTiles.set(tileKey, lvlTile);
                tileCache.delete(tileKey);
                debugLog(`[NISAR Loader] Progressive level ${gridMax}: ${rows.length}×${cols.length} grid → ${tileSize}×${tileSize} (${uncached.length} new chunks)`);
                if (_onRefine) _onRefine(tileKey);
                await new Promise(r => setTimeout(r, 30)); // yield for render
              }

              // Final level: point-sample at full tileSize resolution
              if (_pendingRefinement !== refinementId) return; // cancelled
              const stepX = sliceW / tileSize;
              const stepY = sliceH / tileSize;
              const neededChunks = new Set();
              for (let ty = 0; ty < tileSize; ty++) {
                for (let tx = 0; tx < tileSize; tx++) {
                  const srcY = top + Math.floor((ty + 0.5) * stepY);
                  const srcX = left + Math.floor((tx + 0.5) * stepX);
                  if (srcY >= 0 && srcY < height && srcX >= 0 && srcX < width) {
                    neededChunks.add(`${Math.floor(srcY / chunkH)},${Math.floor(srcX / chunkW)}`);
                  }
                }
              }
              const finalUncached = [];
              for (const key of neededChunks) {
                if (!chunkCache.has(key)) finalUncached.push(key.split(',').map(Number));
              }
              if (finalUncached.length > REFINE_CHUNK_BUDGET) {
                debugLog(`[NISAR Loader] Final refinement skipped: ${finalUncached.length} chunks > budget ${REFINE_CHUNK_BUDGET} (zoom in for full res)`);
                return;
              }
              if (finalUncached.length > 0) {
                if (streamReader.readChunksBatch) {
                  const bm = await streamReader.readChunksBatch(selectedDatasetId, finalUncached);
                  for (const [key, data] of bm) {
                    if (chunkCache.size >= MAX_CHUNK_CACHE) {
                      const oldest = Array.from(chunkCache.keys()).slice(0, 100);
                      oldest.forEach(k => chunkCache.delete(k));
                    }
                    chunkCache.set(key, data);
                  }
                } else {
                  await Promise.all(finalUncached.map(([cr, cc]) => getCachedChunk(cr, cc)));
                }
              }
              // Also fetch final mask chunks
              if (maskDatasetId) {
                const maskNeeded = [];
                for (const key of neededChunks) {
                  if (!maskChunkCache.has(key)) maskNeeded.push(key.split(',').map(Number));
                }
                if (maskNeeded.length > 0 && streamReader.readChunksBatch) {
                  try {
                    const mbm = await streamReader.readChunksBatch(maskDatasetId, maskNeeded);
                    for (const [key, data] of mbm) {
                      if (maskChunkCache.size >= MAX_CHUNK_CACHE) maskChunkCache.delete(maskChunkCache.keys().next().value);
                      maskChunkCache.set(key, data);
                    }
                  } catch (_) { /* best-effort */ }
                }
              }

              const fineTile = new Float32Array(tileSize * tileSize);
              let fineMask = maskDatasetId ? new Float32Array(tileSize * tileSize).fill(1) : null;
              for (let ty = 0; ty < tileSize; ty++) {
                for (let tx = 0; tx < tileSize; tx++) {
                  const srcY = top + Math.floor((ty + 0.5) * stepY);
                  const srcX = left + Math.floor((tx + 0.5) * stepX);
                  if (srcY < 0 || srcY >= height || srcX < 0 || srcX >= width) continue;
                  const cr = Math.floor(srcY / chunkH);
                  const cc = Math.floor(srcX / chunkW);
                  const chunk = chunkCache.get(`${cr},${cc}`);
                  if (chunk) {
                    const idx = (srcY - cr * chunkH) * chunkW + (srcX - cc * chunkW);
                    if (idx >= 0 && idx < chunk.length) {
                      const v = chunk[idx];
                      if (v > 0 && v === v) fineTile[ty * tileSize + tx] = v;
                    }
                  }
                  if (fineMask) {
                    const mChunk = maskChunkCache.get(`${cr},${cc}`);
                    if (mChunk) {
                      const idx = (srcY - cr * chunkH) * chunkW + (srcX - cc * chunkW);
                      if (idx >= 0 && idx < mChunk.length) fineMask[ty * tileSize + tx] = mChunk[idx];
                    }
                  }
                }
              }

              const refined = { data: fineTile, width: tileSize, height: tileSize };
              if (fineMask) refined.mask = fineMask;
              refinedTiles.set(tileKey, refined);
              tileCache.delete(tileKey);
              debugLog(`[NISAR Loader] Final refinement: ${tileKey} (${finalUncached.length} chunks fetched)`);
              if (_onRefine) _onRefine(tileKey);
            } catch (e) {
              console.warn('[NISAR Loader] Background refinement failed:', e.message);
            }
          })();

          return tile;
        }

        // Moderate regions: sample all chunks point-by-point
        const stepX = sliceW / tileSize;
        const stepY = sliceH / tileSize;
        tileData = new Float32Array(tileSize * tileSize);
        if (maskDatasetId) maskData = new Float32Array(tileSize * tileSize).fill(1);

        // multiLook=false → 1 sample (nearest-neighbour, instant preview)
        // multiLook=true  → 4–8 sub-samples per axis (16–64 look area average)
        const nSub = multiLook
          ? Math.min(Math.max(Math.round(Math.sqrt(stepX * stepY)), 4), 8)
          : 1;

        // Phase A: Compute bounding box of source pixels, derive chunk range directly.
        // This replaces the O(tileSize² × nSub²) loop with O(numChunks) iteration.
        const srcYMin = Math.max(0, top);
        const srcYMax = Math.min(height - 1, top + Math.floor((tileSize - 1) * stepY + stepY - 1));
        const srcXMin = Math.max(0, left);
        const srcXMax = Math.min(width - 1, left + Math.floor((tileSize - 1) * stepX + stepX - 1));

        const minChunkRow = Math.floor(srcYMin / chunkH);
        const maxChunkRow = Math.floor(srcYMax / chunkH);
        const minChunkCol = Math.floor(srcXMin / chunkW);
        const maxChunkCol = Math.floor(srcXMax / chunkW);

        const neededChunks = new Set();
        for (let cr = minChunkRow; cr <= maxChunkRow; cr++) {
          for (let cc = minChunkCol; cc <= maxChunkCol; cc++) {
            neededChunks.add(`${cr},${cc}`);
          }
        }
        // Mask chunks cover the same spatial region
        const neededMaskChunks = maskDatasetId ? new Set(neededChunks) : new Set();

        // Phase B: Batch-fetch all uncached chunks.
        const uncachedData = [];
        const uncachedMask = [];
        for (const key of neededChunks) {
          if (!chunkCache.has(key)) {
            uncachedData.push(key.split(',').map(Number));
          }
        }
        for (const key of neededMaskChunks) {
          if (!maskChunkCache.has(key)) {
            uncachedMask.push(key.split(',').map(Number));
          }
        }

        const batchPromises = [];
        if (uncachedData.length > 0 && streamReader.readChunksBatch) {
          batchPromises.push(
            streamReader.readChunksBatch(selectedDatasetId, uncachedData)
              .then(batchMap => {
                for (const [key, data] of batchMap) {
                  if (chunkCache.size >= MAX_CHUNK_CACHE) {
                    const oldest = Array.from(chunkCache.keys()).slice(0, 100);
                    oldest.forEach(k => chunkCache.delete(k));
                  }
                  chunkCache.set(key, data);
                }
              })
              .catch(e => {
                console.warn('[NISAR Loader] Batch chunk read failed, falling back:', e.message);
              })
          );
        } else if (uncachedData.length > 0) {
          batchPromises.push(...uncachedData.map(([cr, cc]) => getCachedChunk(cr, cc)));
        }
        if (uncachedMask.length > 0 && maskDatasetId && streamReader.readChunksBatch) {
          batchPromises.push(
            streamReader.readChunksBatch(maskDatasetId, uncachedMask)
              .then(batchMap => {
                for (const [key, data] of batchMap) {
                  if (maskChunkCache.size >= MAX_CHUNK_CACHE) {
                    const oldest = Array.from(maskChunkCache.keys()).slice(0, 100);
                    oldest.forEach(k => maskChunkCache.delete(k));
                  }
                  maskChunkCache.set(key, data);
                }
              })
              .catch(e => {
                console.warn('[NISAR Loader] Batch mask read failed:', e.message);
              })
          );
        } else if (uncachedMask.length > 0) {
          batchPromises.push(...uncachedMask.map(([cr, cc]) => getCachedMaskChunk(cr, cc)));
        }
        if (batchPromises.length > 0) {
          await Promise.all(batchPromises);
        }

        // Phase C: Sample pixels from cached chunks (synchronous — no awaits)
        for (let ty = 0; ty < tileSize; ty++) {
          for (let tx = 0; tx < tileSize; tx++) {
            let sum = 0, count = 0, attempted = 0;

            for (let sy = 0; sy < nSub; sy++) {
              const srcY = top + Math.floor(ty * stepY + (sy + 0.5) * stepY / nSub);
              if (srcY < 0 || srcY >= height) continue;
              const cr = Math.floor(srcY / chunkH);

              for (let sx = 0; sx < nSub; sx++) {
                const srcX = left + Math.floor(tx * stepX + (sx + 0.5) * stepX / nSub);
                if (srcX < 0 || srcX >= width) continue;
                // Every chunk in the bbox was batch-fetched above, so a
                // missing chunk means an unallocated (all-nodata) chunk —
                // count the sample as attempted either way.
                attempted++;
                const cc = Math.floor(srcX / chunkW);

                const chunk = chunkCache.get(`${cr},${cc}`);
                if (chunk) {
                  const localY = srcY - cr * chunkH;
                  const localX = srcX - cc * chunkW;
                  const idx = localY * chunkW + localX;
                  if (idx >= 0 && idx < chunk.length) {
                    const v = chunk[idx];
                    if (!isNaN(v) && v > 0) {
                      sum += v;
                      count++;
                    }
                  }
                }
              }
            }

            // Majority rule: with `count > 0` a single valid sub-sample lit a
            // whole zoomed-out pixel, dilating the swath edge by a full step.
            tileData[ty * tileSize + tx] =
              (count > 0 && count * 2 >= attempted) ? sum / count : 0;

            // Mask: nearest-neighbor from center pixel
            if (maskData) {
              const centerSrcY = top + Math.floor((ty + 0.5) * stepY);
              const centerSrcX = left + Math.floor((tx + 0.5) * stepX);
              if (centerSrcY >= 0 && centerSrcY < height && centerSrcX >= 0 && centerSrcX < width) {
                const cr = Math.floor(centerSrcY / chunkH);
                const cc = Math.floor(centerSrcX / chunkW);
                const mChunk = maskChunkCache.get(`${cr},${cc}`);
                if (mChunk) {
                  const localY = centerSrcY - cr * chunkH;
                  const localX = centerSrcX - cc * chunkW;
                  const idx = localY * chunkW + localX;
                  if (idx >= 0 && idx < mChunk.length) {
                    maskData[ty * tileSize + tx] = mChunk[idx];
                  }
                }
              }
            }
          }
        }
      }

      const tile = { data: tileData, width: tileSize, height: tileSize };
      if (maskData) tile.mask = maskData;

      // LRU cache eviction: remove oldest entries (from beginning of Map)
      if (tileCache.size >= MAX_TILE_CACHE) {
        const oldestKeys = Array.from(tileCache.keys()).slice(0, 50);
        oldestKeys.forEach(k => tileCache.delete(k));
      }
      tileCache.set(tileKey, tile);
      return tile;
    } catch (error) {
      console.error(`[NISAR Loader] Failed to load tile ${tileKey}:`, error);
      return null;
    }
  }

  /**
   * Export stripe reader for single-band mode — reads source data in horizontal
   * stripes and applies exact ml×ml box-filter averaging for GeoTIFF export.
   *
   * Same interface as the RGB composite's getExportStripe, but for a single
   * polarization. Returns {bands: {POL: Float32Array}, width, height}.
   */
  async function getExportStripe({ startRow, numRows, ml, exportWidth, startCol = 0, numCols }) {
    const outCols = numCols || exportWidth;
    const srcTop = startRow * ml;
    const srcBottom = Math.min((startRow + numRows) * ml, height);
    const srcLeft = startCol * ml;
    const srcRight = Math.min((startCol + outCols) * ml, width);

    // Pre-fetch only chunks covering the requested region
    const minChunkRow = Math.floor(srcTop / chunkH);
    const maxChunkRow = Math.floor(Math.min(srcBottom - 1, height - 1) / chunkH);
    const minChunkCol = Math.floor(srcLeft / chunkW);
    const maxChunkCol = Math.floor(Math.min(srcRight - 1, width - 1) / chunkW);

    const fetches = [];
    for (let cr = minChunkRow; cr <= maxChunkRow; cr++) {
      for (let cc = minChunkCol; cc <= maxChunkCol; cc++) {
        fetches.push(getCachedChunk(cr, cc));
      }
    }
    await Promise.all(fetches);

    // Allocate output array for the single band
    const output = new Float32Array(outCols * numRows);

    // Exact box-filter averaging: each output pixel averages ALL ml×ml source pixels
    for (let oy = 0; oy < numRows; oy++) {
      for (let ox = 0; ox < outCols; ox++) {
        const sx0 = (startCol + ox) * ml;
        const sy0 = (startRow + oy) * ml;
        const sx1 = Math.min(sx0 + ml, width);
        const sy1 = Math.min(sy0 + ml, height);

        let sum = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const cr = Math.floor(sy / chunkH);
          for (let sx = sx0; sx < sx1; sx++) {
            const cc = Math.floor(sx / chunkW);
            const chunk = chunkCache.get(`${cr},${cc}`);
            if (chunk) {
              const localY = sy - cr * chunkH;
              const localX = sx - cc * chunkW;
              const idx = localY * chunkW + localX;
              if (idx >= 0 && idx < chunk.length) {
                const v = chunk[idx];
                if (!isNaN(v) && v > 0) {
                  sum += v;
                  count++;
                }
              }
            }
          }
        }
        output[oy * outCols + ox] = count > 0 ? sum / count : NaN;
      }
    }

    return { bands: { [polarization]: output }, width: outCols, height: numRows };
  }

  // Load metadata cube (incidence angle, slant range, elevation angle, etc.)
  // This is optional - if not found, metadataCube will be null
  // (Product identification was already loaded earlier for instant metadata display)
  let metadataCube = null;
  try {
    metadataCube = await loadMetadataCube(streamReader, band);
    if (metadataCube) {
      debugLog(`[NISAR Loader] Metadata cube loaded: ${metadataCube.getFieldNames().join(', ')}`);
    }
  } catch (e) {
    console.warn('[NISAR Loader] Could not load metadata cube:', e.message);
  }

  /**
   * Read a single pixel value at (row, col) from the chunk cache.
   * Returns the raw power value (Float32). Returns NaN if out of bounds or chunk unavailable.
   * For a window of pixels, pass windowSize (odd integer) to average a windowSize×windowSize area.
   */
  async function getPixelValue(row, col, windowSize = 1) {
    if (row < 0 || row >= height || col < 0 || col >= width) return NaN;

    if (windowSize <= 1) {
      const cr = Math.floor(row / chunkH);
      const cc = Math.floor(col / chunkW);
      const chunk = await getCachedChunk(cr, cc);
      if (!chunk) return NaN;
      const localY = row - cr * chunkH;
      const localX = col - cc * chunkW;
      const idx = localY * chunkW + localX;
      if (idx < 0 || idx >= chunk.length) return NaN;
      return chunk[idx];
    }

    // Window average: collect all values in the window
    const half = Math.floor(windowSize / 2);
    const r0 = Math.max(0, row - half);
    const r1 = Math.min(height, row + half + 1);
    const c0 = Math.max(0, col - half);
    const c1 = Math.min(width, col + half + 1);

    // Pre-fetch needed chunks
    const neededChunks = new Set();
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        neededChunks.add(`${Math.floor(r / chunkH)},${Math.floor(c / chunkW)}`);
      }
    }
    await Promise.all(
      Array.from(neededChunks).map(k => {
        const [cr, cc] = k.split(',').map(Number);
        return getCachedChunk(cr, cc);
      })
    );

    let sum = 0, count = 0;
    for (let r = r0; r < r1; r++) {
      const cr = Math.floor(r / chunkH);
      for (let c = c0; c < c1; c++) {
        const cc = Math.floor(c / chunkW);
        const chunk = chunkCache.get(`${cr},${cc}`);
        if (!chunk) continue;
        const idx = (r - cr * chunkH) * chunkW + (c - cc * chunkW);
        if (idx < 0 || idx >= chunk.length) continue;
        const v = chunk[idx];
        if (!isNaN(v) && v > 0) {
          sum += v;
          count++;
        }
      }
    }
    return count > 0 ? sum / count : NaN;
  }

  const result = {
    getTile,
    getExportStripe,
    getPixelValue,
    bounds,
    worldBounds,
    crs,
    width,
    height,
    pixelSpacing: { x: Math.abs(pixelSizeX), y: Math.abs(pixelSizeY) },
    stats,
    fillValue: NaN,
    frequency,
    polarization,
    band,
    identification,
    availableDatasets,
    /** Full-resolution easting coordinates (Float64Array, length = width). */
    xCoords,

    /** Full-resolution northing coordinates (Float64Array, length = height). */
    yCoords,
    metadataCube,  // NEW: Metadata cube for incidence angle, slant range, etc.
    // Terrain-geometry availability, surfaced for agent grounding (W018):
    // GCOV encodes zero illuminated area (shadow/layover) as power 0, and
    // ships a shadow/layover mask layer when present.
    isGCOV: true,
    hasMask: maskDatasetId != null,
    _streaming: true,
    _h5chunk: streamReader,
    _chunkCaches: { [polarization]: chunkCache },
    set onRefine(fn) { _onRefine = fn; },
    get onRefine() { return _onRefine; },
  };

  // Eagerly load the B-tree chunk index so the first getTile call is fast.
  // On a 40k×40k file this avoids a ~60s stall on the first tile render.
  progress.setPhase('index');
  try {
    await streamReader._ensureChunkIndex(selectedDatasetId);
    if (maskDatasetId) await streamReader._ensureChunkIndex(maskDatasetId);
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.warn('[NISAR Loader] Eager B-tree load failed (will retry lazily):', e.message);
  }
  throwIfAborted(signal);

  // W030: warm a coarse overview grid before handing the scene back. Two
  // reasons: the first paint comes from cache instead of a cold chunk fetch,
  // and it is the only place the local-file path does bulk chunk I/O — so it
  // is where a determinate progress bar can report real chunk counts for the
  // "drop a 1 GB GCOV" flow. Bounded to OVERVIEW_MAX_CHUNKS so it stays a
  // warm-up, never a full read.
  const OVERVIEW_MAX = 8; // 8×8 = 64 chunks max
  // Overview tiles come from the coarser frequency when it has this term
  // (attachCoarseOverview) — then this grid needs no warm-up of its own.
  const coarseFreq = allowOverview
    ? coarseFrequencyFor(h5Datasets, frequencies, activeFreq, [polarization]) : null;
  if (coarseFreq) {
    attachCoarseOverview(result, ['getTile'], () => loadNISARGCOVStreaming(file, {
      frequency: coarseFreq, polarization, overview: false,
    }));
  }
  if (!coarseFreq) try {
    progress.attach(streamReader);
    const totalCR = Math.ceil(height / chunkH);
    const totalCC = Math.ceil(width / chunkW);
    const strideR = Math.max(1, Math.ceil(totalCR / OVERVIEW_MAX));
    const strideC = Math.max(1, Math.ceil(totalCC / OVERVIEW_MAX));
    const coords = [];
    for (let cr = 0; cr < totalCR; cr += strideR) {
      for (let cc = 0; cc < totalCC; cc += strideC) coords.push([cr, cc]);
    }
    if (coords.length > 0 && streamReader.readChunksBatch) {
      // mergeGap 0: this grid is strided — merging would download the gaps.
      const opts = (strideR > 1 || strideC > 1)
        ? { mergeGap: 0, tag: 'prefetch-local' }
        : { tag: 'prefetch-local' };
      const batchMap = await streamReader.readChunksBatch(selectedDatasetId, coords, opts);
      for (const [key, data] of batchMap) {
        chunkCache.set(key, data?.data || data);
      }
    }
  } catch (e) {
    if (e?.name === 'AbortError') { progress.detach(streamReader); throw e; }
    console.warn('[NISAR Loader] Local overview prefetch failed (tiles will load lazily):', e.message);
  } finally {
    progress.detach(streamReader);
  }
  progress.finish();

  debugLog('[NISAR Loader] NISAR GCOV loaded successfully (streaming mode):', {
    width, height, bounds, worldBounds, crs, frequency, polarization,
    pixelSpacing: `${Math.abs(pixelSizeX).toFixed(1)}m x ${Math.abs(pixelSizeY).toFixed(1)}m`,
    stats: stats.mean_value !== undefined ? `mean=${stats.mean_value.toFixed(4)}` : 'none',
  });

  return result;
}

/**
 * Load full image using streaming mode for large files
 * Reads a grid of samples to create a downsampled preview
 * @private
 */
async function loadNISARGCOVFullImageStreaming(file, options = {}, maxSize = 2048) {
  const {
    frequency = 'A',
    polarization = 'HHHH',
  } = options;

  debugLog('[NISAR Loader] Loading full image via streaming...');

  // Open with h5chunk using lazy tree-walking
  const streamReader = await openH5ChunkFile(file);
  const h5Datasets = streamReader.getDatasets();

  // Detect product structure from spec paths
  const band = detectBand(h5Datasets);
  const paths = nisarPaths(band, 'GCOV');
  const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);
  const activeFreq = frequencies.includes(frequency) ? frequency : frequencies[0];

  // Find the requested dataset by spec path first
  let selectedDataset = null;
  let selectedDatasetId = null;

  const targetPath = paths.dataset(activeFreq, polarization);
  selectedDatasetId = streamReader.findDatasetByPath(targetPath);
  if (selectedDatasetId) {
    const ds = h5Datasets.find(d => d.id === selectedDatasetId);
    if (ds && ds.shape?.length === 2) {
      selectedDataset = ds;
      debugLog(`[NISAR Loader] Full image: matched ${polarization} by spec path`);
    }
  }

  // Fallback: largest 2D dataset
  if (!selectedDataset) {
    for (const ds of h5Datasets) {
      if (ds.shape && ds.shape.length === 2) {
        const [height, width] = ds.shape;
        if (width >= 1000 && height >= 1000) {
          if (!selectedDataset || (width * height > selectedDataset.shape[0] * selectedDataset.shape[1])) {
            selectedDataset = ds;
            selectedDatasetId = ds.id;
          }
        }
      }
    }
  }

  if (!selectedDataset) {
    const datasets2D = h5Datasets.filter(d => d.shape && d.shape.length === 2);
    if (datasets2D.length > 0) {
      datasets2D.sort((a, b) => (b.shape[0] * b.shape[1]) - (a.shape[0] * a.shape[1]));
      selectedDataset = datasets2D[0];
      selectedDatasetId = selectedDataset.id;
    }
  }

  if (!selectedDataset) {
    throw new Error('No suitable 2D dataset found for full image');
  }

  const [fullHeight, fullWidth] = selectedDataset.shape;

  // Calculate output dimensions
  const maxDim = Math.max(fullWidth, fullHeight);
  const downsampleFactor = maxDim > maxSize ? Math.ceil(maxDim / maxSize) : 1;
  const width = Math.ceil(fullWidth / downsampleFactor);
  const height = Math.ceil(fullHeight / downsampleFactor);

  debugLog(`[NISAR Loader] Streaming ${fullWidth}x${fullHeight} to ${width}x${height} (factor: ${downsampleFactor})`);

  // Read a grid of sample points to build the downsampled image
  // For efficiency, read in larger blocks and subsample
  const data = new Float32Array(width * height);
  const blockSize = 256; // Read 256x256 blocks
  const blocksX = Math.ceil(fullWidth / blockSize);
  const blocksY = Math.ceil(fullHeight / blockSize);

  let samplesRead = 0;
  const totalBlocks = blocksX * blocksY;

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      try {
        const startRow = by * blockSize;
        const startCol = bx * blockSize;
        const blockHeight = Math.min(blockSize, fullHeight - startRow);
        const blockWidth = Math.min(blockSize, fullWidth - startCol);

        // Read block
        const regionResult = await streamReader.readRegion(
          selectedDatasetId,
          startRow,
          startCol,
          blockHeight,
          blockWidth
        );

        if (regionResult && regionResult.data) {
          // Sample points from this block into the output
          for (let y = 0; y < blockHeight; y += downsampleFactor) {
            for (let x = 0; x < blockWidth; x += downsampleFactor) {
              const srcY = startRow + y;
              const srcX = startCol + x;
              const dstY = Math.floor(srcY / downsampleFactor);
              const dstX = Math.floor(srcX / downsampleFactor);

              if (dstY < height && dstX < width) {
                const srcIdx = y * blockWidth + x;
                const dstIdx = dstY * width + dstX;
                if (srcIdx < regionResult.data.length) {
                  data[dstIdx] = regionResult.data[srcIdx];
                }
              }
            }
          }
          samplesRead++;
        }
      } catch (e) {
        console.warn(`[NISAR Loader] Failed to read block (${bx}, ${by}):`, e.message);
      }

      // Progress logging every 10%
      const progress = ((by * blocksX + bx + 1) / totalBlocks * 100).toFixed(0);
      if ((by * blocksX + bx + 1) % Math.ceil(totalBlocks / 10) === 0) {
        debugLog(`[NISAR Loader] Full image progress: ${progress}%`);
      }
    }
  }

  debugLog(`[NISAR Loader] Full image loaded: ${samplesRead}/${totalBlocks} blocks read`);

  // Default bounds (pixel coordinates)
  const bounds = [0, 0, fullWidth, fullHeight];

  // Read CRS from spec path
  let crs = 'EPSG:32610'; // fallback
  try {
    const projId = streamReader.findDatasetByPath(paths.projection(activeFreq));
    if (projId != null) {
      const projData = await streamReader.readSmallDataset(projId);
      if (projData?.data?.[0] > 0) {
        crs = `EPSG:${projData.data[0]}`;
      }
    }
  } catch (e) {
    console.warn(`[NISAR Loader] Could not read projection, using fallback: ${crs}`);
  }

  return {
    data,
    width,
    height,
    bounds,
    crs,
  };
}

/**
 * Load a NISAR GCOV HDF5 file with chunked loading
 * Uses streaming (h5chunk) for large files to avoid memory issues
 * @param {File} file - Local File object from input[type="file"]
 * @param {Object} options - Loading options
 * @param {string} options.frequency - 'A' or 'B' (default: 'A')
 * @param {string} options.polarization - 'HHHH', 'HVHV', etc. (default: 'HHHH')
 * @returns {Promise<{getTile: Function, bounds: Array, crs: string, width: number, height: number, stats: Object}>}
 */
export async function loadNISARGCOV(file, options = {}) {
  const {
    frequency = 'A',
    polarization = 'HHHH',
    // W030: mirrors the COG/TIF/NITF convention — onProgress(pct, detail).
    onProgress,
    // W030: load-scoped user-cancel signal. NOT the per-tile deck.gl signal
    // (W003) — this one reaches the h5chunk range reads.
    signal,
  } = options;
  const progress = createLoadProgress(onProgress);
  throwIfAborted(signal);

  debugLog(`[NISAR Loader] Loading NISAR GCOV: ${file.name}`);
  debugLog(`[NISAR Loader] File size: ${(file.size / 1e9).toFixed(2)} GB`);
  debugLog(`[NISAR Loader] Dataset: frequency${frequency}/${polarization}`);

  // For large files, use streaming mode with h5chunk
  const MAX_FULL_LOAD_SIZE = fullLoadMaxBytes();
  if (file.size > MAX_FULL_LOAD_SIZE) {
    debugLog('[NISAR Loader] Large file - using streaming mode with h5chunk');
    return loadNISARGCOVStreaming(file, options);
  }

  // For smaller files, use h5wasm (full load into memory)
  debugLog('[NISAR Loader] Using h5wasm (full load) for smaller file');
  progress.setPhase('opening');

  // Open HDF5 file (loads entire file into memory)
  const { h5file, fullLoaded, loadedSize } = await openHDF5Chunked(file);
  throwIfAborted(signal);
  progress.setPhase('metadata');

  debugLog(`[NISAR Loader] Loaded: ${(loadedSize / 1e6).toFixed(1)} MB, Full: ${fullLoaded}`);

  // Detect band (LSAR/SSAR) from file structure
  let band = 'LSAR';
  if (safeGet(h5file, '/science/SSAR')) band = 'SSAR';
  const paths = nisarPaths(band, 'GCOV');

  // Get available datasets using spec paths
  const availableDatasets = [];
  const freqsToCheck = ['A', 'B'];

  // Try to read listOfFrequencies
  const freqDs = safeGet(h5file, paths.listOfFrequencies);
  if (freqDs) {
    try {
      const val = freqDs.value;
      if (val && val.length > 0) {
        freqsToCheck.length = 0;
        (Array.isArray(val) ? val : [val]).forEach(f => freqsToCheck.push(f));
      }
    } catch (e) { /* use default A, B */ }
  }

  for (const freq of freqsToCheck) {
    // Try to read listOfCovarianceTerms for this frequency
    let terms = null;
    const termsDs = safeGet(h5file, paths.listOfCovarianceTerms(freq));
    if (termsDs) {
      try {
        const val = termsDs.value;
        if (val && val.length > 0) terms = Array.isArray(val) ? val : [val];
      } catch (e) { /* fall through */ }
    }

    // Fall back to scanning for known terms
    if (!terms) terms = ALL_COV_TERMS;

    for (const term of terms) {
      const dataset = safeGet(h5file, paths.dataset(freq, term));
      if (dataset && dataset.shape && dataset.shape.length === 2) {
        availableDatasets.push({ frequency: freq, polarization: term, band });
      }
    }
  }

  // Get the requested dataset — use spec path
  const datasetPath = paths.dataset(frequency, polarization);
  const dataset = safeGet(h5file, datasetPath);

  if (!dataset) {
    throw new Error(`Dataset not found: ${datasetPath}`);
  }

  debugLog(`[NISAR Loader] Dataset shape: [${dataset.shape.join(', ')}]`);
  debugLog(`[NISAR Loader] Dataset dtype: ${dataset.dtype}`);

  // Extract metadata using spec-driven paths
  const metadata = await extractMetadata(h5file, frequency, band);
  const { bounds, crs, width, height, pixelSizeX, pixelSizeY } = metadata;

  // Get dataset statistics and fill value
  const stats = getDatasetStats(dataset);
  const fillValue = safeGetAttr(dataset, '_FillValue') || NaN;

  debugLog('[NISAR Loader] Stats from attributes:', stats);
  debugLog('[NISAR Loader] Fill value:', fillValue);

  // Get dataset layout for chunked reading
  const layout = getDatasetLayout(dataset);
  debugLog('[NISAR Loader] Dataset layout:', layout);

  // Determine bytes per element based on dtype
  const bytesPerElement = {
    '<f4': 4, 'float32': 4,
    '<f8': 8, 'float64': 8,
    '<f2': 2, 'float16': 2,
    '<i2': 2, 'int16': 2,
    '<u2': 2, 'uint16': 2,
    '<i4': 4, 'int32': 4,
    '<u4': 4, 'uint32': 4,
  }[dataset.dtype] || 4;

  // Dataset info for reference
  const datasetInfo = {
    shape: dataset.shape,
    dtype: dataset.dtype,
    chunks: layout?.chunks,
    bytesPerElement,
  };

  // Store references for getTile
  const readerState = {
    h5file,
    dataset,
    datasetInfo,
  };

  /**
   * Get tile data for deck.gl TileLayer
   * Uses chunked reading when possible
   */
  async function getTile({ x, y, z }) {
    try {
      const tileSize = 256;

      // Calculate pixel coordinates for this tile
      const scale = Math.pow(2, z);

      // Convert tile coordinates to pixel coordinates
      const pixelX = (x * tileSize * width) / (scale * 256);
      const pixelY = (y * tileSize * height) / (scale * 256);
      const pixelWidth = (tileSize * width) / (scale * 256);
      const pixelHeight = (tileSize * height) / (scale * 256);

      // Clamp to image bounds
      const left = Math.max(0, Math.floor(pixelX));
      const top = Math.max(0, Math.floor(pixelY));
      const right = Math.min(width, Math.ceil(pixelX + pixelWidth));
      const bottom = Math.min(height, Math.ceil(pixelY + pixelHeight));

      // Check if tile is out of bounds
      if (left >= width || top >= height || right <= 0 || bottom <= 0) {
        return null;
      }

      const sliceWidth = right - left;
      const sliceHeight = bottom - top;

      if (sliceWidth <= 0 || sliceHeight <= 0) {
        return null;
      }

      // Read tile data from dataset
      const sliceData = readerState.dataset.slice([[top, bottom], [left, right]]);

      // Convert to Float32Array if needed
      let data;
      if (sliceData instanceof Float32Array) {
        data = sliceData;
      } else {
        data = new Float32Array(sliceData);
      }

      // Resample to tile size
      const resampledData = resampleToTileSize(
        data,
        sliceWidth,
        sliceHeight,
        tileSize,
        fillValue
      );

      return {
        data: resampledData,
        width: tileSize,
        height: tileSize,
      };
    } catch (error) {
      console.error(`[NISAR Loader] Failed to load tile x:${x}, y:${y}, z:${z}:`, error);
      return null;
    }
  }

  // Read product identification metadata
  const identification = await readProductIdentification(h5file, paths, frequency, 'h5wasm');

  // Load metadata cube (incidence angle, slant range, elevation angle, etc.)
  let metadataCube = null;
  try {
    metadataCube = await loadMetadataCube(h5file, band);
    if (metadataCube) {
      debugLog(`[NISAR Loader] Metadata cube loaded: ${metadataCube.getFieldNames().join(', ')}`);
    }
  } catch (e) {
    console.warn('[NISAR Loader] Could not load metadata cube:', e.message);
  }

  const result = {
    getTile,
    bounds,
    worldBounds: bounds,  // bounds are already world coordinates from extractMetadata
    crs,
    width,
    height,
    pixelSpacing: { x: Math.abs(pixelSizeX), y: Math.abs(pixelSizeY) },
    stats,
    fillValue,
    frequency,
    polarization,
    band,
    identification,
    availableDatasets,
    /** Full-resolution easting coordinates (Float64Array, length = width). */
    xCoords,

    /** Full-resolution northing coordinates (Float64Array, length = height). */
    yCoords,
    metadataCube,  // NEW: Metadata cube for incidence angle, slant range, etc.
    // Terrain-geometry availability, surfaced for agent grounding (W018):
    // GCOV encodes zero illuminated area (shadow/layover) as power 0, and
    // ships a shadow/layover mask layer when present.
    isGCOV: true,
    // The full-image path does not open the mask layer, so terrain-mask
    // availability is unknown here rather than false — grounding must not
    // claim a product lacks a mask it was simply never asked for.
    hasMask: null,
    _fullLoaded: fullLoaded,
    _h5file: h5file,
  };

  throwIfAborted(signal);
  progress.finish();

  debugLog('[NISAR Loader] NISAR GCOV loaded successfully (chunked):', {
    width,
    height,
    bounds,
    crs,
    frequency,
    polarization,
    fullLoaded,
    availableDatasets: availableDatasets.length,
  });

  return result;
}

// ─── Lanczos (sinc) interpolation kernel ─────────────────────────────────
const LANCZOS_A = 3;

function lanczosKernel(x) {
  if (x === 0) return 1;
  if (x >= LANCZOS_A || x <= -LANCZOS_A) return 0;
  const px = Math.PI * x;
  return (LANCZOS_A * Math.sin(px) * Math.sin(px / LANCZOS_A)) / (px * px);
}

/**
 * Build a 256×256 tile from a sparse chunk grid via mosaic + Lanczos-3 interpolation.
 *
 * Phase A: Sample sub-blocks from each cached chunk, building a coarse mosaic grid.
 * Phase B: Interpolate the mosaic to fill the output tile using a Lanczos-3 kernel,
 *          which provides near-ideal sinc interpolation with minimal aliasing.
 *
 * @param {Map} grid - Map of "row,col" → Float32Array chunk data
 * @param {number[]} rows - Sorted chunk row indices in the grid
 * @param {number[]} cols - Sorted chunk col indices in the grid
 * @param {number} pxTop - Top pixel coordinate of the tile region
 * @param {number} pxLeft - Left pixel coordinate of the tile region
 * @param {number} sliceH - Height of the tile region in pixels
 * @param {number} sliceW - Width of the tile region in pixels
 * @param {number} tileSize - Output tile dimension (typically 256)
 * @param {number} chunkH - Chunk height in pixels
 * @param {number} chunkW - Chunk width in pixels
 */
export function buildMosaicTile(grid, rows, cols, pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, interpolation = 'lanczos', imgHeight = Infinity, imgWidth = Infinity) {
  const gR = rows.length, gC = cols.length;
  if (gR === 0 || gC === 0) return new Float32Array(tileSize * tileSize);

  // Phase A: build coarse mosaic from chunk sub-blocks
  const subN = Math.min(32, Math.max(4,
    Math.ceil(tileSize / Math.max(gR, gC))));
  const bH = Math.floor(chunkH / subN);
  const bW = Math.floor(chunkW / subN);
  const mH = gR * subN, mW = gC * subN;
  const mosaic = new Float32Array(mH * mW);
  const mY = new Float64Array(mH);
  const mX = new Float64Array(mW);

  for (let ri = 0; ri < gR; ri++) {
    const cr = rows[ri];
    for (let si = 0; si < subN; si++)
      mY[ri * subN + si] = cr * chunkH + (si + 0.5) * bH;
  }
  for (let ci = 0; ci < gC; ci++) {
    const cc = cols[ci];
    for (let sj = 0; sj < subN; sj++)
      mX[ci * subN + sj] = cc * chunkW + (sj + 0.5) * bW;
  }

  for (let ri = 0; ri < gR; ri++) {
    const crBase = rows[ri] * chunkH;
    for (let ci = 0; ci < gC; ci++) {
      const ccBase = cols[ci] * chunkW;
      const chunk = grid.get(`${rows[ri]},${cols[ci]}`);
      if (!chunk) continue;
      for (let si = 0; si < subN; si++) {
        const y0 = si * bH, y1 = y0 + bH;
        // Rows/cols of this sub-block inside the image — edge chunks are
        // stored full-size with padding past imgHeight/imgWidth.
        const inH = Math.max(0, Math.min(y1, imgHeight - crBase) - y0);
        for (let sj = 0; sj < subN; sj++) {
          const x0 = sj * bW, x1 = x0 + bW;
          const inW = Math.max(0, Math.min(x1, imgWidth - ccBase) - x0);
          const inArea = inH * inW;
          if (inArea === 0) continue;
          let sum = 0, cnt = 0;
          for (let yy = y0; yy < y1; yy++) {
            const row = yy * chunkW;
            for (let xx = x0; xx < x1; xx++) {
              const v = chunk[row + xx];
              if (v > 0 && v === v) { sum += v; cnt++; }
            }
          }
          // Majority rule: a cell is valid only when at least half of its
          // in-image pixels hold data. Accepting any single valid pixel
          // (cnt > 0) dilates the swath edge outward by a whole cell, which
          // reads as spikes at overview zoom.
          mosaic[(ri * subN + si) * mW + (ci * subN + sj)] =
            (cnt * 2 >= inArea) ? sum / cnt : 0;
        }
      }
    }
  }

  // Phase B: Interpolate mosaic to output tile.
  const out = new Float32Array(tileSize * tileSize);

  if (interpolation === 'bilinear' || interpolation === 'nearest') {
    // Bilinear: blends only the 4 nearest mosaic cells — preserves per-channel
    // contrast for RGB while avoiding blocky grid artifacts of nearest-neighbor.
    let ySearch = 0;
    for (let ty = 0; ty < tileSize; ty++) {
      const srcY = pxTop + (ty + 0.5) * sliceH / tileSize;
      while (ySearch < mH - 2 && mY[ySearch + 1] <= srcY) ySearch++;
      const yNext = Math.min(ySearch + 1, mH - 1);
      const fy = ySearch === yNext ? 0 :
        Math.max(0, Math.min(1, (srcY - mY[ySearch]) / (mY[yNext] - mY[ySearch])));

      let xSearch = 0;
      for (let tx = 0; tx < tileSize; tx++) {
        const srcX = pxLeft + (tx + 0.5) * sliceW / tileSize;
        while (xSearch < mW - 2 && mX[xSearch + 1] <= srcX) xSearch++;
        const xNext = Math.min(xSearch + 1, mW - 1);
        const fx = xSearch === xNext ? 0 :
          Math.max(0, Math.min(1, (srcX - mX[xSearch]) / (mX[xNext] - mX[xSearch])));

        const v00 = mosaic[ySearch * mW + xSearch];
        const v10 = mosaic[ySearch * mW + xNext];
        const v01 = mosaic[yNext * mW + xSearch];
        const v11 = mosaic[yNext * mW + xNext];
        let vS = 0, wS = 0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        if (v00 > 0) { vS += v00 * w00; wS += w00; }
        if (v10 > 0) { vS += v10 * w10; wS += w10; }
        if (v01 > 0) { vS += v01 * w01; wS += w01; }
        if (v11 > 0) { vS += v11 * w11; wS += w11; }
        // Valid only when the majority of interpolation weight comes from
        // valid cells — wS > 0 lets one valid neighbor smear data outward
        // across the swath edge.
        out[ty * tileSize + tx] = wS >= 0.5 ? vS / wS : 0;
      }
    }
  } else {
    // Lanczos-3: smooth interpolation for single-band visualization.
    let ySearch = 0;
    for (let ty = 0; ty < tileSize; ty++) {
      const srcY = pxTop + (ty + 0.5) * sliceH / tileSize;

      while (ySearch < mH - 2 && mY[ySearch + 1] <= srcY) ySearch++;
      const yNext = Math.min(ySearch + 1, mH - 1);
      const fyi = ySearch === yNext ? ySearch :
        ySearch + Math.max(0, Math.min(1, (srcY - mY[ySearch]) / (mY[yNext] - mY[ySearch])));
      const cyI = Math.round(fyi);

      let xSearch = 0;
      for (let tx = 0; tx < tileSize; tx++) {
        const srcX = pxLeft + (tx + 0.5) * sliceW / tileSize;

        while (xSearch < mW - 2 && mX[xSearch + 1] <= srcX) xSearch++;
        const xNext = Math.min(xSearch + 1, mW - 1);
        const fxi = xSearch === xNext ? xSearch :
          xSearch + Math.max(0, Math.min(1, (srcX - mX[xSearch]) / (mX[xNext] - mX[xSearch])));
        const cxI = Math.round(fxi);

        // Validity coverage from the 4 nearest cells: if less than half the
        // local bilinear weight is valid data, this pixel is past the swath
        // edge — emit nodata rather than letting valid-only Lanczos taps
        // smear data outward into spikes.
        const fyF = fyi - ySearch, fxF = fxi - xSearch;
        let cov = 0;
        if (mosaic[ySearch * mW + xSearch] > 0) cov += (1 - fyF) * (1 - fxF);
        if (mosaic[ySearch * mW + xNext] > 0) cov += (1 - fyF) * fxF;
        if (mosaic[yNext * mW + xSearch] > 0) cov += fyF * (1 - fxF);
        if (mosaic[yNext * mW + xNext] > 0) cov += fyF * fxF;
        if (cov < 0.5) { out[ty * tileSize + tx] = 0; continue; }

        let vS = 0, wS = 0;
        for (let dy = -LANCZOS_A + 1; dy <= LANCZOS_A; dy++) {
          const yi = cyI + dy;
          if (yi < 0 || yi >= mH) continue;
          const ly = lanczosKernel(fyi - yi);
          if (ly === 0) continue;
          const rowOff = yi * mW;

          for (let dx = -LANCZOS_A + 1; dx <= LANCZOS_A; dx++) {
            const xi = cxI + dx;
            if (xi < 0 || xi >= mW) continue;
            const v = mosaic[rowOff + xi];
            if (v > 0 && v === v) {
              const w = ly * lanczosKernel(fxi - xi);
              vS += v * w;
              wS += w;
            }
          }
        }
        out[ty * tileSize + tx] = wS > 0 ? vS / wS : 0;
      }
    }
  }
  return out;
}

/**
 * Sample a layover/shadow mask at tile resolution from whatever mask chunks
 * are already cached (nearest-neighbor at output-pixel centers). Missing
 * chunks read as 1 (valid) — mask fetching policy is the caller's concern.
 */
function sampleMaskTileFromCache(maskChunkCache, pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, imgHeight, imgWidth) {
  const mask = new Float32Array(tileSize * tileSize).fill(1);
  const stepX = sliceW / tileSize;
  const stepY = sliceH / tileSize;
  for (let ty = 0; ty < tileSize; ty++) {
    const srcY = Math.min(Math.floor(pxTop + (ty + 0.5) * stepY), imgHeight - 1);
    if (srcY < 0) continue;
    const cr = Math.floor(srcY / chunkH);
    for (let tx = 0; tx < tileSize; tx++) {
      const srcX = Math.min(Math.floor(pxLeft + (tx + 0.5) * stepX), imgWidth - 1);
      if (srcX < 0) continue;
      const cc = Math.floor(srcX / chunkW);
      const mChunk = maskChunkCache.get(`${cr},${cc}`);
      if (mChunk) {
        const idx = (srcY - cr * chunkH) * chunkW + (srcX - cc * chunkW);
        if (idx >= 0 && idx < mChunk.length) mask[ty * tileSize + tx] = mChunk[idx];
      }
    }
  }
  return mask;
}

/**
 * Load NISAR GCOV as an RGB composite using multiple polarization datasets.
 * Opens the file once and reads tiles from multiple datasets in parallel.
 *
 * @param {File} file - Local File object
 * @param {Object} options
 * @param {string} options.frequency - 'A' or 'B' (default: 'A')
 * @param {string} options.compositeId - Composite preset ID from SAR_COMPOSITES
 * @param {string[]} options.requiredPols - Polarization names needed (e.g. ['HHHH','HVHV','VVVV'])
 * @returns {Promise<{getRGBTile, bounds, crs, width, height, composite, availableDatasets}>}
 */
export async function loadNISARRGBComposite(fileOrUrl, options = {}) {
  const {
    frequency = 'A',
    compositeId = 'hh-hv-vv',
    requiredPols = ['HHHH', 'HVHV', 'VVVV'],
    requiredComplexPols = [],
    _streamReader: existingReader = null,
    _chunkCaches: externalCaches = null,
    fetchHeaders,
    // false for the inner overview loader (it must not look for its own).
    overview: allowOverview = true,
  } = options;

  debugLog(`[NISAR Loader] Loading RGB composite: ${compositeId}`);
  debugLog(`[NISAR Loader] Required polarizations: ${requiredPols.join(', ')}`);
  if (requiredComplexPols.length > 0) {
    debugLog(`[NISAR Loader] Required complex terms: ${requiredComplexPols.join(', ')}`);
  }

  // Open with h5chunk streaming — supports both local File and remote URL
  const streamReader = existingReader
    || (typeof fileOrUrl === 'string'
      ? await openH5ChunkUrl(fileOrUrl, null, { fetchHeaders })
      : await openH5ChunkFile(fileOrUrl));
  const h5Datasets = streamReader.getDatasets();

  debugLog(`[NISAR Loader] h5chunk found ${h5Datasets.length} datasets`);
  h5Datasets.forEach(d => {
    debugLog(`[NISAR Loader]   ${d.path || d.id}: ${d.shape?.join('x')} ${d.dtype}, ${d.numChunks} chunks`);
  });

  // Detect product structure from spec
  const band = detectBand(h5Datasets);
  const paths = nisarPaths(band, 'GCOV');
  const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);
  const activeFreq = frequencies.includes(frequency) ? frequency : frequencies[0];

  // Find all 2D datasets with the same shape (these are the polarization bands)
  const datasets2D = h5Datasets
    .filter(d => d.shape && d.shape.length === 2)
    .sort((a, b) => (b.shape[0] * b.shape[1]) - (a.shape[0] * a.shape[1]));

  if (datasets2D.length === 0) {
    throw new Error('No 2D datasets found in HDF5 file');
  }

  // Group by shape to find matching polarization bands — within the active
  // frequency. Taking the largest shape in the whole file always picked
  // frequency A's rasters, so asking for B returned A's data on B's grid.
  const freqPool = datasets2D.filter(d => d.path && d.path.includes(`/frequency${activeFreq}/`));
  const shapePool = freqPool.length > 0 ? freqPool : datasets2D;
  const targetShape = shapePool[0].shape;
  const matchingDatasets = shapePool.filter(
    d => d.shape[0] === targetShape[0] && d.shape[1] === targetShape[1]
  );

  debugLog(`[NISAR Loader] Found ${matchingDatasets.length} datasets with shape ${targetShape.join('x')}`);

  // Map h5chunk dataset IDs to covariance terms using spec-driven approach
  const polMap = await classifyDatasets(streamReader, matchingDatasets, paths, activeFreq);

  debugLog('[NISAR Loader] Dataset → covariance term mapping:');
  for (const [term, dsId] of Object.entries(polMap)) {
    const ds = h5Datasets.find(d => d.id === dsId);
    const shapeStr = ds?.shape?.join('x') || 'unknown';
    const chunkStr = ds?.chunkDims?.join('x') || 'unknown';
    debugLog(`[NISAR Loader]   ${term} → ${dsId} (${shapeStr}, chunks: ${chunkStr})`);
  }

  // Verify we have the required polarizations
  const missingPols = requiredPols.filter(p => !polMap[p]);
  if (missingPols.length > 0) {
    console.warn(`[NISAR Loader] Missing polarizations: ${missingPols.join(', ')}`);
    console.warn('[NISAR Loader] Will use zeros for missing bands');
  }

  // Find complex (off-diagonal) datasets by spec path
  const complexPolMap = {};
  for (const cpol of requiredComplexPols) {
    // First check if classifyDatasets already found it in polMap
    if (polMap[cpol]) {
      complexPolMap[cpol] = polMap[cpol];
      debugLog(`[NISAR Loader] Complex term ${cpol} → ${polMap[cpol]} (from polMap)`);
    } else {
      // Try spec path lookup
      try {
        const dsId = streamReader.findDatasetByPath(paths.dataset(activeFreq, cpol));
        if (dsId != null) {
          complexPolMap[cpol] = dsId;
          debugLog(`[NISAR Loader] Complex term ${cpol} → ${dsId} (from spec path)`);
        } else {
          console.warn(`[NISAR Loader] Complex term ${cpol} not found`);
        }
      } catch (e) {
        console.warn(`[NISAR Loader] Failed to find complex term ${cpol}:`, e.message);
      }
    }
  }

  const [height, width] = targetShape;
  const chunkH = matchingDatasets[0].chunkDims?.[0] || 512;
  const chunkW = matchingDatasets[0].chunkDims?.[1] || 512;

  // ── Parallel metadata reads: CRS, coordinates, spacing, identification ──
  // Fire all reads concurrently to minimize sequential HTTP round-trips
  const projId = streamReader.findDatasetByPath(paths.projection(activeFreq));
  const xCoordId = streamReader.findDatasetByPath(paths.xCoordinates(activeFreq));
  const yCoordId = streamReader.findDatasetByPath(paths.yCoordinates(activeFreq));
  const xSpId = streamReader.findDatasetByPath(paths.xCoordinateSpacing(activeFreq));
  const ySpId = streamReader.findDatasetByPath(paths.yCoordinateSpacing(activeFreq));

  debugLog(`[NISAR Loader] RGB: firing parallel metadata reads...`);

  const [projResult, xCoordsResult, yCoordsResult, xSpResult, ySpResult] = await Promise.all([
    // Projection
    (async () => {
      if (projId == null) return null;
      try { return await streamReader.readSmallDataset(projId); } catch { return null; }
    })(),
    // X coordinates (full array or endpoints)
    (async () => {
      if (xCoordId == null) return null;
      try {
        const full = await streamReader.readSmallDataset(xCoordId);
        if (full?.data) return full;
      } catch { /* ignore */ }
      try {
        const ep = await streamReader.readDatasetEndpoints(xCoordId);
        if (ep) return { data: new Float64Array([ep.first, ep.last]), _endpoint: true, _length: ep.length };
      } catch { /* ignore */ }
      return null;
    })(),
    // Y coordinates (full array or endpoints)
    (async () => {
      if (yCoordId == null) return null;
      try {
        const full = await streamReader.readSmallDataset(yCoordId);
        if (full?.data) return full;
      } catch { /* ignore */ }
      try {
        const ep = await streamReader.readDatasetEndpoints(yCoordId);
        if (ep) return { data: new Float64Array([ep.first, ep.last]), _endpoint: true, _length: ep.length };
      } catch { /* ignore */ }
      return null;
    })(),
    // X spacing
    (async () => {
      if (xSpId == null) return null;
      try { return await streamReader.readSmallDataset(xSpId); } catch { return null; }
    })(),
    // Y spacing
    (async () => {
      if (ySpId == null) return null;
      try { return await streamReader.readSmallDataset(ySpId); } catch { return null; }
    })(),
  ]);

  // ── Process CRS from projection ──
  let crs = null;
  let utmZoneFromAttr = null;
  if (projResult?.data?.[0] > 0) {
    const epsgVal = Math.round(projResult.data[0]);
    if (epsgVal > 1000 && epsgVal < 100000) {
      crs = `EPSG:${epsgVal}`;
      debugLog(`[NISAR Loader] RGB CRS from projection value: ${crs}`);
    }
  }
  if (projId != null) {
    const projAttrs = streamReader.getDatasetAttributes(projId);
    if (projAttrs) {
      if (!crs && projAttrs.epsg_code > 0) {
        crs = `EPSG:${Math.round(projAttrs.epsg_code)}`;
      }
      if (!crs && projAttrs.spatial_ref) {
        const epsgFromWkt = parseEpsgFromWkt(String(projAttrs.spatial_ref));
        if (epsgFromWkt) crs = `EPSG:${epsgFromWkt}`;
      }
      if (projAttrs.utm_zone_number > 0) utmZoneFromAttr = Math.round(projAttrs.utm_zone_number);
    }
  }

  // ── Process pixel spacing ──
  let pixelSizeX = 1, pixelSizeY = 1, spacingFromFile = false;
  if (xSpResult?.data?.[0] && ySpResult?.data?.[0]) {
    pixelSizeX = Math.abs(xSpResult.data[0]);
    pixelSizeY = Math.abs(ySpResult.data[0]);
    spacingFromFile = true;
    debugLog(`[NISAR Loader] RGB pixel spacing: ${pixelSizeX.toFixed(1)}m x ${pixelSizeY.toFixed(1)}m`);
  }

  // ── Process bounds from coordinates ──
  let bounds = [0, 0, width, height];
  let worldBounds = null;
  let xCoords = xCoordsResult?.data || null;
  let yCoords = yCoordsResult?.data || null;

  if (xCoords && yCoords) {
    const minX = Math.min(xCoords[0], xCoords[xCoords.length - 1]);
    const maxX = Math.max(xCoords[0], xCoords[xCoords.length - 1]);
    const minY = Math.min(yCoords[0], yCoords[yCoords.length - 1]);
    const maxY = Math.max(yCoords[0], yCoords[yCoords.length - 1]);
    worldBounds = [minX, minY, maxX, maxY];
    if (!spacingFromFile) {
      const xLen = xCoordsResult._length || xCoords.length;
      const yLen = yCoordsResult._length || yCoords.length;
      pixelSizeX = (maxX - minX) / (xLen - 1 || 1);
      pixelSizeY = (maxY - minY) / (yLen - 1 || 1);
    }
    debugLog(`[NISAR Loader] RGB bounds: [${worldBounds.join(', ')}]`);
  } else if (spacingFromFile) {
    // Tier 3: spacing + endpoints
    try {
      if (xCoordId && yCoordId) {
        const [xEp, yEp] = await Promise.all([
          streamReader.readDatasetEndpoints(xCoordId).catch(() => null),
          streamReader.readDatasetEndpoints(yCoordId).catch(() => null),
        ]);
        if (xEp && yEp) {
          const xEnd = xEp.first + (xEp.length - 1) * pixelSizeX;
          const yEnd = yEp.first - (yEp.length - 1) * pixelSizeY;
          worldBounds = [Math.min(xEp.first, xEnd), Math.min(yEp.first, yEnd), Math.max(xEp.first, xEnd), Math.max(yEp.first, yEnd)];
          debugLog(`[NISAR Loader] RGB bounds from spacing: [${worldBounds.join(', ')}]`);
        }
      }
    } catch (e) {
      console.warn(`[NISAR Loader] RGB Tier 3 failed:`, e.message);
    }
  }

  // ── Finalize CRS ──
  if (!crs && utmZoneFromAttr && worldBounds) {
    const epsg = inferUtmEpsg(utmZoneFromAttr, worldBounds);
    crs = `EPSG:${epsg}`;
  }
  if (!crs) {
    crs = 'EPSG:4326';
    if (worldBounds) {
      const [minX, , maxX] = worldBounds;
      if (minX >= 100000 && maxX <= 900000) {
        console.warn(`[NISAR Loader] RGB: Coordinates appear UTM but no CRS detected!`);
      }
    }
  }
  debugLog(`[NISAR Loader] RGB CRS: ${crs}`);

  // Use world coordinates as bounds (same as single-band loader) so that
  // deck.gl tile bbox values are in world-coordinate space and getRGBTile's
  // auto-detect logic works correctly at all zoom levels.
  if (worldBounds) {
    bounds = worldBounds;
  }

  debugLog(`[NISAR Loader] RGB composite metadata:`, {
    bounds, worldBounds, crs,
    pixelSpacing: { x: Math.abs(pixelSizeX), y: Math.abs(pixelSizeY) }
  });

  // ── Mask dataset (NISAR spec §4.3.3) ──
  // uint8 layer with same grid/chunks as data. Rendering convention (shared
  // with SARGPULayer + createRGBTexture): 0=invalid, 1=valid (unflagged),
  // 2-254=valid but geometry-flagged (hidden only when the user enables
  // "mask layover/shadow"), 255=fill.
  // TODO: verify per-code meanings against the NISAR GCOV product spec mask
  // table before treating individual codes (water/layover/shadow) differently.
  let maskDatasetId = null;
  try {
    const maskId = streamReader.findDatasetByPath(paths.mask(activeFreq));
    if (maskId != null) {
      const maskDs = h5Datasets.find(d => d.id === maskId);
      if (maskDs?.shape?.length === 2) {
        maskDatasetId = maskId;
        debugLog(`[NISAR RGB Loader] Mask dataset found: ${maskDs.path} [${maskDs.shape.join(', ')}] dtype=${maskDs.dtype}`);
      }
    }
  } catch (e) {
    console.warn('[NISAR RGB Loader] Could not find mask dataset:', e.message);
  }
  const maskChunkCache = new Map();

  // Per-dataset chunk caches (real + complex)
  // Reuse external caches when available (e.g. from a previous single-band load)
  const chunkCaches = {};
  for (const pol of requiredPols) {
    chunkCaches[pol] = externalCaches?.[pol] || new Map();
  }
  for (const cpol of requiredComplexPols) {
    chunkCaches[cpol] = externalCaches?.[cpol] || new Map();
  }
  const MAX_CHUNK_CACHE_PER_BAND = 300;
  const hasComplexData = requiredComplexPols.length > 0 && Object.keys(complexPolMap).length > 0;

  // ── Concurrency limiter for HTTP Range requests ──
  // Without throttling, fetching N chunks × M bands saturates browser connections
  // causing ERR_INSUFFICIENT_RESOURCES.  HTTP/2 (S3) supports multiplexing,
  // so we can go higher than Chrome's HTTP/1.1 per-host limit of 6.
  // Local File objects bypass HTTP entirely so the limit just gates CPU work.
  const MAX_CONCURRENT = 12;
  let _activeRequests = 0;
  const _requestQueue = [];

  function _acquireSlot() {
    if (_activeRequests < MAX_CONCURRENT) {
      _activeRequests++;
      return Promise.resolve();
    }
    return new Promise(resolve => _requestQueue.push(resolve));
  }
  function _releaseSlot() {
    _activeRequests--;
    if (_requestQueue.length > 0) {
      _activeRequests++;
      _requestQueue.shift()();
    }
  }

  /** Throttled wrapper — waits for a connection slot before calling fn */
  async function _throttled(fn) {
    await _acquireSlot();
    try { return await fn(); }
    finally { _releaseSlot(); }
  }

  // Tile cache
  const tileCache = new Map();
  const MAX_TILE_CACHE = 100;

  /**
   * Read a chunk with caching for a specific polarization dataset.
   * Uses concurrency throttle for HTTP requests to avoid exhausting browser connections.
   */
  async function getCachedChunk(pol, chunkRow, chunkCol) {
    const dsId = polMap[pol];
    if (!dsId) return null;

    const cache = chunkCaches[pol];
    const key = `${chunkRow},${chunkCol}`;
    if (cache.has(key)) return cache.get(key);

    let chunk;
    try {
      chunk = await _throttled(() => streamReader.readChunk(dsId, chunkRow, chunkCol));
    } catch (e) {
      // Chunk read failed — do NOT cache the error so it can be retried
      console.warn(`[NISAR RGB] Chunk ${pol}(${chunkRow},${chunkCol}) read failed:`, e.message);
      return null;
    }

    // Only cache successful reads (including null for sparse/missing chunks)
    if (cache.size >= MAX_CHUNK_CACHE_PER_BAND) {
      const keys = Array.from(cache.keys()).slice(0, 50);
      keys.forEach(k => cache.delete(k));
    }
    cache.set(key, chunk);
    return chunk;
  }

  /**
   * Sample a single pixel from a specific band at the given image coordinates
   */
  function samplePixel(chunk, srcY, srcX, chunkRow, chunkCol) {
    if (!chunk) return 0;
    const localY = srcY - chunkRow * chunkH;
    const localX = srcX - chunkCol * chunkW;
    const idx = localY * chunkW + localX;
    if (idx >= 0 && idx < chunk.length) {
      const v = chunk[idx];
      return (!isNaN(v) && v > 0) ? v : 0;
    }
    return 0;
  }

  /**
   * Read a complex (CFloat32) chunk with caching.
   * Returns interleaved Float32Array [re, im, re, im, ...] of length 2×chunkH×chunkW.
   */
  async function getCachedComplexChunk(cpol, chunkRow, chunkCol) {
    const dsId = complexPolMap[cpol];
    if (!dsId) return null;

    const cache = chunkCaches[cpol];
    const key = `${chunkRow},${chunkCol}`;
    if (cache.has(key)) return cache.get(key);

    let chunk;
    try {
      chunk = await _throttled(() => streamReader.readChunk(dsId, chunkRow, chunkCol));
    } catch (e) {
      console.warn(`[NISAR RGB] Complex chunk ${cpol}(${chunkRow},${chunkCol}) failed:`, e.message);
      return null;
    }

    if (cache.size >= MAX_CHUNK_CACHE_PER_BAND) {
      const keys = Array.from(cache.keys()).slice(0, 50);
      keys.forEach(k => cache.delete(k));
    }
    cache.set(key, chunk);
    return chunk;
  }

  /**
   * Sample real and imaginary parts from a complex (interleaved) chunk.
   * @returns {{re: number, im: number}}
   */
  function sampleComplexPixel(chunk, srcY, srcX, chunkRow, chunkCol) {
    if (!chunk) return { re: 0, im: 0 };
    const localY = srcY - chunkRow * chunkH;
    const localX = srcX - chunkCol * chunkW;
    const idx = (localY * chunkW + localX) * 2; // 2 floats per pixel
    if (idx >= 0 && idx + 1 < chunk.length) {
      const re = chunk[idx];
      const im = chunk[idx + 1];
      return { re: isNaN(re) ? 0 : re, im: isNaN(im) ? 0 : im };
    }
    return { re: 0, im: 0 };
  }

  /**
   * Read a mask chunk with LRU caching (RGB path).
   */
  async function getCachedMaskChunk(cr, cc) {
    if (!maskDatasetId) return null;
    const key = `${cr},${cc}`;
    if (maskChunkCache.has(key)) {
      const chunk = maskChunkCache.get(key);
      maskChunkCache.delete(key);
      maskChunkCache.set(key, chunk);
      return chunk;
    }
    let chunk;
    try {
      chunk = await _throttled(() => streamReader.readChunk(maskDatasetId, cr, cc));
    } catch (e) {
      console.warn(`[NISAR RGB] Mask chunk (${cr},${cc}) read failed:`, e.message);
      return null;
    }
    if (maskChunkCache.size >= MAX_CHUNK_CACHE_PER_BAND) {
      const keys = Array.from(maskChunkCache.keys()).slice(0, 50);
      keys.forEach(k => maskChunkCache.delete(k));
    }
    maskChunkCache.set(key, chunk);
    return chunk;
  }

  /**
   * Get RGB tile data — reads from multiple datasets in parallel.
   * Returns {bands, width, height, compositeId} with Float32Arrays per channel.
   *
   * Performance: pre-fetches all needed chunks for all bands concurrently,
   * then samples pixels synchronously from the pre-fetched data.
   */
  async function getRGBTile({ x, y, z, bbox, multiLook = false, noCache = false, maxChunks = 0 }) {
    const ml = multiLook ? 'ml' : 'nn';
    const tileKey = `rgb_${x},${y},${z},${ml}`;

    debugLog(`[NISAR Tile] Request: tile(${x},${y},${z}), multiLook=${multiLook}, noCache=${noCache}, bbox=`, bbox ? `[${bbox.left?.toFixed(0)}, ${bbox.top?.toFixed(0)}, ${bbox.right?.toFixed(0)}, ${bbox.bottom?.toFixed(0)}]` : 'none');

    // LRU: If tile exists, move it to end (most recently used)
    if (!noCache && tileCache.has(tileKey)) {
      // debugLog(`[NISAR Tile] Cache hit: ${tileKey}`);
      const tile = tileCache.get(tileKey);
      tileCache.delete(tileKey);
      tileCache.set(tileKey, tile);
      return tile;
    }

    try {
      const tileSize = 256;

      // Compute pixel region from bbox — convert world coordinates to pixels
      let left, top, right, bottom;
      if (bbox && bbox.left !== undefined) {
        const [minX, minY, maxX, maxY] = bounds;
        const spanX = (maxX - minX) || 1;
        const spanY = (maxY - minY) || 1;
        left = Math.max(0, Math.round(((bbox.left - minX) / spanX) * width));
        right = Math.min(width, Math.round(((bbox.right - minX) / spanX) * width));
        // Y: world Y increases north (up), image rows increase south (down)
        top = Math.max(0, Math.round(((maxY - bbox.bottom) / spanY) * height));
        bottom = Math.min(height, Math.round(((maxY - bbox.top) / spanY) * height));
      } else {
        const scale = Math.pow(2, z);
        const pixelX = x * width / scale;
        const pixelY = y * height / scale;
        const pixelW = width / scale;
        const pixelH = height / scale;
        left = Math.max(0, Math.floor(pixelX));
        top = Math.max(0, Math.floor(pixelY));
        right = Math.min(width, Math.ceil(pixelX + pixelW));
        bottom = Math.min(height, Math.ceil(pixelY + pixelH));
      }

      debugLog(`[NISAR RGB Tile] pixel region: [${left},${top}]-[${right},${bottom}] (${right-left}x${bottom-top})`);

      if (left >= width || top >= height || right <= 0 || bottom <= 0) return null;

      const sliceW = right - left;
      const sliceH = bottom - top;
      if (sliceW <= 0 || sliceH <= 0) return null;

      // ── Full-resolution path — always read actual chunks ──
      // Worker pool parallelizes decompression across cores, so no need for
      // a coarse mosaic shortcut. This eliminates aliasing artifacts.
      const stepX = sliceW / tileSize;
      const stepY = sliceH / tileSize;

      // multiLook=false → 1 sample (nearest-neighbour, instant preview)
      // multiLook=true  → 4–8 sub-samples per axis (16–64 look area average)
      const nSub = multiLook
        ? Math.min(Math.max(Math.round(Math.sqrt(stepX * stepY)), 4), 8)
        : 1;

      // --- Phase 1+2: determine which chunks are actually sampled and fetch them ---
      // At overview zoom, stepX/stepY >> 1, so we only sample every Nth pixel.
      // Compute the set of unique chunk coordinates that our sample points touch,
      // instead of fetching ALL chunks in the bounding box.
      const neededChunks = new Set();
      for (let ty = 0; ty < tileSize; ty++) {
        const srcY = top + Math.floor((ty + 0.5) * stepY);
        if (srcY < 0 || srcY >= height) continue;
        const cr = Math.floor(srcY / chunkH);
        for (let tx = 0; tx < tileSize; tx++) {
          const srcX = left + Math.floor((tx + 0.5) * stepX);
          if (srcX < 0 || srcX >= width) continue;
          const cc = Math.floor(srcX / chunkW);
          neededChunks.add(`${cr},${cc}`);
        }
      }

      // Convert needed chunk set to coordinate array
      const chunkCoords = [];
      for (const key of neededChunks) {
        const [cr, cc] = key.split(',').map(Number);
        chunkCoords.push([cr, cc]);
      }

      // Statistics callers pass maxChunks: a histogram needs a spread of
      // samples, not every pixel. Without the cap a tile wider than
      // 256 chunks-worth of pixels touches every chunk under it, so a 3×3
      // stats grid over a full 31824×31680 scene inflated the whole file
      // (3906 chunks × bands + mask) per recompute. Thin the chunk grid on a
      // regular stride; pixels in skipped chunks come back 0 (nodata).
      if (maxChunks > 0 && chunkCoords.length > maxChunks) {
        const stride = Math.ceil(Math.sqrt(chunkCoords.length / maxChunks));
        const kept = chunkCoords.filter(([cr, cc]) => cr % stride === 0 && cc % stride === 0);
        chunkCoords.length = 0;
        chunkCoords.push(...kept);
      }

      // Build lookup: prefetched[pol][`row,col`] = chunk
      const prefetched = {};

      // Batch-fetch real polarization bands via readChunksBatch (coalesced Range reads)
      const batchFetches = [];
      for (const pol of requiredPols) {
        prefetched[pol] = {};
        const dsId = polMap[pol];
        if (!dsId) continue;

        // Check cache first, collect uncached coords
        const uncached = [];
        for (const [cr, cc] of chunkCoords) {
          const key = `${cr},${cc}`;
          const cache = chunkCaches[pol];
          if (cache && cache.has(key)) {
            prefetched[pol][key] = cache.get(key);
          } else {
            uncached.push([cr, cc]);
          }
        }

        if (uncached.length > 0 && streamReader.readChunksBatch) {
          batchFetches.push(
            streamReader.readChunksBatch(dsId, uncached).then(batchMap => {
              for (const [key, data] of batchMap) {
                const result = data?.data || data;
                prefetched[pol][key] = result;
                // Populate per-band cache
                const cache = chunkCaches[pol];
                if (cache) {
                  if (cache.size >= MAX_CHUNK_CACHE_PER_BAND) {
                    const keys = Array.from(cache.keys()).slice(0, 50);
                    keys.forEach(k => cache.delete(k));
                  }
                  cache.set(key, result);
                }
              }
            })
          );
        } else if (uncached.length > 0) {
          // Fallback: individual reads
          for (const [cr, cc] of uncached) {
            batchFetches.push(
              getCachedChunk(pol, cr, cc).then(data => {
                prefetched[pol][`${cr},${cc}`] = data;
              })
            );
          }
        }
      }

      // Complex polarizations still use individual reads (less common, smaller count)
      for (const cpol of requiredComplexPols) {
        prefetched[cpol] = {};
        if (complexPolMap[cpol]) {
          for (const [cr, cc] of chunkCoords) {
            batchFetches.push(
              getCachedComplexChunk(cpol, cr, cc).then(data => {
                prefetched[cpol][`${cr},${cc}`] = data;
              })
            );
          }
        }
      }

      // Batch-fetch mask chunks (same coords as data)
      if (maskDatasetId) {
        const uncachedMask = chunkCoords.filter(([cr, cc]) => !maskChunkCache.has(`${cr},${cc}`));
        if (uncachedMask.length > 0 && streamReader.readChunksBatch) {
          batchFetches.push(
            streamReader.readChunksBatch(maskDatasetId, uncachedMask)
              .then(batchMap => {
                for (const [key, data] of batchMap) {
                  if (maskChunkCache.size >= MAX_CHUNK_CACHE_PER_BAND) {
                    const oldest = Array.from(maskChunkCache.keys()).slice(0, 50);
                    oldest.forEach(k => maskChunkCache.delete(k));
                  }
                  maskChunkCache.set(key, data);
                }
              })
              .catch(e => console.warn('[NISAR RGB] Batch mask read failed:', e.message))
          );
        } else if (uncachedMask.length > 0) {
          batchFetches.push(...uncachedMask.map(([cr, cc]) => getCachedMaskChunk(cr, cc)));
        }
      }

      debugLog(`[NISAR RGB Tile] Batch-fetching ${chunkCoords.length} chunks × ${requiredPols.length} bands`);

      await Promise.all(batchFetches);

      // --- Phase 3: sample pixels synchronously from pre-fetched chunks ---
      // Use flat arrays indexed by band ordinal instead of per-pixel object allocation.
      // This avoids creating 2 objects per pixel (65K iterations × 2 = 130K objects per tile).
      const nPols = requiredPols.length;
      const bandArrays = {};
      for (const pol of requiredPols) {
        bandArrays[pol] = new Float32Array(tileSize * tileSize);
      }
      // Complex bands → separate _re and _im arrays
      for (const cpol of requiredComplexPols) {
        if (complexPolMap[cpol]) {
          bandArrays[`${cpol}_re`] = new Float32Array(tileSize * tileSize);
          bandArrays[`${cpol}_im`] = new Float32Array(tileSize * tileSize);
        }
      }

      // Pre-allocate flat accumulator arrays (reused across all pixels)
      const sums = new Float64Array(nPols);
      const counts = new Int32Array(nPols);
      // Samples that landed in a fetched chunk — chunks are prefetched from
      // center samples only, so a missing chunk here is "not fetched", not
      // "nodata", and must not count against validity.
      const present = new Int32Array(nPols);
      const activeComplexPols = requiredComplexPols.filter(c => complexPolMap[c]);
      const cRe = new Float64Array(activeComplexPols.length);
      const cIm = new Float64Array(activeComplexPols.length);
      const cCount = new Int32Array(activeComplexPols.length);

      for (let ty = 0; ty < tileSize; ty++) {
        for (let tx = 0; tx < tileSize; tx++) {
          // Reset accumulators (flat array fill — no object allocation)
          for (let pi = 0; pi < nPols; pi++) {
            sums[pi] = 0;
            counts[pi] = 0;
            present[pi] = 0;
          }
          cRe.fill(0);
          cIm.fill(0);
          cCount.fill(0);

          for (let sy = 0; sy < nSub; sy++) {
            const srcY = top + Math.floor(ty * stepY + (sy + 0.5) * stepY / nSub);
            if (srcY < 0 || srcY >= height) continue;
            const cr = Math.floor(srcY / chunkH);

            for (let sx = 0; sx < nSub; sx++) {
              const srcX = left + Math.floor(tx * stepX + (sx + 0.5) * stepX / nSub);
              if (srcX < 0 || srcX >= width) continue;
              const cc = Math.floor(srcX / chunkW);

              const chunkKey = `${cr},${cc}`;
              for (let pi = 0; pi < nPols; pi++) {
                const chunk = prefetched[requiredPols[pi]][chunkKey];
                if (!chunk) continue;
                present[pi]++;
                const v = samplePixel(chunk, srcY, srcX, cr, cc);
                if (v > 0) {
                  sums[pi] += v;
                  counts[pi]++;
                }
              }
              for (let ci = 0; ci < activeComplexPols.length; ci++) {
                const chunk = prefetched[activeComplexPols[ci]][chunkKey];
                if (!chunk) continue;
                const { re, im } = sampleComplexPixel(chunk, srcY, srcX, cr, cc);
                if (re !== 0 || im !== 0) {
                  cRe[ci] += re;
                  cIm[ci] += im;
                  cCount[ci]++;
                }
              }
            }
          }

          const pixIdx = ty * tileSize + tx;
          for (let pi = 0; pi < nPols; pi++) {
            // Majority rule over present-chunk samples: one valid sub-sample
            // must not light a whole zoomed-out pixel past the swath edge.
            bandArrays[requiredPols[pi]][pixIdx] =
              (counts[pi] > 0 && counts[pi] * 2 >= present[pi]) ? sums[pi] / counts[pi] : 0;
          }

          // Complex bands: mean of re and im over the same sub-samples as the
          // power bands. A decomposition mixes the two, and a single-sample
          // cross term against multilooked powers is not a valid covariance.
          if (hasComplexData) {
            for (let ci = 0; ci < activeComplexPols.length; ci++) {
              const cpol = activeComplexPols[ci];
              const n = cCount[ci];
              bandArrays[`${cpol}_re`][pixIdx] = n > 0 ? cRe[ci] / n : 0;
              bandArrays[`${cpol}_im`][pixIdx] = n > 0 ? cIm[ci] / n : 0;
            }
          }
        }
      }

      // Mask: nearest-neighbor from center pixel
      let maskData = null;
      if (maskDatasetId) {
        maskData = new Float32Array(tileSize * tileSize).fill(1);
        for (let ty = 0; ty < tileSize; ty++) {
          const centerSrcY = top + Math.floor((ty + 0.5) * stepY);
          if (centerSrcY < 0 || centerSrcY >= height) continue;
          const cr = Math.floor(centerSrcY / chunkH);
          for (let tx = 0; tx < tileSize; tx++) {
            const centerSrcX = left + Math.floor((tx + 0.5) * stepX);
            if (centerSrcX < 0 || centerSrcX >= width) continue;
            const cc = Math.floor(centerSrcX / chunkW);
            const mChunk = maskChunkCache.get(`${cr},${cc}`);
            if (mChunk) {
              const localY = centerSrcY - cr * chunkH;
              const localX = centerSrcX - cc * chunkW;
              const idx = localY * chunkW + localX;
              if (idx >= 0 && idx < mChunk.length) {
                maskData[ty * tileSize + tx] = mChunk[idx];
              }
            }
          }
        }
      }

      // Return raw band data — the composite formula and RGB conversion
      // are applied downstream by SARTileLayer + createRGBTexture
      const tile = {
        bands: bandArrays,
        width: tileSize,
        height: tileSize,
        compositeId,
      };
      if (maskData) tile.mask = maskData;

      // LRU cache eviction: remove oldest entries (from beginning of Map)
      if (!noCache) {
        if (tileCache.size >= MAX_TILE_CACHE) {
          const oldestKeys = Array.from(tileCache.keys()).slice(0, 25);
          oldestKeys.forEach(k => tileCache.delete(k));
        }
        tileCache.set(tileKey, tile);
      }

      // debugLog(`[NISAR Tile] Success: ${tileKey}, compositeId=${compositeId}`);

      return tile;

    } catch (error) {
      console.error(`[NISAR Tile] Failed: ${tileKey}`, error);
      return null;
    }
  }

  /**
   * Export stripe reader — reads source data in horizontal stripes and applies
   * exact ml×ml box-filter averaging for GeoTIFF export.
   *
   * Unlike getRGBTile (designed for display tiles), this function:
   * - Uses exact integer source coordinates (no floor/ceil quantization)
   * - Averages ALL ml×ml source pixels per output pixel (no sub-sampling)
   * - Returns raw Float32 band data (no RGB conversion or contrast scaling)
   *
   * @param {Object} params
   * @param {number} params.startRow - First output row in this stripe
   * @param {number} params.numRows - Number of output rows to produce
   * @param {number} params.ml - Multilook factor (integer)
   * @param {number} params.exportWidth - Output width in pixels
   * @returns {Promise<{bands: Object, width: number, height: number}>}
   */
  async function getExportStripe({ startRow, numRows, ml, exportWidth, startCol = 0, numCols }) {
    const outCols = numCols || exportWidth;
    // Debug: log export parameters
    if (startRow === 0) {
      debugLog(`[NISAR RGB Export] Starting export with:`, {
        sourceWidth: width,
        sourceHeight: height,
        chunkDims: [chunkH, chunkW],
        ml,
        exportWidth,
        startCol,
        outCols,
        requestedRows: numRows
      });
    }

    // Source region for this stripe
    const srcTop = startRow * ml;
    const srcBottom = Math.min((startRow + numRows) * ml, height);
    const srcLeft = startCol * ml;
    const srcRight = Math.min((startCol + outCols) * ml, width);

    // Pre-fetch only chunks covering the requested region (all bands)
    const minChunkRow = Math.floor(srcTop / chunkH);
    const maxChunkRow = Math.floor(Math.min(srcBottom - 1, height - 1) / chunkH);
    const minChunkCol = Math.floor(srcLeft / chunkW);
    const maxChunkCol = Math.floor(Math.min(srcRight - 1, width - 1) / chunkW);

    const fetches = [];
    for (let cr = minChunkRow; cr <= maxChunkRow; cr++) {
      for (let cc = minChunkCol; cc <= maxChunkCol; cc++) {
        for (const pol of requiredPols) {
          fetches.push(getCachedChunk(pol, cr, cc));
        }
        for (const cpol of requiredComplexPols) {
          if (complexPolMap[cpol]) {
            fetches.push(getCachedComplexChunk(cpol, cr, cc));
          }
        }
      }
    }
    await Promise.all(fetches);

    // Allocate output arrays
    const bandArrays = {};
    for (const pol of requiredPols) {
      bandArrays[pol] = new Float32Array(outCols * numRows);
    }
    // Complex bands for export
    for (const cpol of requiredComplexPols) {
      if (complexPolMap[cpol]) {
        bandArrays[`${cpol}_re`] = new Float32Array(outCols * numRows);
        bandArrays[`${cpol}_im`] = new Float32Array(outCols * numRows);
      }
    }

    // Exact box-filter averaging: each output pixel averages ALL ml×ml source pixels
    for (let oy = 0; oy < numRows; oy++) {
      for (let ox = 0; ox < outCols; ox++) {
        const sx0 = (startCol + ox) * ml;
        const sy0 = (startRow + oy) * ml;
        const sx1 = Math.min(sx0 + ml, width);
        const sy1 = Math.min(sy0 + ml, height);

        for (const pol of requiredPols) {
          let sum = 0;
          let count = 0;
          for (let sy = sy0; sy < sy1; sy++) {
            const cr = Math.floor(sy / chunkH);
            for (let sx = sx0; sx < sx1; sx++) {
              const cc = Math.floor(sx / chunkW);
              const v = samplePixel(
                chunkCaches[pol].get(`${cr},${cc}`),
                sy, sx, cr, cc
              );
              if (v > 0) {
                sum += v;
                count++;
              }
            }
          }
          bandArrays[pol][oy * outCols + ox] = count > 0 ? sum / count : NaN;
        }

        // Complex bands: average real and imaginary parts separately
        if (hasComplexData) {
          for (const cpol of requiredComplexPols) {
            if (!complexPolMap[cpol]) continue;
            let sumRe = 0, sumIm = 0, count = 0;
            for (let sy = sy0; sy < sy1; sy++) {
              const cr = Math.floor(sy / chunkH);
              for (let sx = sx0; sx < sx1; sx++) {
                const cc = Math.floor(sx / chunkW);
                const chunk = chunkCaches[cpol].get(`${cr},${cc}`);
                const { re, im } = sampleComplexPixel(chunk, sy, sx, cr, cc);
                if (re !== 0 || im !== 0) {
                  sumRe += re;
                  sumIm += im;
                  count++;
                }
              }
            }
            const pixIdx = oy * outCols + ox;
            bandArrays[`${cpol}_re`][pixIdx] = count > 0 ? sumRe / count : 0;
            bandArrays[`${cpol}_im`][pixIdx] = count > 0 ? sumIm / count : 0;
          }
        }
      }
    }

    return { bands: bandArrays, width: outCols, height: numRows };
  }

  // Build available datasets list
  const availableDatasets = Object.keys(polMap).map(pol => ({
    frequency: activeFreq,
    polarization: pol,
    band,
  }));

  // Read product identification metadata (fire in background, don't block tile serving)
  let identification = null;
  const identPromise = readProductIdentification(streamReader, paths, activeFreq, 'streaming')
    .then(id => { identification = id; })
    .catch(() => {});

  /**
   * Read pixel values for all polarization bands at (row, col).
   * Returns an object like {HHHH: value, HVHV: value, ...}.
   * Pass windowSize (odd int) to average a windowSize×windowSize area.
   */
  async function getPixelValue(row, col, windowSize = 1) {
    if (row < 0 || row >= height || col < 0 || col >= width) return null;
    const result = {};

    const half = Math.floor(windowSize / 2);
    const r0 = Math.max(0, row - half);
    const r1 = Math.min(height, row + half + 1);
    const c0 = Math.max(0, col - half);
    const c1 = Math.min(width, col + half + 1);

    // Pre-fetch chunks for all pols
    const neededChunks = new Set();
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        neededChunks.add(`${Math.floor(r / chunkH)},${Math.floor(c / chunkW)}`);
      }
    }
    const fetches = [];
    for (const k of neededChunks) {
      const [cr, cc] = k.split(',').map(Number);
      for (const pol of requiredPols) {
        fetches.push(getCachedChunk(pol, cr, cc));
      }
    }
    await Promise.all(fetches);

    for (const pol of requiredPols) {
      let sum = 0, count = 0;
      for (let r = r0; r < r1; r++) {
        const cr = Math.floor(r / chunkH);
        for (let c = c0; c < c1; c++) {
          const cc = Math.floor(c / chunkW);
          const cache = chunkCaches[pol];
          const chunk = cache?.get(`${cr},${cc}`);
          if (!chunk) continue;
          const idx = (r - cr * chunkH) * chunkW + (c - cc * chunkW);
          if (idx < 0 || idx >= chunk.length) continue;
          const v = chunk[idx];
          if (!isNaN(v) && v > 0) { sum += v; count++; }
        }
      }
      result[pol] = count > 0 ? sum / count : NaN;
    }
    return result;
  }

  /**
   * Prefetch a sparse grid of overview chunks for all bands.
   * Warms the cache so the first full-extent render is fast.
   */
  async function prefetchOverviewChunks() {
    const nChunkRows = Math.ceil(height / chunkH);
    const nChunkCols = Math.ceil(width / chunkW);
    // 8×8 grid (same as single-band prefetch) — enough for initial overview
    const COARSE_MAX = 8;
    const strideR = Math.max(1, Math.ceil(nChunkRows / COARSE_MAX));
    const strideC = Math.max(1, Math.ceil(nChunkCols / COARSE_MAX));

    const coords = [];
    for (let cr = 0; cr < nChunkRows; cr += strideR) {
      for (let cc = 0; cc < nChunkCols; cc += strideC) {
        coords.push([cr, cc]);
      }
    }

    debugLog(`[NISAR RGB] Prefetching ${coords.length} overview chunks × ${requiredPols.length} bands (${nChunkRows}×${nChunkCols} grid, stride ${strideR}×${strideC})...`);

    // Batch-read per polarization (coalesced range reads — far fewer HTTP requests)
    const batchTasks = [];
    for (const pol of requiredPols) {
      const dsId = polMap[pol];
      if (!dsId) continue;
      // Filter out chunks already in cache
      const uncached = coords.filter(([cr, cc]) => !chunkCaches[pol].has(`${cr},${cc}`));
      if (uncached.length === 0) continue;

      if (streamReader.readChunksBatch) {
        batchTasks.push(
          streamReader.readChunksBatch(dsId, uncached).then(batchMap => {
            for (const [key, data] of batchMap) {
              const result = data?.data || data;
              const cache = chunkCaches[pol];
              if (cache.size >= MAX_CHUNK_CACHE_PER_BAND) {
                const keys = Array.from(cache.keys()).slice(0, 50);
                keys.forEach(k => cache.delete(k));
              }
              cache.set(key, result);
            }
          })
        );
      } else {
        // Fallback: individual reads
        for (const [cr, cc] of uncached) {
          batchTasks.push(getCachedChunk(pol, cr, cc));
        }
      }
    }

    await Promise.all(batchTasks);
    const totalCached = requiredPols.reduce((sum, pol) => sum + chunkCaches[pol].size, 0);
    debugLog(`[NISAR RGB] Overview prefetch complete (${totalCached} chunks cached across ${requiredPols.length} bands)`);
  }

  // Wait for identification to resolve (should be done by now)
  await identPromise;

  // ── Per-band stats from center chunk (instant initial contrast) ──
  // Read one chunk per required polarization band from the image center.
  // This gives mean/stddev for each RGB channel so the UI can render with
  // sensible contrast immediately, without waiting for a full histogram pass.
  const bandStats = {};
  const midRow = Math.floor(height / chunkH / 2);
  const midCol = Math.floor(width / chunkW / 2);
  try {
    const chunkPromises = requiredPols.map(pol => getCachedChunk(pol, midRow, midCol));
    const chunks = await Promise.all(chunkPromises);
    for (let i = 0; i < requiredPols.length; i++) {
      const pol = requiredPols[i];
      const chunk = chunks[i];
      if (!chunk) continue;
      let sum = 0, sumSq = 0, count = 0;
      for (let j = 0; j < chunk.length; j++) {
        const v = chunk[j];
        if (isNaN(v) || v <= 0) continue;
        sum += v;
        sumSq += v * v;
        count++;
      }
      if (count > 0) {
        bandStats[pol] = {
          mean_value: sum / count,
          sample_stddev: Math.sqrt(sumSq / count - (sum / count) ** 2),
          count,
        };
      }
    }
    debugLog(`[NISAR Loader] RGB per-band stats from center chunk:`,
      Object.entries(bandStats).map(([p, s]) => `${p}: mean=${s.mean_value.toExponential(2)}, std=${s.sample_stddev.toExponential(2)}`).join(', '));
  } catch (e) {
    console.warn('[NISAR Loader] Could not compute per-band stats:', e.message);
  }

  const result = {
    getRGBTile,
    getExportStripe,
    getPixelValue,
    prefetchOverviewChunks,
    bounds,
    worldBounds,
    crs,
    width,
    height,
    pixelSpacing: { x: Math.abs(pixelSizeX), y: Math.abs(pixelSizeY) },
    requiredPols,
    requiredComplexPols: Object.keys(complexPolMap),
    composite: compositeId,
    band,
    identification,
    availableDatasets,
    bandStats,
    hasMask: maskDatasetId != null,
    mode: 'streaming',
    _streaming: true,
    _h5chunk: streamReader,
    _chunkCaches: chunkCaches,
    frequency: activeFreq,
  };

  // Overview tiles from the other (coarser) frequency when it carries every
  // band this composite needs. Complex terms stay on this grid.
  const rgbCoarseFreq = allowOverview && !hasComplexData && missingPols.length === 0
    ? coarseFrequencyFor(h5Datasets, frequencies, activeFreq, requiredPols) : null;
  if (rgbCoarseFreq) {
    attachCoarseOverview(result, ['getRGBTile'], () => loadNISARRGBComposite(fileOrUrl, {
      frequency: rgbCoarseFreq, compositeId, requiredPols, requiredComplexPols: [],
      _streamReader: streamReader, fetchHeaders, overview: false,
    }));
  }

  debugLog('[NISAR Loader] RGB composite loaded:', {
    width, height, bounds, worldBounds, crs, compositeId,
    mappedPols: Object.keys(polMap),
    complexPols: Object.keys(complexPolMap),
    hasMask: maskDatasetId != null,
  });

  // Eagerly index mask B-tree so first tile fetch is fast
  if (maskDatasetId) {
    streamReader._ensureChunkIndex(maskDatasetId).catch(() => {});
  }

  return result;
}

/**
 * Load a NISAR GCOV file as a single-band scalar index (e.g. RVI).
 *
 * Reuses loadNISARRGBComposite's multi-band read/cache/batch machinery to
 * fetch the required power bands, then collapses each tile / export stripe to
 * ONE derived band via the index formula. The returned object matches the
 * single-band loader contract: getTile → {bands: {[indexId]: Float32Array}}.
 *
 * The index renders through the single-band colormap path (NOT dB-scaled).
 *
 * @param {File|string} fileOrUrl
 * @param {Object} options
 * @param {string} options.frequency - 'A' or 'B' (default: 'A')
 * @param {string} options.indexId   - Key in SAR_INDICES (e.g. 'rvi')
 * @param {string} options.form      - Index form ('quad' | 'dual' | 'dual-v')
 * @returns {Promise<Object>} single-band-compatible loader result
 */
export async function loadNISARIndex(fileOrUrl, options = {}) {
  const {
    frequency = 'A',
    indexId = 'rvi',
    form = 'dual',
    _streamReader = null,
    _chunkCaches = null,
    fetchHeaders,
  } = options;

  const index = SAR_INDICES[indexId];
  if (!index) throw new Error(`Unknown index: ${indexId}`);

  const requiredPols = index.requiredPols
    ? index.requiredPols(form)
    : rviRequiredPols(form);
  const bandName = indexId.toUpperCase();

  debugLog(`[NISAR Loader] Loading index ${indexId} (form=${form}, pols=${requiredPols.join(', ')})`);

  // Reuse the composite loader to read the underlying power bands.
  const base = await loadNISARRGBComposite(fileOrUrl, {
    frequency,
    compositeId: `__index_${indexId}__`,
    requiredPols,
    requiredComplexPols: [],
    _streamReader,
    _chunkCaches,
    fetchHeaders,
  });

  const compute = index.compute || computeRVI;

  // Collapse a raw multi-band tile to one derived band. The single-band
  // render path (SARTileLayer) keys off tileData.data (a flat Float32Array),
  // so return `data`, not `bands`.
  async function getTile(args) {
    const tile = await base.getRGBTile(args);
    if (!tile) return null;
    const values = compute(tile.bands, form);
    const out = { data: values, width: tile.width, height: tile.height };
    if (tile.mask) out.mask = tile.mask;
    return out;
  }

  async function getExportStripe(args) {
    const stripe = await base.getExportStripe(args);
    const values = compute(stripe.bands, form);
    return { bands: { [bandName]: values }, width: stripe.width, height: stripe.height };
  }

  return {
    ...base,
    getTile,
    getRGBTile: undefined,
    getExportStripe,
    polarization: bandName,
    requiredPols: [bandName],
    _indexPols: requiredPols,
    indexId,
    indexForm: form,
    isIndex: true,
    // Index range/scale hints for the app to auto-apply render settings.
    indexRange: index.range || [0, 1],
    indexColormap: index.defaultColormap || 'viridis',
    indexUseDecibels: index.useDecibels === true,
    composite: undefined,
  };
}

/**
 * Classify h5chunk datasets into covariance term → dataset ID mapping.
 *
 * Uses a three-tier strategy:
 *
 * 1. **Spec paths** (§5.3): Match dataset path tails against the known
 *    covariance term names (HHHH, HVHV, VHVH, VVVV, etc.).
 *    This is authoritative when h5chunk resolves group paths.
 *
 * 2. **Metadata datasets**: Read `listOfCovarianceTerms` or
 *    `listOfPolarizations` from h5chunk if available, then
 *    match term names to datasets by path or by shape ordering.
 *
 * 3. **Power-level heuristic** (last resort): Sample center chunk from
 *    each dataset and sort by backscatter power. Co-pol > cross-pol.
 *
 * @param {H5Chunk} streamReader
 * @param {Array} datasets — Matching 2D datasets from h5chunk
 * @param {Object} [paths] — from nisarPaths() (optional, for metadata reads)
 * @param {string} [freq='A'] — frequency to check for metadata datasets
 * @returns {Object} Map of covariance term name → dataset ID
 */
async function classifyDatasets(streamReader, datasets, paths = null, freq = 'A') {
  const polMap = {};

  if (datasets.length === 0) return polMap;

  // ── Strategy 1: Match from HDF5 path tail, preferring active frequency ──
  // NISAR paths: /science/{band}/GCOV/grids/frequency{f}/{term}
  let matchedFromPath = 0;
  const freqTag = `frequency${freq}`;

  for (const ds of datasets) {
    if (ds.path) {
      const tail = ds.path.split('/').pop();
      if (COV_TERM_SET.has(tail)) {
        const isActiveFreq = ds.path.includes(freqTag);
        // Only overwrite if we don't have this term yet OR the new match
        // belongs to the active frequency (and the existing one doesn't)
        if (!polMap[tail] || (isActiveFreq && !polMap[`_freq_${tail}`])) {
          polMap[tail] = ds.id;
          if (isActiveFreq) polMap[`_freq_${tail}`] = true;
          matchedFromPath++;
          debugLog(`[NISAR Loader] Matched ${tail} → ${ds.id} (path: ${ds.path})`);
        }
      }
    }
  }

  // Clean up internal frequency tracking keys
  for (const key of Object.keys(polMap)) {
    if (key.startsWith('_freq_')) delete polMap[key];
  }

  if (matchedFromPath > 0) {
    debugLog(`[NISAR Loader] Identified ${matchedFromPath} terms from HDF5 paths`);
    return polMap;
  }

  // ── Strategy 2: Read metadata datasets ──
  if (paths) {
    const terms = await detectCovarianceTerms(streamReader, streamReader.getDatasets(), paths, freq);
    if (terms.length > 0 && terms.length <= datasets.length) {
      // Match terms to datasets in order (spec says datasets appear
      // in the same order as listOfCovarianceTerms)
      for (let i = 0; i < terms.length && i < datasets.length; i++) {
        polMap[terms[i]] = datasets[i].id;
        debugLog(`[NISAR Loader] Matched ${terms[i]} → ${datasets[i].id} (metadata ordering)`);
      }
      if (Object.keys(polMap).length > 0) {
        debugLog(`[NISAR Loader] Identified ${Object.keys(polMap).length} terms from metadata ordering`);
        return polMap;
      }
    }
  }

  // ── Strategy 3: Power-level heuristic (last resort) ──
  console.warn('[NISAR Loader] Falling back to power-level classification');

  const means = [];
  for (const ds of datasets) {
    const [h, w] = ds.shape;
    const chunkH = ds.chunkDims?.[0] || 512;
    const chunkW = ds.chunkDims?.[1] || 512;
    const midRow = Math.floor(h / chunkH / 2);
    const midCol = Math.floor(w / chunkW / 2);

    let mean = 0;
    try {
      const chunk = await streamReader.readChunk(ds.id, midRow, midCol);
      if (chunk) {
        let sum = 0, count = 0;
        for (let i = 0; i < chunk.length; i++) {
          const v = chunk[i];
          if (!isNaN(v) && v > 0) { sum += v; count++; }
        }
        mean = count > 0 ? sum / count : 0;
      }
    } catch (e) { /* skip */ }

    means.push({ id: ds.id, mean, meanDb: mean > 0 ? toDb(mean, 0) : -999 });
  }

  means.sort((a, b) => b.mean - a.mean);

  debugLog('[NISAR Loader] Dataset power levels (heuristic):');
  means.forEach((m, i) => {
    debugLog(`[NISAR Loader]   ${i}: ${m.id} mean=${m.mean.toExponential(3)} (${m.meanDb.toFixed(1)} dB)`);
  });

  // Last-resort guess. Power ordering separates co-pol from cross-pol
  // (typically 6-12 dB apart) but CANNOT distinguish HH from VV — that
  // ordering is scene-dependent (VV > HH over most vegetation and bare soil
  // at L-band; HH > VV over sea ice). The HH/VV labels below are unverified.
  if (means.length >= 4) {
    polMap['HHHH'] = means[0].id;
    polMap['VVVV'] = means[1].id;
    polMap['HVHV'] = means[2].id;
    polMap['VHVH'] = means[3].id;
  } else if (means.length === 3) {
    polMap['HHHH'] = means[0].id;
    polMap['VVVV'] = means[1].id;
    polMap['HVHV'] = means[2].id;
  } else if (means.length === 2) {
    const dbDiff = means[0].meanDb - means[1].meanDb;
    // Stronger signal is co-pol (cross-pol runs 6-12 dB below co-pol)
    polMap['HHHH'] = means[0].id;
    // Gap > 6 dB → cross-pol. Smaller gaps are within the normal HH/VV
    // spread for many surfaces, so assume a second co-pol instead.
    polMap[dbDiff > 6 ? 'HVHV' : 'VVVV'] = means[1].id;
  } else if (means.length === 1) {
    polMap['HHHH'] = means[0].id;
  }

  return polMap;
}

// ─── URL-based Remote Loading ────────────────────────────────────────────

/**
 * List NISAR datasets from a remote URL (HTTP Range-request streaming).
 * Same as listNISARDatasets but works with a URL instead of a File.
 *
 * @param {string} url — HTTPS URL to a NISAR HDF5 file
 * @returns {Promise<Array<{frequency: string, polarization: string, band: string}>>}
 */
export async function listNISARDatasetsFromUrl(url, { useTransferAcceleration = false, cloudfrontDomain, fetchHeaders, signal } = {}) {
  const resolvedUrl = normalizeS3Url(url, { useTransferAcceleration, cloudfrontDomain });
  debugLog(`[NISAR Loader] Listing datasets from URL: ${resolvedUrl}`);
  throwIfAborted(signal);

  try {
    const streamReader = await openH5ChunkUrl(resolvedUrl, null, { fetchHeaders }); // Use lazy tree-walking
    // W030: metadata streaming is a load too — a mis-pasted 1 GB URL should be
    // stoppable before the user has committed to loading a band.
    streamReader.setLoadSignal?.(signal || null);
    throwIfAborted(signal);
    const h5Datasets = streamReader.getDatasets();

    debugLog(`[h5chunk] Found ${h5Datasets.length} datasets from URL`);
    h5Datasets.forEach(d => {
      debugLog(`[h5chunk]   - ${d.path || d.id}: ${d.shape?.join('x')} ${d.dtype}, ${d.numChunks} chunks`);
    });

    const band = detectBand(h5Datasets);
    const paths = nisarPaths(band, 'GCOV');
    const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);

    const datasets = [];
    for (const freq of frequencies) {
      const terms = await detectCovarianceTerms(streamReader, h5Datasets, paths, freq);
      for (const term of terms) {
        // Extract stats from HDF5 dataset attributes (mean_value, sample_stddev)
        const dsPath = paths.dataset(freq, term);
        const dsId = streamReader.findDatasetByPath(dsPath);
        const attrs = dsId != null ? (streamReader.getDatasetAttributes?.(dsId) || {}) : {};
        const stats = (attrs.mean_value != null && attrs.sample_stddev != null)
          ? { mean_value: attrs.mean_value, sample_stddev: attrs.sample_stddev }
          : null;
        datasets.push({ frequency: freq, polarization: term, band, stats });
      }
    }

    debugLog(`[NISAR Loader] Detected ${datasets.length} datasets from URL (${band}, freq ${frequencies.join('+')})`);
    // Return the streamReader so loadNISARGCOVFromUrl can reuse it (avoid re-downloading metadata)
    return { datasets, _streamReader: streamReader };
  } catch (e) {
    // A cancellation is not a failure: re-throw it unchanged so callers can
    // still recognise it by `name`. Wrapping it in a plain Error dropped that
    // name, so the UI reported a user-initiated (or superseded) load as
    // "Failed to read remote NISAR file: Load cancelled".
    if (e?.name === 'AbortError') throw e;
    console.error('[NISAR Loader] URL streaming failed:', e);
    throw new Error(`Failed to read remote NISAR file: ${e.message}`);
  }
}


/**
 * Load a NISAR GCOV dataset from a remote URL via h5chunk streaming.
 *
 * @param {string} url — HTTPS URL to a NISAR HDF5 file
 * @param {Object} options
 * @param {string} [options.frequency='A']
 * @param {string} [options.polarization='HHHH']
 * @returns {Promise<Object>} Same format as loadNISARGCOV
 */
export async function loadNISARGCOVFromUrl(url, options = {}) {
  const {
    frequency = 'A',
    polarization = 'HHHH',
    _streamReader: existingReader = null,
    useTransferAcceleration = false,
    cloudfrontDomain,
    fetchHeaders,
    // W016 deep-link spatial subset: [west, south, east, north] in EPSG:4326.
    // (WGS84 because the file CRS isn't known until this loader reads the
    // projection dataset — the bbox is reprojected internally.) Scopes
    // prefetchOverviewChunks and Phase-2 refinement to the intersecting
    // chunk range; getTile itself stays viewport-driven so panning out of
    // the region still loads lazily.
    scopeBbox = null,
    // Fallback EPSG for granules whose projection dataset the streaming reader
    // cannot resolve. Without it those files silently report EPSG:4326 over a
    // UTM grid, and every geographic ROI then misses the scene.
    assumeEpsg = null,
    // W030: onProgress(pct, detail) — same convention as COG/TIF/NITF. Stays
    // live through prefetchOverviewChunks(), which is where the bytes are.
    onProgress,
    // W030: load-scoped user-cancel signal (never the per-tile signal, W003).
    signal,
    // false for the inner overview loader (it must not look for its own).
    overview: allowOverview = true,
  } = options;

  const progress = createLoadProgress(onProgress);
  throwIfAborted(signal);
  progress.setPhase('opening');

  // Normalize S3 URIs and optionally apply Transfer Acceleration / CloudFront
  const resolvedUrl = normalizeS3Url(url, { useTransferAcceleration, cloudfrontDomain });

  debugLog(`[NISAR Loader] Loading from URL: ${resolvedUrl}${resolvedUrl !== url ? ` (original: ${url})` : ''}`);
  debugLog(`[NISAR Loader] Dataset: frequency${frequency}/${polarization}`);

  // Reuse reader from listNISARDatasetsFromUrl if available (avoids re-downloading metadata)
  const streamReader = existingReader || await openH5ChunkUrl(resolvedUrl, null, { fetchHeaders }); // Use lazy tree-walking
  streamReader.setLoadSignal?.(signal || null);
  throwIfAborted(signal);
  progress.setPhase('metadata');
  const h5Datasets = streamReader.getDatasets();

  debugLog(`[NISAR Loader] h5chunk discovered ${h5Datasets.length} datasets from URL`);

  const band = detectBand(h5Datasets);
  const paths = nisarPaths(band, 'GCOV');
  const frequencies = await detectFrequencies(streamReader, h5Datasets, paths);
  const activeFreq = frequencies.includes(frequency) ? frequency : frequencies[0];

  // Find the requested dataset
  let selectedDataset = null;
  let selectedDatasetId = null;

  const targetPath = paths.dataset(activeFreq, polarization);
  selectedDatasetId = streamReader.findDatasetByPath(targetPath);
  if (selectedDatasetId != null) {
    const ds = h5Datasets.find(d => d.id === selectedDatasetId);
    if (ds && ds.shape?.length === 2) {
      selectedDataset = ds;
    }
  }

  // Strategy 2: Match by path tail, preferring the correct frequency
  if (!selectedDataset) {
    let fallback = null;
    for (const ds of h5Datasets) {
      if (ds.shape?.length === 2 && ds.path) {
        const tail = ds.path.split('/').pop();
        if (tail === polarization) {
          if (ds.path.includes(`frequency${activeFreq}`)) {
            selectedDataset = ds;
            selectedDatasetId = ds.id;
            debugLog(`[NISAR Loader] URL: Matched ${polarization} by path tail (freq ${activeFreq}): ${ds.path}`);
            break;
          } else if (!fallback) {
            fallback = ds;
          }
        }
      }
    }
    if (!selectedDataset && fallback) {
      selectedDataset = fallback;
      selectedDatasetId = fallback.id;
      console.warn(`[NISAR Loader] URL: Using fallback frequency for ${polarization}: ${fallback.path}`);
    }
  }

  if (!selectedDataset) {
    throw new Error(`Dataset frequency${activeFreq}/${polarization} not found in remote file`);
  }

  const [height, width] = selectedDataset.shape;
  debugLog(`[NISAR Loader] Selected: ${selectedDataset.path || selectedDatasetId} [${height}×${width}]`);

  // Read coordinate arrays and projection in parallel
  const xId = streamReader.findDatasetByPath(paths.xCoordinates(activeFreq));
  const yId = streamReader.findDatasetByPath(paths.yCoordinates(activeFreq));
  const projId = streamReader.findDatasetByPath(paths.projection(activeFreq));

  // Fire all coordinate/projection reads concurrently
  const [xCoords, yCoords, epsgCode] = await Promise.all([
    // X coordinates: try full array, fallback to endpoints (first + last value)
    (async () => {
      if (xId == null) return null;
      try {
        const full = await streamReader.readSmallDataset(xId);
        if (full?.data) return full.data;
      } catch { /* ignore */ }
      try {
        const ep = await streamReader.readDatasetEndpoints(xId);
        if (ep) return new Float64Array([ep.first, ep.last]);
      } catch { /* ignore */ }
      return null;
    })(),
    // Y coordinates: same fallback chain
    (async () => {
      if (yId == null) return null;
      try {
        const full = await streamReader.readSmallDataset(yId);
        if (full?.data) return full.data;
      } catch { /* ignore */ }
      try {
        const ep = await streamReader.readDatasetEndpoints(yId);
        if (ep) return new Float64Array([ep.first, ep.last]);
      } catch { /* ignore */ }
      return null;
    })(),
    // Projection EPSG code
    (async () => {
      if (projId == null) return null;
      try {
        const projResult = await streamReader.readSmallDataset(projId);
        if (projResult?.data?.[0] > 1000) return projResult.data[0];
      } catch { /* ignore */ }
      return null;
    })(),
  ]);

  // Compute bounds
  let bounds, worldBounds;
  let resolvedEpsg = epsgCode;

  if (xCoords && yCoords) {
    const minX = Math.min(xCoords[0], xCoords[xCoords.length - 1]);
    const maxX = Math.max(xCoords[0], xCoords[xCoords.length - 1]);
    const minY = Math.min(yCoords[0], yCoords[yCoords.length - 1]);
    const maxY = Math.max(yCoords[0], yCoords[yCoords.length - 1]);
    bounds = [minX, minY, maxX, maxY];
    worldBounds = bounds;
  } else {
    bounds = [0, 0, width, height];
    worldBounds = bounds;
  }

  // The projection dataset is not always resolvable over the streaming reader
  // (findDatasetByPath returns null on some PROVISIONAL GCOV granules), and
  // defaulting straight to EPSG:4326 silently mislabels a UTM grid — bounds in
  // metres then get compared against degrees, so wktToROI finds no overlap and
  // callers see "ROI does not intersect file" for a scene that plainly covers
  // the AOI. Infer the zone from the identification metadata instead, matching
  // the local-file path's behaviour.
  // Projected coordinates are metres, so |x| > 180 means the grid cannot be
  // geographic no matter what the projection dataset did or didn't say.
  if (!resolvedEpsg && bounds && Math.abs(bounds[0]) > 180) {
    // The granule id carries the UTM zone only implicitly, and identification
    // metadata is not read yet at this point, so take the zone from the caller
    // when it can supply one (assumeEpsg) rather than guessing wrong.
    if (assumeEpsg) {
      resolvedEpsg = assumeEpsg;
      debugLog(`[NISAR Loader] URL: projection dataset unreadable; using caller-supplied EPSG:${resolvedEpsg}`);
    }
  }
  const crs = resolvedEpsg ? `EPSG:${resolvedEpsg}` : 'EPSG:4326';
  if (!resolvedEpsg) {
    console.warn('[NISAR Loader] URL: no projection resolved, using EPSG:4326 fallback');
  }

  // Chunk dimensions for per-chunk streaming access
  const chunkH = selectedDataset.chunkDims?.[0] || 512;
  const chunkW = selectedDataset.chunkDims?.[1] || 512;

  // ── W016: deep-link spatial scope → chunk-grid range ──
  // Resolved once here (bounds + CRS are now known); null means full-scene.
  let scopeChunkRange = null;
  if (scopeBbox) {
    try {
      scopeChunkRange = scopeBboxToChunkRange(scopeBbox, {
        worldBounds, width, height, chunkH, chunkW,
        xCoords: xCoords || null, yCoords: yCoords || null, crs,
      });
      if (scopeChunkRange) {
        const { startCR, endCR, startCC, endCC } = scopeChunkRange;
        debugLog(`[NISAR Loader] Scope bbox → chunk range rows ${startCR}–${endCR}, cols ${startCC}–${endCC} `
          + `(${(endCR - startCR + 1) * (endCC - startCC + 1)} of ${Math.ceil(height / chunkH) * Math.ceil(width / chunkW)} chunks)`);
      } else {
        console.warn('[NISAR Loader] scopeBbox does not intersect the scene — falling back to full-scene loading');
      }
    } catch (e) {
      console.warn('[NISAR Loader] scopeBbox ignored:', e.message);
      scopeChunkRange = null;
    }
  }

  // ── Mask dataset (NISAR spec §4.3.3) ──
  let maskDatasetId = null;
  try {
    const maskId = streamReader.findDatasetByPath(paths.mask(activeFreq));
    if (maskId != null) {
      const maskDs = h5Datasets.find(d => d.id === maskId);
      if (maskDs?.shape?.length === 2) {
        maskDatasetId = maskId;
        debugLog(`[NISAR Loader] URL: Mask dataset found: ${maskDs.path} [${maskDs.shape.join(', ')}]`);
      }
    }
  } catch { /* ignore */ }

  // Per-chunk cache for streaming (keyed by "cr,cc")
  // L1: in-memory Map (fast, volatile)
  // L2: persistent IndexedDB, ~200 MB LRU (survives reload — W009)
  // L3: HTTP Range fetch via h5chunk
  // URL sources only: local File loaders never construct a persistent cache.
  const chunkCache = new Map();
  const MAX_CHUNK_CACHE = 1000;
  const maskChunkCache = new Map();
  const persistentCache = resolvedUrl
    ? createPersistentChunkCache(resolvedUrl, selectedDataset.path || String(selectedDatasetId))
    : null;

  /** Insert a chunk into the in-memory L1 Map only. */
  function cacheChunkL1(key, result) {
    if (chunkCache.size >= MAX_CHUNK_CACHE) {
      chunkCache.delete(chunkCache.keys().next().value);
    }
    chunkCache.set(key, result);
  }

  /** Insert a chunk into L1 (Map) and L2 (IndexedDB, fire-and-forget). */
  function cacheChunk(key, result) {
    cacheChunkL1(key, result);
    if (persistentCache && result) {
      const [cr, cc] = key.split(',').map(Number);
      // Fire-and-forget: never blocks the read path (put never rejects).
      persistentCache.put(cr, cc, result).catch(() => {});
    }
  }

  async function getStreamChunk(cr, cc) {
    const key = `${cr},${cc}`;
    // L1: in-memory
    if (chunkCache.has(key)) return chunkCache.get(key);
    // L2: persistent cache (survives page reload) — L1-only insert to avoid
    // rewriting the buffer back into IndexedDB (get() already bumps the LRU).
    if (persistentCache) {
      const cached = await persistentCache.get(cr, cc);
      if (cached) {
        cacheChunkL1(key, cached);
        return cached;
      }
    }
    try {
      const data = await streamReader.readChunk(selectedDatasetId, cr, cc);
      const result = data?.data || data;
      cacheChunk(key, result);
      return result;
    } catch {
      return null;
    }
  }

  /**
   * Batch-read data chunks through the layered cache (W009):
   * for each coord not in L1, try L2 (IndexedDB) first; only the remaining
   * misses go to streamReader.readChunksBatch (coalesced HTTP Range reads).
   * Handles all cache insertion internally. Returns Map<"cr,cc", chunk|null>.
   *
   * In-flight dedup: concurrent callers (viewport tiles + prefetch + ladder
   * refinements all fire at load) compute their miss lists before each
   * other's fetches land — without dedup the same chunks download N times.
   */
  const _inflightChunks = new Map(); // "cr,cc" → Promise<chunk|null>
  async function readDataChunksBatch(coords, batchOpts = {}) {
    const results = new Map();
    const waits = [];
    const mine = [];
    for (const [cr, cc] of coords) {
      const key = `${cr},${cc}`;
      const inflight = _inflightChunks.get(key);
      if (inflight) {
        waits.push(inflight.then(v => { results.set(key, v); }));
      } else {
        mine.push([cr, cc]);
      }
    }

    if (mine.length > 0) {
      const batchPromise = (async () => {
        const out = new Map();
        let missing = mine;
        if (persistentCache) {
          missing = [];
          await Promise.all(mine.map(async ([cr, cc]) => {
            const cached = await persistentCache.get(cr, cc);
            if (cached) {
              const key = `${cr},${cc}`;
              cacheChunkL1(key, cached);
              out.set(key, cached);
              // W030: an L2 (IndexedDB) hit never reaches readChunksBatch, so
              // it is invisible to the reader's progress sink. Count it here,
              // flagged, so a warm reload reads as "cached" rather than as a
              // network fetch that never happened.
              if (batchOpts.onCachedChunk) batchOpts.onCachedChunk();
            } else {
              missing.push([cr, cc]);
            }
          }));
        }
        if (missing.length > 0) {
          const batchMap = await streamReader.readChunksBatch(selectedDatasetId, missing, batchOpts);
          for (const [key, data] of batchMap) {
            const result = data?.data || data;
            cacheChunk(key, result);
            out.set(key, result);
          }
        }
        return out;
      })();

      for (const [cr, cc] of mine) {
        const key = `${cr},${cc}`;
        const p = batchPromise.then(m => m.get(key) ?? null, () => null);
        _inflightChunks.set(key, p);
        p.then(() => _inflightChunks.delete(key), () => _inflightChunks.delete(key));
      }

      const m = await batchPromise;
      for (const [k, v] of m) results.set(k, v);
    }

    await Promise.all(waits);
    return results;
  }

  async function getStreamMaskChunk(cr, cc) {
    if (!maskDatasetId) return null;
    const key = `${cr},${cc}`;
    if (maskChunkCache.has(key)) return maskChunkCache.get(key);
    try {
      const data = await streamReader.readChunk(maskDatasetId, cr, cc);
      const result = data?.data || data;
      if (maskChunkCache.size >= MAX_CHUNK_CACHE) {
        const first = maskChunkCache.keys().next().value;
        maskChunkCache.delete(first);
      }
      maskChunkCache.set(key, result);
      return result;
    } catch {
      return null;
    }
  }

  // Progressive refinement: coarse tiles are shown first, refined tiles replace them
  const refinedTiles = new Map();
  let _onRefine = null;

  // ── Foreground priority gate ──
  // Phase 2 refinement defers until no foreground tile requests are in-flight.
  // This prevents background chunk fetches from saturating S3 bandwidth.
  let _pendingForeground = 0;
  const _foregroundWaiters = [];
  let _refinementEnabled = true;
  const _pendingRefinements = [];
  let _refinementGeneration = 0; // incremented on each foreground enter to abort stale refinements

  function _waitForIdle() {
    if (_pendingForeground === 0) return Promise.resolve();
    return new Promise(resolve => _foregroundWaiters.push(resolve));
  }
  function _enterForeground() {
    _pendingForeground++;
    _refinementGeneration++; // signal any pending refinements to abort
  }
  function _leaveForeground() {
    _pendingForeground--;
    if (_pendingForeground === 0) {
      const waiters = _foregroundWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  // ── Byte-budgeted overview ladder ──
  // Overview mosaics climb a ladder of chunk-grid sampling densities
  // (2×2 → 4×4 → 8×8) instead of fetching the full 8×8 grid before first
  // paint. The entry level is the densest whose UNCACHED chunks fit
  // OVERVIEW_ENTRY_BUDGET bytes, so first pixels arrive in seconds even for
  // pyramid-less 35k×35k frequency-A grids (~7 MB/chunk). Later levels
  // render via the refinement path (refinedTiles + onRefine).
  const OVERVIEW_LADDER = [2, 4, 8];
  // Per-tile cap on first-paint bytes. deck.gl splits the viewport into
  // several tiles, each of which runs this ladder — so both entry and climb
  // draw from ONE loader-wide pool (_overviewSpent), or N tiles would each
  // spend the budget independently and re-flood the link.
  const OVERVIEW_ENTRY_BUDGET = 24 * 1024 * 1024;
  // First-paint pool shared by ALL entry-level fetches (prefetch + every
  // viewport tile). deck.gl splits the overview into ~4-8 tiles; without a
  // shared entry pool each one enters at its per-tile cap and first paint
  // costs 6× the intended bytes. Tiles that arrive after the pool drains
  // enter at the 2×2 floor (a few MB) and sharpen via refinement.
  const OVERVIEW_ENTRY_POOL = 48 * 1024 * 1024;
  let _entrySpent = 0;
  const OVERVIEW_GLOBAL_BUDGET = 384 * 1024 * 1024;
  let _overviewSpent = 0;
  let _avgChunkBytesCache = 0;

  function _avgChunkBytes() {
    if (_avgChunkBytesCache) return _avgChunkBytesCache;
    const ds = streamReader.datasets?.get?.(selectedDatasetId);
    if (ds?.chunks?.size) {
      // Spread the sample across the WHOLE index: SAR frames are rotated
      // rectangles, so the first entries are nodata corners that compress
      // ~100× smaller than interior chunks and wreck a head-of-list average.
      const total = ds.chunks.size;
      const stride = Math.max(1, Math.floor(total / 256));
      let sum = 0, n = 0, i = 0;
      for (const info of ds.chunks.values()) {
        if (i++ % stride === 0) { sum += info.size; n++; }
      }
      _avgChunkBytesCache = sum / n;
    }
    return _avgChunkBytesCache || 2 * 1024 * 1024; // fallback before index loads
  }

  function _ladderCoords(startCR, endCR, startCC, endCC, N) {
    const strideR = Math.max(1, Math.ceil((endCR - startCR + 1) / N));
    const strideC = Math.max(1, Math.ceil((endCC - startCC + 1) / N));
    const rows = [];
    for (let cr = startCR; cr <= endCR; cr += strideR) rows.push(cr);
    const cols = [];
    for (let cc = startCC; cc <= endCC; cc += strideC) cols.push(cc);
    return { rows, cols, strideR, strideC };
  }

  function _ladderUncachedBytes(rows, cols) {
    let n = 0;
    for (const cr of rows) {
      for (const cc of cols) {
        if (!chunkCache.has(`${cr},${cc}`)) n++;
      }
    }
    return n * _avgChunkBytes();
  }

  /** Densest ladder level whose uncached chunk bytes fit the entry budget
   *  (per-tile cap AND the shared first-paint pool AND the global pool). */
  function _ladderEntryIndex(startCR, endCR, startCC, endCC) {
    const cap = Math.min(
      OVERVIEW_ENTRY_BUDGET,
      Math.max(0, OVERVIEW_ENTRY_POOL - _entrySpent),
      Math.max(0, OVERVIEW_GLOBAL_BUDGET - _overviewSpent));
    for (let i = OVERVIEW_LADDER.length - 1; i > 0; i--) {
      const { rows, cols } = _ladderCoords(startCR, endCR, startCC, endCC, OVERVIEW_LADDER[i]);
      if (_ladderUncachedBytes(rows, cols) <= cap) return i;
    }
    return 0;
  }

  // ── Predictive pan-direction prefetch ──
  // Track recent tile requests to infer pan direction, then prefetch
  // chunks just beyond the current viewport edge in that direction.
  const _recentViewports = []; // [{pxLeft, pxTop, pxRight, pxBottom, time}]
  const MAX_VIEWPORT_HISTORY = 4;
  let _prefetchInFlight = false;

  function _trackViewport(pxLeft, pxTop, pxRight, pxBottom) {
    _recentViewports.push({ pxLeft, pxTop, pxRight, pxBottom, time: performance.now() });
    if (_recentViewports.length > MAX_VIEWPORT_HISTORY) _recentViewports.shift();
  }

  function _predictPanDirection() {
    if (_recentViewports.length < 2) return null;
    const oldest = _recentViewports[0];
    const newest = _recentViewports[_recentViewports.length - 1];
    const dt = newest.time - oldest.time;
    if (dt < 50 || dt > 5000) return null; // too fast (programmatic) or too slow (stale)

    const dx = (newest.pxLeft + newest.pxRight) / 2 - (oldest.pxLeft + oldest.pxRight) / 2;
    const dy = (newest.pxTop + newest.pxBottom) / 2 - (oldest.pxTop + oldest.pxBottom) / 2;
    const mag = Math.sqrt(dx * dx + dy * dy);
    if (mag < chunkW * 0.5) return null; // not enough movement
    return { dx: dx / mag, dy: dy / mag };
  }

  async function _prefetchAhead(pxLeft, pxTop, pxRight, pxBottom) {
    if (_prefetchInFlight) return;
    const dir = _predictPanDirection();
    if (!dir) return;

    // Extend viewport by 1 chunk in the predicted direction
    const extW = (pxRight - pxLeft) * 0.5;
    const extH = (pxBottom - pxTop) * 0.5;
    let aheadLeft = pxLeft, aheadTop = pxTop, aheadRight = pxRight, aheadBottom = pxBottom;
    if (dir.dx > 0.3) aheadRight += extW;
    if (dir.dx < -0.3) aheadLeft -= extW;
    if (dir.dy > 0.3) aheadBottom += extH;
    if (dir.dy < -0.3) aheadTop -= extH;

    // Clamp to image bounds
    aheadLeft = Math.max(0, aheadLeft);
    aheadTop = Math.max(0, aheadTop);
    aheadRight = Math.min(width, aheadRight);
    aheadBottom = Math.min(height, aheadBottom);

    const startCR = Math.floor(aheadTop / chunkH);
    const endCR = Math.floor(Math.max(0, aheadBottom - 1) / chunkH);
    const startCC = Math.floor(aheadLeft / chunkW);
    const endCC = Math.floor(Math.max(0, aheadRight - 1) / chunkW);

    // Only prefetch chunks not already cached
    const prefetchCoords = [];
    for (let cr = startCR; cr <= endCR; cr++) {
      for (let cc = startCC; cc <= endCC; cc++) {
        if (!chunkCache.has(`${cr},${cc}`)) {
          prefetchCoords.push([cr, cc]);
        }
      }
    }

    if (prefetchCoords.length === 0 || prefetchCoords.length > 64) return; // too many = zoom out, skip

    _prefetchInFlight = true;
    try {
      // Wait for foreground to finish, then prefetch at low priority
      await _waitForIdle();
      if (_pendingForeground > 0) return; // new foreground work started
      if (streamReader.readChunksBatch) {
        // Layered batch read: L2 hits skip the network, misses are coalesced.
        await readDataChunksBatch(prefetchCoords);
      }
    } catch {
      // prefetch failure is non-critical
    } finally {
      _prefetchInFlight = false;
    }
  }

  // Tile-level result cache for readRegion tiles (keyed by "x,y,z")
  const tileResultCache = new Map();
  const MAX_TILE_CACHE = 64;

  // Build getTile function for on-demand chunk reading.
  // Regression note (W003): chunk reads below are intentionally NOT abortable —
  // the deck.gl tile `signal` must never be forwarded into readChunksBatch/
  // readRegion. Aborted chunk fetches would leave the chunk cache cold and
  // poison the adaptive-concurrency estimator (RENDERING_PIPELINE_AUDIT §14).
  // The signal is only checked AFTER chunks resolve, as a cheap CPU skip:
  // the cached chunks then serve the next tile request.
  const getTile = async ({ x, y, z, bbox, multiLook, signal, background = false }) => {
    // Background callers (histogram sampling, stats) must not bump the
    // refinement generation — that would permanently abort the overview
    // ladder climb. Only real viewport tiles get foreground priority.
    if (!background) _enterForeground();
    const tileSize = 256;
    try {
      // Check tile result cache first (covers readRegion tiles)
      // Include bbox in key so histogram samples from different regions aren't conflated
      const bboxKey = bbox ? `${bbox.left|0},${bbox.top|0},${bbox.right|0},${bbox.bottom|0}` : '';
      const tileCacheKey = `${x},${y},${z},${multiLook ? 'ml' : ''},${bboxKey}`;
      if (tileResultCache.has(tileCacheKey)) {
        return tileResultCache.get(tileCacheKey);
      }

      // Convert world-coordinate bbox to pixel coordinates using bounds.
      let pxLeft, pxRight, pxTop, pxBottom;
      const bSpanX = (bounds[2] - bounds[0]) || 1;
      const bSpanY = (bounds[3] - bounds[1]) || 1;
      pxLeft = Math.max(0, Math.round(((bbox.left - bounds[0]) / bSpanX) * width));
      pxRight = Math.min(width, Math.round(((bbox.right - bounds[0]) / bSpanX) * width));
      // Y: world Y increases north (up), image rows increase south (down)
      pxTop = Math.max(0, Math.round(((bounds[3] - bbox.bottom) / bSpanY) * height));
      pxBottom = Math.min(height, Math.round(((bounds[3] - bbox.top) / bSpanY) * height));

      if (x === 0 && y === 0) {
        debugLog('[getTile] bbox:', JSON.stringify({l: bbox.left|0, t: bbox.top|0, r: bbox.right|0, b: bbox.bottom|0}),
          'bounds:', JSON.stringify(bounds.map(b => b|0)),
          '→ px:', {pxLeft, pxTop, pxRight, pxBottom},
          'slice:', pxRight - pxLeft, '×', pxBottom - pxTop);
      }

      const sliceW = pxRight - pxLeft;
      const sliceH = pxBottom - pxTop;

      if (sliceW <= 0 || sliceH <= 0) return null;

      // Track viewport for predictive prefetch (fire-and-forget)
      _trackViewport(pxLeft, pxTop, pxRight, pxBottom);
      _prefetchAhead(pxLeft, pxTop, pxRight, pxBottom);

      let tileData;
      let maskData = null;

      // Small regions: read directly with readRegion (contiguous, fast)
      const MAX_DIRECT_PIXELS = 1024 * 1024;
      if (sliceW * sliceH <= MAX_DIRECT_PIXELS) {
        const readPromises = [streamReader.readRegion(selectedDatasetId, pxTop, pxLeft, sliceH, sliceW)];
        if (maskDatasetId) readPromises.push(streamReader.readRegion(maskDatasetId, pxTop, pxLeft, sliceH, sliceW));
        const [result, maskRegion] = await Promise.all(readPromises);
        if (!result) return null;
        // Tile aborted while chunks were in flight: skip building (cheap CPU
        // skip) — the reads above completed and warmed h5chunk's caches.
        if (signal?.aborted) return null;
        tileData = result.data || result;
        const maskRaw = maskRegion ? (maskRegion.data || maskRegion) : null;

        // Resample to tileSize if region is larger than tile
        if (sliceW > tileSize || sliceH > tileSize) {
          const resampled = new Float32Array(tileSize * tileSize);
          const scaleX = sliceW / tileSize;
          const scaleY = sliceH / tileSize;
          let maskResampled = maskRaw ? new Float32Array(tileSize * tileSize) : null;
          for (let ty = 0; ty < tileSize; ty++) {
            const srcY = Math.min(Math.floor(ty * scaleY), sliceH - 1);
            for (let tx = 0; tx < tileSize; tx++) {
              const srcX = Math.min(Math.floor(tx * scaleX), sliceW - 1);
              resampled[ty * tileSize + tx] = tileData[srcY * sliceW + srcX];
              if (maskResampled) maskResampled[ty * tileSize + tx] = maskRaw[srcY * sliceW + srcX];
            }
          }
          tileData = resampled;
          const tile = { data: tileData, width: tileSize, height: tileSize };
          if (maskResampled) tile.mask = maskResampled;
          if (tileResultCache.size >= MAX_TILE_CACHE) tileResultCache.delete(tileResultCache.keys().next().value);
          tileResultCache.set(tileCacheKey, tile);
          return tile;
        }

        const tile = { data: tileData, width: sliceW, height: sliceH };
        if (maskRaw) tile.mask = maskRaw;
        if (tileResultCache.size >= MAX_TILE_CACHE) tileResultCache.delete(tileResultCache.keys().next().value);
        tileResultCache.set(tileCacheKey, tile);
        return tile;
      }

      // Large regions: progressive mosaic + bilinear.
      // Phase 1: coarse grid (8×8 max) → show fast.
      // Phase 2: full grid (24×24 max) → refine in background.
      const tileKey = `${x},${y},${z}`;

      // Return refined data if Phase 2 already completed
      if (refinedTiles.has(tileKey)) {
        return refinedTiles.get(tileKey);
      }

      const startCR = Math.floor(pxTop / chunkH);
      const endCR = Math.floor((pxBottom - 1) / chunkH);
      const startCC = Math.floor(pxLeft / chunkW);
      const endCC = Math.floor((pxRight - 1) / chunkW);
      const totalCR = endCR - startCR + 1;
      const totalCC = endCC - startCC + 1;

      // Phase 1: overview ladder entry level (see _ladderEntryIndex).
      // Mask is deferred to Phase 2 to halve HTTP request count.
      // Ensure the chunk index is loaded so the byte estimate is real —
      // one cheap B-tree read that the batch fetch below needs anyway.
      await streamReader._ensureChunkIndex?.(selectedDatasetId)?.catch?.(() => {});
      let entryIdx;
      if (background) {
        // Stats sampling: prefer the densest level that is FULLY cached
        // (zero new bytes); only if nothing is cached fetch the 2×2 floor.
        entryIdx = 0;
        for (let i = OVERVIEW_LADDER.length - 1; i >= 0; i--) {
          const { rows, cols } = _ladderCoords(startCR, endCR, startCC, endCC, OVERVIEW_LADDER[i]);
          if (_ladderUncachedBytes(rows, cols) === 0) { entryIdx = i; break; }
        }
      } else {
        entryIdx = _ladderEntryIndex(startCR, endCR, startCC, endCC);
      }
      const entryLevel = OVERVIEW_LADDER[entryIdx];
      const { rows: coarseRows, cols: coarseCols, strideR: coarseStrideR, strideC: coarseStrideC } =
        _ladderCoords(startCR, endCR, startCC, endCC, entryLevel);
      if (!background) {
        const entryBytes = _ladderUncachedBytes(coarseRows, coarseCols);
        _overviewSpent += entryBytes;
        _entrySpent += entryBytes;
      }
      if (entryIdx < OVERVIEW_LADDER.length - 1) {
        debugLog(`[NISAR Loader] Overview ladder: entering at ${entryLevel}×${entryLevel} `
          + `(~${(_avgChunkBytes() / 1e6).toFixed(1)} MB/chunk, `
          + `pool ${(_overviewSpent / 1e6).toFixed(0)}/${(OVERVIEW_GLOBAL_BUDGET / 1e6).toFixed(0)} MB), `
          + `refining in background`);
      }

      const coarseGrid = new Map();

      // Collect uncached chunk coordinates for batch fetch
      const uncachedCoords = [];
      for (const cr of coarseRows) {
        for (const cc of coarseCols) {
          const key = `${cr},${cc}`;
          if (chunkCache.has(key)) {
            coarseGrid.set(key, chunkCache.get(key));
          } else {
            uncachedCoords.push([cr, cc]);
          }
        }
      }

      if (uncachedCoords.length > 0 && streamReader.readChunksBatch) {
        // Strided sampling: disable range merging or the gaps between
        // sampled chunks get downloaded too (small chunks → ~10× overfetch)
        const strided = coarseStrideR > 1 || coarseStrideC > 1;
        const batchMap = await readDataChunksBatch(uncachedCoords, strided ? { mergeGap: 0, tag: 'entry' } : { tag: 'entry' });
        for (const [key, result] of batchMap) {
          if (result) coarseGrid.set(key, result);
        }
      } else if (uncachedCoords.length > 0) {
        // Fallback: individual parallel reads
        await Promise.all(uncachedCoords.map(([cr, cc]) =>
          getStreamChunk(cr, cc).then(data => {
            if (data) coarseGrid.set(`${cr},${cc}`, data);
          })
        ));
      }

      // Tile aborted while chunks were in flight: the reads above completed and
      // populated chunkCache — skip the mosaic build, next request reuses them.
      if (signal?.aborted) return null;

      // Geometry-correct entry tile: place sampled chunks at their true pixel
      // positions and interpolate to the tile grid (buildMosaicTile). The old
      // path returned a raw strided sub-mosaic for the GPU to stretch
      // uniformly over the tile, which mis-registered data by up to
      // stride×chunk at the last row/col — the swath edge stepped outward in
      // chunk-sized spikes and jumped as the ladder refined.
      tileData = buildMosaicTile(coarseGrid, coarseRows, coarseCols,
        pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, 'bilinear', height, width);

      // Mask from cached chunks only — the full mask grid is deferred to
      // Phase 2 to halve HTTP request count.
      if (maskDatasetId) {
        maskData = sampleMaskTileFromCache(maskChunkCache,
          pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, height, width);
      }

      // Schedule Phase 2 refinement if coarse was significantly sub-sampled
      const FINE_MAX = 24;
      const fineStrideR = Math.max(1, Math.ceil(totalCR / FINE_MAX));
      const fineStrideC = Math.max(1, Math.ceil(totalCC / FINE_MAX));

      // W016: skip background Phase-2 refinement for tiles entirely outside
      // the deep-link scope range. The coarse Phase-1 tile still renders (and
      // zoomed-in views use direct readRegion), so panning out of the region
      // keeps working lazily — it just doesn't trigger background chunk pulls.
      const tileInScope = !scopeChunkRange
        || !(endCR < scopeChunkRange.startCR || startCR > scopeChunkRange.endCR
          || endCC < scopeChunkRange.startCC || startCC > scopeChunkRange.endCC);

      if (_refinementEnabled && !background && tileInScope
          && (coarseStrideR > fineStrideR || coarseStrideC > fineStrideC)) {
        // Background refinement — deferred and abortable. Stats-sampling
        // (background) tiles never refine: they'd each schedule their own
        // multi-hundred-MB climb over a region nobody is looking at.
        // Captures the generation at scheduling time; if new foreground work starts
        // before refinement runs, it aborts to avoid competing for bandwidth.
        const myGeneration = _refinementGeneration;
        const refinementPromise = (async () => {
          try {
            // Wait until all foreground tile requests have completed
            await _waitForIdle();
            // Grace period: let any follow-up foreground requests start
            await new Promise(r => setTimeout(r, 200));
            // Abort if new foreground work arrived (generation changed)
            if (_refinementGeneration !== myGeneration) return;
            if (_pendingForeground > 0) await _waitForIdle();
            if (_refinementGeneration !== myGeneration) return;

            // Intermediate ladder levels: each paints via onRefine as soon as
            // its chunks land, so the overview sharpens progressively instead
            // of jumping straight from the entry level to the fine grid.
            for (let li = entryIdx + 1; li < OVERVIEW_LADDER.length; li++) {
              const lvl = OVERVIEW_LADDER[li];
              const { rows, cols, strideR, strideC } =
                _ladderCoords(startCR, endCR, startCC, endCC, lvl);
              // Fine grid supersedes this level — let it handle the rest
              if (strideR <= fineStrideR && strideC <= fineStrideC) break;
              const lvlBytes = _ladderUncachedBytes(rows, cols);
              if (_overviewSpent + lvlBytes > OVERVIEW_GLOBAL_BUDGET) {
                debugLog(`[NISAR Loader] Overview ladder: stopping at `
                  + `${OVERVIEW_LADDER[li - 1]}×${OVERVIEW_LADDER[li - 1]} `
                  + `(next level ~${(lvlBytes / 1e6).toFixed(0)} MB exceeds pool)`);
                return;
              }
              _overviewSpent += lvlBytes;

              const grid = new Map();
              const uncached = [];
              for (const cr of rows) {
                for (const cc of cols) {
                  const key = `${cr},${cc}`;
                  if (chunkCache.has(key)) grid.set(key, chunkCache.get(key));
                  else uncached.push([cr, cc]);
                }
              }
              if (uncached.length > 0 && streamReader.readChunksBatch) {
                const strided = strideR > 1 || strideC > 1;
                const bm = await readDataChunksBatch(uncached, strided ? { mergeGap: 0, tag: 'climb' } : { tag: 'climb' });
                for (const [key, result] of bm) {
                  if (result) grid.set(key, result);
                }
              }
              if (_refinementGeneration !== myGeneration) return;
              const lvlData = buildMosaicTile(grid, rows, cols,
                pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, 'bilinear', height, width);
              refinedTiles.set(tileKey, { data: lvlData, width: tileSize, height: tileSize });
              tileResultCache.delete(`${x},${y},${z},`);
              tileResultCache.delete(`${x},${y},${z},ml`);
              if (_onRefine) _onRefine(tileKey);
            }

            // Fine grid: skip when it would blow the loader-wide pool (huge
            // pyramid-less datasets) — the last ladder level stands.
            {
              const { rows: fRows, cols: fCols } =
                _ladderCoords(startCR, endCR, startCC, endCC, FINE_MAX);
              const fineBytes = _ladderUncachedBytes(fRows, fCols);
              if (_overviewSpent + fineBytes > OVERVIEW_GLOBAL_BUDGET) {
                debugLog(`[NISAR Loader] Overview ladder: skipping fine grid `
                  + `(~${(fineBytes / 1e6).toFixed(0)} MB exceeds pool) — zoom in for detail`);
                return;
              }
              _overviewSpent += fineBytes;
            }

            const fineRows = [];
            for (let cr = startCR; cr <= endCR; cr += fineStrideR) fineRows.push(cr);
            const fineCols = [];
            for (let cc = startCC; cc <= endCC; cc += fineStrideC) fineCols.push(cc);

            const fineGrid = new Map();
            // Collect uncached coords for batch fetch
            const fineUncached = [];
            for (const cr of fineRows) {
              for (const cc of fineCols) {
                const key = `${cr},${cc}`;
                if (chunkCache.has(key)) {
                  fineGrid.set(key, chunkCache.get(key));
                } else {
                  fineUncached.push([cr, cc]);
                }
              }
            }
            if (fineUncached.length > 0 && streamReader.readChunksBatch) {
              const fineStrided = fineStrideR > 1 || fineStrideC > 1;
              const batchMap = await readDataChunksBatch(fineUncached, fineStrided ? { mergeGap: 0, tag: 'fine' } : { tag: 'fine' });
              for (const [key, result] of batchMap) {
                if (result) fineGrid.set(key, result);
              }
            } else if (fineUncached.length > 0) {
              await Promise.all(fineUncached.map(([cr, cc]) =>
                getStreamChunk(cr, cc).then(data => {
                  if (data) fineGrid.set(`${cr},${cc}`, data);
                })
              ));
            }

            const fineData = buildMosaicTile(fineGrid, fineRows, fineCols,
              pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, 'lanczos', height, width);
            const refinedTile = { data: fineData, width: tileSize, height: tileSize };

            // Fetch mask chunks for the fine grid (deferred from Phase 1)
            if (maskDatasetId) {
              const uncachedMaskCoords = [];
              for (const cr of fineRows) {
                for (const cc of fineCols) {
                  if (!maskChunkCache.has(`${cr},${cc}`)) uncachedMaskCoords.push([cr, cc]);
                }
              }
              if (uncachedMaskCoords.length > 0 && streamReader.readChunksBatch) {
                const maskBatch = await streamReader.readChunksBatch(maskDatasetId, uncachedMaskCoords);
                for (const [key, data] of maskBatch) {
                  if (maskChunkCache.size >= MAX_CHUNK_CACHE) maskChunkCache.delete(maskChunkCache.keys().next().value);
                  maskChunkCache.set(key, data);
                }
              }
              refinedTile.mask = sampleMaskTileFromCache(maskChunkCache,
                pxTop, pxLeft, sliceH, sliceW, tileSize, chunkH, chunkW, height, width);
            }

            refinedTiles.set(tileKey, refinedTile);
            // Invalidate tile result cache so next request gets the refined version
            tileResultCache.delete(`${x},${y},${z},`);
            tileResultCache.delete(`${x},${y},${z},ml`);
            if (_onRefine) _onRefine(tileKey);
          } catch (e) {
            console.warn('[NISAR URL] Tile refinement error:', e.message);
          }
        })();
        _pendingRefinements.push(refinementPromise);
        // Cleanup settled promises periodically
        if (_pendingRefinements.length > 20) {
          const live = [];
          for (const p of _pendingRefinements) {
            const settled = await Promise.race([p.then(() => true), Promise.resolve(false)]);
            if (!settled) live.push(p);
          }
          _pendingRefinements.length = 0;
          _pendingRefinements.push(...live);
        }
      }

      const tile = { data: tileData, width: tileSize, height: tileSize };
      if (maskData) tile.mask = maskData;
      if (tileResultCache.size >= MAX_TILE_CACHE) tileResultCache.delete(tileResultCache.keys().next().value);
      tileResultCache.set(tileCacheKey, tile);
      return tile;
    } catch (e) {
      console.warn(`[NISAR URL] Tile error (${x},${y},${z}):`, e.message);
      return null;
    } finally {
      if (!background) _leaveForeground();
    }
  };

  // ── Export: getExportStripe for URL streaming ──
  // Same box-filter multilook as the local file path, but uses readChunksBatch
  // to coalesce chunk fetches into fewer HTTP Range requests over S3.
  //
  // Supports optional column range (startCol, numCols) to fetch only the chunks
  // covering the requested subset — critical for patch exports where fetching
  // full-width rows wastes 10–20× bandwidth.
  //
  // Parameters:
  //   startRow   — first output row (in multilooked space)
  //   numRows    — number of output rows
  //   ml         — multilook factor (box-filter kernel size)
  //   exportWidth— total output width (full image width / ml, or numCols if subset)
  //   startCol   — (optional) first output column, default 0
  //   numCols    — (optional) number of output columns, default exportWidth
  async function getExportStripe({ startRow, numRows, ml, exportWidth, startCol = 0, numCols }) {
    const outCols = numCols || exportWidth;
    const srcTop = startRow * ml;
    const srcBottom = Math.min((startRow + numRows) * ml, height);
    const srcLeft = startCol * ml;
    const srcRight = Math.min((startCol + outCols) * ml, width);

    // Identify chunks covering just the requested row/column range
    const minChunkRow = Math.floor(srcTop / chunkH);
    const maxChunkRow = Math.floor(Math.min(srcBottom - 1, height - 1) / chunkH);
    const minChunkCol = Math.floor(srcLeft / chunkW);
    const maxChunkCol = Math.floor(Math.min(srcRight - 1, width - 1) / chunkW);

    // Collect uncached chunk coordinates for batch fetch
    const uncachedCoords = [];
    for (let cr = minChunkRow; cr <= maxChunkRow; cr++) {
      for (let cc = minChunkCol; cc <= maxChunkCol; cc++) {
        if (!chunkCache.has(`${cr},${cc}`)) {
          uncachedCoords.push([cr, cc]);
        }
      }
    }

    // Batch-fetch uncached chunks (L2 first, then coalesced HTTP Range requests)
    if (uncachedCoords.length > 0 && streamReader.readChunksBatch) {
      await readDataChunksBatch(uncachedCoords);
    } else if (uncachedCoords.length > 0) {
      // Fallback: individual parallel reads
      await Promise.all(uncachedCoords.map(([cr, cc]) => getStreamChunk(cr, cc)));
    }

    // Allocate output array
    const output = new Float32Array(outCols * numRows);

    // Exact box-filter averaging: each output pixel averages ALL ml×ml source pixels
    for (let oy = 0; oy < numRows; oy++) {
      for (let ox = 0; ox < outCols; ox++) {
        const sx0 = (startCol + ox) * ml;
        const sy0 = (startRow + oy) * ml;
        const sx1 = Math.min(sx0 + ml, width);
        const sy1 = Math.min(sy0 + ml, height);

        let sum = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const cr = Math.floor(sy / chunkH);
          for (let sx = sx0; sx < sx1; sx++) {
            const cc = Math.floor(sx / chunkW);
            const chunk = chunkCache.get(`${cr},${cc}`);
            if (chunk) {
              const localY = sy - cr * chunkH;
              const localX = sx - cc * chunkW;
              const idx = localY * chunkW + localX;
              if (idx >= 0 && idx < chunk.length) {
                const v = chunk[idx];
                if (!isNaN(v) && v > 0) {
                  sum += v;
                  count++;
                }
              }
            }
          }
        }
        output[oy * outCols + ox] = count > 0 ? sum / count : NaN;
      }
    }

    return { bands: { [polarization]: output }, width: outCols, height: numRows };
  }

  // Read identification metadata in background (don't block first render)
  let identification = {};
  const identificationReady = readProductIdentification(streamReader, paths, activeFreq, 'streaming')
    .then(id => { identification = id; })
    .catch(() => {});

  /**
   * Read a single pixel value at (row, col). Returns raw power (Float32).
   * Pass windowSize (odd int) to average a windowSize×windowSize area.
   */
  async function getPixelValue(row, col, windowSize = 1) {
    if (row < 0 || row >= height || col < 0 || col >= width) return NaN;

    if (windowSize <= 1) {
      const cr = Math.floor(row / chunkH);
      const cc = Math.floor(col / chunkW);
      const chunk = await getStreamChunk(cr, cc);
      if (!chunk) return NaN;
      const localY = row - cr * chunkH;
      const localX = col - cc * chunkW;
      const idx = localY * chunkW + localX;
      if (idx < 0 || idx >= chunk.length) return NaN;
      return chunk[idx];
    }

    const half = Math.floor(windowSize / 2);
    const r0 = Math.max(0, row - half);
    const r1 = Math.min(height, row + half + 1);
    const c0 = Math.max(0, col - half);
    const c1 = Math.min(width, col + half + 1);

    const neededChunks = new Set();
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        neededChunks.add(`${Math.floor(r / chunkH)},${Math.floor(c / chunkW)}`);
      }
    }
    await Promise.all(
      Array.from(neededChunks).map(k => {
        const [cr, cc] = k.split(',').map(Number);
        return getStreamChunk(cr, cc);
      })
    );

    let sum = 0, count = 0;
    for (let r = r0; r < r1; r++) {
      const cr = Math.floor(r / chunkH);
      for (let c = c0; c < c1; c++) {
        const cc = Math.floor(c / chunkW);
        const chunk = chunkCache.get(`${cr},${cc}`);
        if (!chunk) continue;
        const idx = (r - cr * chunkH) * chunkW + (c - cc * chunkW);
        if (idx < 0 || idx >= chunk.length) continue;
        const v = chunk[idx];
        if (!isNaN(v) && v > 0) { sum += v; count++; }
      }
    }
    return count > 0 ? sum / count : NaN;
  }

  // ── Extract stats from HDF5 dataset attributes or center chunk ──
  const dsAttrs = streamReader.getDatasetAttributes?.(selectedDatasetId) || {};
  const stats = {
    mean_value: dsAttrs.mean_value ?? undefined,
    sample_stddev: dsAttrs.sample_stddev ?? undefined,
    min_value: dsAttrs.min_value ?? undefined,
    max_value: dsAttrs.max_value ?? undefined,
  };
  if (stats.mean_value !== undefined) {
    debugLog(`[NISAR Loader] Stats from HDF5 attributes: mean=${stats.mean_value.toFixed?.(4) ?? stats.mean_value}, std=${stats.sample_stddev?.toFixed?.(4) ?? stats.sample_stddev}`);
  } else {
    // Fallback: compute stats from center chunk (same as local file path)
    try {
      const midRow = Math.floor(Math.ceil(height / chunkH) / 2);
      const midCol = Math.floor(Math.ceil(width / chunkW) / 2);
      const centerChunk = await getStreamChunk(midRow, midCol);
      if (centerChunk) {
        let sum = 0, sumSq = 0, count = 0, min = Infinity, max = -Infinity;
        for (let i = 0; i < centerChunk.length; i++) {
          const v = centerChunk[i];
          if (isNaN(v) || v <= 0) continue;
          sum += v; sumSq += v * v; count++;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        if (count > 0) {
          stats.mean_value = sum / count;
          stats.sample_stddev = Math.sqrt(sumSq / count - (sum / count) ** 2);
          stats.min_value = min;
          stats.max_value = max;
          debugLog(`[NISAR Loader] Stats from center chunk: mean=${stats.mean_value.toFixed(4)}, std=${stats.sample_stddev.toFixed(4)}`);
        }
      }
    } catch (e) {
      console.warn('[NISAR Loader] Could not compute center chunk stats:', e.message);
    }
  }

  const result = {
    width,
    height,
    bounds,
    worldBounds,
    crs,
    epsgCode,
    getTile,
    getExportStripe,
    getPixelValue,
    stats,
    mode: 'streaming',
    source: 'url',
    sourceUrl: url,
    band,
    frequency: activeFreq,
    polarization,
    xCoords,
    yCoords,
    get identification() { return identification; },
    identificationReady,
    hasMask: maskDatasetId != null,
    // W016: the resolved deep-link scope (inclusive chunk range), or null.
    // Exposed for logging/verification — not consumed by the render path.
    scopeChunkRange,
    /** Set a callback to be notified when a tile's refined data is ready. */
    set onRefine(fn) { _onRefine = fn; },
    get onRefine() { return _onRefine; },
    /**
     * Eagerly fetch a coarse grid of chunks covering the full image.
     * Warms the chunk cache so the first overview render is near-instant.
     * Returns a promise that resolves when all overview chunks are cached.
     */
    async prefetchOverviewChunks() {
      const totalCR = Math.ceil(height / chunkH);
      const totalCC = Math.ceil(width / chunkW);
      // W016: when a deep-link scope bbox is active, prefetch only the
      // chunk-grid range intersecting it — a small AOI on a 240×240 km
      // granule then streams only its own chunks.
      let pr0 = 0, pr1 = totalCR - 1, pc0 = 0, pc1 = totalCC - 1;
      if (scopeChunkRange) {
        pr0 = Math.max(pr0, scopeChunkRange.startCR);
        pr1 = Math.min(pr1, scopeChunkRange.endCR);
        pc0 = Math.max(pc0, scopeChunkRange.startCC);
        pc1 = Math.min(pc1, scopeChunkRange.endCC);
      }
      // Prefetch the overview-ladder ENTRY level only — the same grid the
      // first z0 tile will request, so first paint is instant from cache.
      // Higher ladder levels stream in via the tile refinement path.
      await streamReader._ensureChunkIndex?.(selectedDatasetId)?.catch?.(() => {});
      const entryIdx = _ladderEntryIndex(pr0, pr1, pc0, pc1);
      const entryLevel = OVERVIEW_LADDER[entryIdx];
      const { rows, cols, strideR, strideC } =
        _ladderCoords(pr0, pr1, pc0, pc1, entryLevel);

      const coords = [];
      for (const cr of rows) {
        for (const cc of cols) {
          coords.push([cr, cc]);
        }
      }
      {
        const entryBytes = _ladderUncachedBytes(rows, cols);
        _overviewSpent += entryBytes;
        _entrySpent += entryBytes;
      }

      debugLog(`[NISAR Loader] Prefetching ${coords.length} overview chunks `
        + `(${totalCR}×${totalCC} grid${scopeChunkRange ? `, scoped to rows ${pr0}–${pr1} cols ${pc0}–${pc1}` : ''}, `
        + `entry level ${entryLevel}×${entryLevel}, stride ${strideR}×${strideC})`);

      const tasks = [];
      // Eagerly load the mask B-tree index in parallel
      if (maskDatasetId) {
        tasks.push(streamReader._ensureChunkIndex(maskDatasetId).catch(() => {}));
      }

      // W030: the overview prefetch is where a remote load actually spends its
      // bytes, so the progress bar stays live across it and only finishes here.
      progress.attach(streamReader);
      const onCachedChunk = () => progress.chunkDone(1, 0, true);

      // Use batch read if available (L2 first, then coalesced HTTP requests).
      // mergeGap 0: this grid is strided — merging would download the gaps.
      if (streamReader.readChunksBatch) {
        const strided = strideR > 1 || strideC > 1;
        const opts = strided
          ? { mergeGap: 0, tag: 'prefetch', onCachedChunk }
          : { tag: 'prefetch', onCachedChunk };
        tasks.push(readDataChunksBatch(coords, opts));
      } else {
        // Fallback: individual parallel reads
        for (const [cr, cc] of coords) {
          tasks.push(getStreamChunk(cr, cc));
        }
      }

      try {
        await Promise.all(tasks);
      } finally {
        progress.detach(streamReader);
      }
      progress.finish();
      debugLog(`[NISAR Loader] Overview prefetch complete (${chunkCache.size} chunks cached)`);
    },
    /** Enable/disable Phase 2 background refinement. */
    set refinementEnabled(v) { _refinementEnabled = !!v; },
    get refinementEnabled() { return _refinementEnabled; },
    /** Wait for all pending Phase 2 refinements to complete. */
    async drainRefinement() {
      if (_pendingRefinements.length === 0) return;
      await Promise.allSettled(_pendingRefinements);
      _pendingRefinements.length = 0;
    },
  };

  // Eagerly load the B-tree chunk index so the first getTile call is fast.
  // On a 40k×40k file this avoids a ~60s stall on the first tile render.
  progress.setPhase('index');
  try {
    await streamReader._ensureChunkIndex(selectedDatasetId);
    if (maskDatasetId) await streamReader._ensureChunkIndex(maskDatasetId);
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.warn('[NISAR Loader] Eager B-tree load failed (will retry lazily):', e.message);
  }
  throwIfAborted(signal);

  // Overview tiles (and the overview prefetch, where a remote load spends its
  // bytes) from the coarser frequency when it has this term.
  const coarseFreq = allowOverview
    ? coarseFrequencyFor(h5Datasets, frequencies, activeFreq, [polarization]) : null;
  if (coarseFreq) {
    attachCoarseOverview(result, ['getTile'], () => loadNISARGCOVFromUrl(url, {
      frequency: coarseFreq, polarization, _streamReader: streamReader,
      useTransferAcceleration, cloudfrontDomain, fetchHeaders,
      scopeBbox, assumeEpsg, signal, overview: false,
    }));
  }

  return result;
}


/**
 * Convert a WKT string to a pixel ROI {left, top, width, height}
 * using the loaded file's coordinate system and coordinate arrays.
 *
 * @param {string} wkt — WKT geometry string or BBOX(w,s,e,n)
 * @param {Object} imageData — result from loadNISARGCOV / loadNISARGCOVFromUrl
 * @returns {{ left: number, top: number, width: number, height: number } | null}
 *   null if ROI does not intersect the file
 */
export function wktToROI(wkt, imageData) {
  const validation = validateWKT(wkt);
  if (!validation.valid) {
    throw new Error(`Invalid WKT: ${validation.error}`);
  }

  const bbox4326 = validation.bbox; // [west, south, east, north]

  // Reproject if file is in UTM
  const fileCrs = imageData.crs || 'EPSG:4326';
  const bboxFileCrs = reprojectBbox(bbox4326, fileCrs);

  // Check intersection
  const fileBbox = imageData.worldBounds || imageData.bounds;
  if (!roiIntersectsFile(bboxFileCrs, fileBbox)) {
    return null;
  }

  // Map to pixel range using coordinate arrays for precision
  const pixelRange = bboxToPixelRange(bboxFileCrs, {
    worldBounds: fileBbox,
    width: imageData.width,
    height: imageData.height,
    xCoords: imageData.xCoords || null,
    yCoords: imageData.yCoords || null,
  });

  if (!pixelRange) return null;

  return {
    left: pixelRange.startCol,
    top: pixelRange.startRow,
    width: pixelRange.numCols,
    height: pixelRange.numRows,
  };
}

/**
 * Load the same WKT ROI from multiple NISAR GCOV URLs.
 * Opens metadata for each file, maps the ROI to pixel bounds,
 * and fetches only the intersecting chunks at full resolution.
 *
 * @param {string[]} urls — Array of NISAR HDF5 URLs
 * @param {string} wkt — WKT geometry defining the ROI
 * @param {Object} [opts]
 * @param {string} [opts.frequency='A'] — Frequency band
 * @param {string} [opts.polarization='HHHH'] — Polarization
 * @param {number} [opts.multilook=1] — Multilook factor
 * @param {Function} [opts.onProgress] — Called with (index, total, url) for each file
 * @returns {Promise<Array<{ url, data, width, height, bounds, pixelROI, identification, error? }>>}
 */
export async function loadNISARTimeSeriesROI(urls, wkt, opts = {}) {
  const {
    frequency = 'A',
    polarization = 'HHHH',
    multilook = 1,
    onProgress,
  } = opts;

  // Process all URLs in parallel — metadata + ROI mapping + chunk fetch
  const processUrl = async (url, index) => {
    if (onProgress) onProgress(index, urls.length, url);

    try {
      // Open file metadata (lazy tree walking — only reads ~10KB + headers)
      const imageData = await loadNISARGCOVFromUrl(url, { frequency, polarization });

      // Map WKT to pixel ROI for this specific file's grid
      const pixelROI = wktToROI(wkt, imageData);
      if (!pixelROI) {
        return { url, data: null, error: 'ROI does not intersect file' };
      }

      // Fetch only the chunks covering the ROI
      const ml = multilook;
      const startCol = Math.floor(pixelROI.left / ml);
      const startRow = Math.floor(pixelROI.top / ml);
      const numCols = Math.ceil((pixelROI.left + pixelROI.width) / ml) - startCol;
      const numRows = Math.ceil((pixelROI.top + pixelROI.height) / ml) - startRow;

      const stripe = await imageData.getExportStripe({
        startRow, numRows, ml,
        exportWidth: numCols,
        startCol, numCols,
      });

      // Compute bounds from the actual multilooked pixel range
      const mlStartCol = startCol * ml;
      const mlStartRow = startRow * ml;
      const mlNumCols = numCols * ml;
      const mlNumRows = numRows * ml;
      const subBounds = computeSubsetBounds(
        { startRow: mlStartRow, startCol: mlStartCol,
          numRows: mlNumRows, numCols: mlNumCols },
        { worldBounds: imageData.worldBounds || imageData.bounds,
          width: imageData.width, height: imageData.height,
          xCoords: imageData.xCoords || null, yCoords: imageData.yCoords || null }
      );

      return {
        url,
        data: stripe.bands[polarization],
        width: numCols,
        height: numRows,
        bounds: subBounds,
        pixelROI,
        identification: imageData.identification,
      };
    } catch (e) {
      return { url, data: null, error: e.message };
    }
  };

  // Launch all URL fetches concurrently
  const results = await Promise.all(urls.map((url, i) => processUrl(url, i)));

  return results;
}

export default loadNISARGCOV;

// ─── Unified loader API ────────────────────────────────────────────────
//
// Adapter that re-shapes listNISARDatasets() output to the shared
// Dataset contract from src/loaders/types.js, and dispatches load
// requests to loadNISARGCOV() with the right options.
//
// GUNW files are not handled here — main.jsx routes those through
// nisar-gunw-loader.js because the descriptor adds layer + dataset
// dimensions on top of (frequency, polarization).

/**
 * Wrap listNISARDatasets() output as unified Dataset descriptors.
 *
 * @param {File} file
 * @returns {Promise<import('./types.js').Dataset[]>}
 */
export async function listNISARDatasetsUnified(file) {
  const raw = await listNISARDatasets(file);
  const fileLabel = file.name.length > 32 ? file.name.slice(0, 30) + '…' : file.name;
  return raw.map(d => ({
    id: `${d.frequency}/${d.polarization}`,
    label: `Freq ${d.frequency} · ${d.polarization}`,
    format: 'h5',
    shape: [0, 0],
    dtype: 'float32',
    isComplex: false,
    polarization: d.polarization,
    frequency: d.frequency,
    band: d.band,
    crs: 'EPSG:4326',
    stats: d.stats || undefined,
    meta: { fileLabel, raw: d },
  }));
}

/**
 * Load one NISAR GCOV dataset by unified id ("A/HHHH").
 *
 * @param {File} file
 * @param {string} datasetId
 * @param {Object} [opts]
 * @returns {Promise<import('./types.js').LoadedSource>}
 */
export async function loadNISARDataset(file, datasetId, opts = {}) {
  const m = /^([AB])\/(.+)$/.exec(datasetId || '');
  if (!m) throw new Error(`Invalid NISAR dataset id: ${datasetId}`);
  const [, frequency, polarization] = m;
  const data = await loadNISARGCOV(file, { ...opts, frequency, polarization });
  return { ...data, format: 'h5' };
}
