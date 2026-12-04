/**
 * registry.js — lazy declarative model registry + backend dispatch (W025).
 *
 * npe2 lesson: registration indexes capability without executing model
 * code — a manifest in the registry costs nothing until run. Weights load
 * on first run, never at discovery.
 *
 * The registry dispatches on `sardine:backend`; the runner applies the
 * manifest's declared input transform centrally so every backend receives
 * exactly what the manifest promises (explicit normalization is the #1
 * defense against silent cross-tool preprocessing mismatch).
 */

import { validateManifest, manifestDefaults, SARDINE_MODEL_SCHEMA_VERSION } from './manifest.js';
import { assertModelFinite } from './trainer.js';
import { runHeuristic } from './backends/heuristic.js';
import { runClassical } from './backends/classical.js';
import { runOnnx } from './backends/onnx.js';
import { SPECKLE_SMOOTH_DEMO_ONNX_B64 } from './demo/speckle-smooth-demo.onnx.b64.js';
import { toDb } from '../utils/stats.js';

/** Apply the manifest's declared per-band transform. Input bands from the
 *  loaders are linear power; dB = 10·log10(power), non-positive → NaN. */
export function applyTransform(bands, transform) {
  if (transform === 'none' || transform === 'power') return bands;
  if (transform === 'dB') {
    return bands.map((b) => {
      const out = new Float32Array(b.length);
      for (let i = 0; i < b.length; i++) {
        const v = b[i];
        out[i] = v > 0 ? toDb(v, 0) : NaN;
      }
      return out;
    });
  }
  throw new Error(`unknown transform "${transform}"`);
}

/**
 * Execute a model manifest over raw band data.
 *
 * @param {Object} manifest — validated manifest
 * @param {{bands: Float32Array[], width: number, height: number}} input
 *        Raw linear-power bands in manifest band order.
 * @param {Object} [opts] — {signal, onProgress(phase, done, total)}
 * @returns {Promise<{kind, data, width, height, ...}>}
 */
export async function runModel(manifest, input, opts = {}) {
  const v = validateManifest(manifest);
  if (!v.valid) throw new Error(`invalid manifest: ${v.errors.join('; ')}`);
  const d = manifestDefaults(manifest);
  if (input.bands.length !== d.bands.length) {
    throw new Error(`model "${manifest['mlm:name']}" needs ${d.bands.length} band(s) [${d.bands.join(', ')}], got ${input.bands.length}`);
  }

  // 'display' follows the viewer: dB unless the caller says it shows raw values.
  const transform = d.transform === 'display' ? (opts.displayDb === false ? 'none' : 'dB') : d.transform;
  let tBands = applyTransform(input.bands, transform);
  // Raw 'display' values keep the loaders' nodata rule (0 / non-finite).
  if (d.transform === 'display' && transform === 'none') {
    tBands = tBands.map((b) => Float32Array.from(b, (v) => (v > 0 ? v : NaN)));
  }
  const transformed = { ...input, bands: tBands, transform };
  const backend = manifest['sardine:backend'];
  const t0 = performance.now();
  let result;
  switch (backend) {
    case 'builtin-heuristic': result = await runHeuristic(manifest, transformed, opts); break;
    case 'builtin-classical': result = await runClassical(manifest, transformed, opts); break;
    case 'onnx': result = await runOnnx(manifest, transformed, opts); break;
    case 'remote':
      throw new Error(`remote backend not yet available — "${manifest['mlm:name']}" declares endpoint ${manifest['sardine:endpoint']}; sardine-tuner/agent integration is a follow-up work order`);
    default:
      throw new Error(`unknown backend "${backend}"`);
  }
  result.elapsedMs = performance.now() - t0;
  result.manifestId = manifest.id;
  return result;
}

/** Session-scoped registry; persistence is the .sardine-model.json file. */
export function createModelRegistry() {
  const models = new Map();
  const api = {
    register(manifest) {
      const v = validateManifest(manifest);
      if (!v.valid) throw new Error(v.errors.join('; '));
      models.set(manifest.id, manifest);
      return v.warnings;
    },
    get: (id) => models.get(id) || null,
    list: () => Array.from(models.values()),
    remove: (id) => models.delete(id),
  };
  for (const m of builtinManifests()) api.register(m);
  return api;
}

/**
 * Build a `.sardine-model.json` manifest from a trained head
 * (trainer.js output) — schema v2, STAC-MLM-aligned.
 */
export function buildHeadManifest({ name, model, bands, transform = 'dB', classes, metrics, provenance = {}, software = 'SARdine' }) {
  if (bands.length !== model.numFeatures) throw new Error('bands[] must match model.numFeatures');
  if (classes.length !== model.numClasses) throw new Error('classes[] must match model.numClasses');
  assertModelFinite(model, 'buildHeadManifest'); // a manifest must never persist NaN params
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'head';
  return {
    'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
    id: `${slug}-${model.seed.toString(16)}`,
    'mlm:name': name,
    'mlm:architecture': 'multinomial logistic regression',
    'mlm:framework': 'sardine-builtin',
    'mlm:tasks': ['pixel-classifier'],
    'mlm:input': [{
      name: 'bands',
      bands,
      input: { shape: [-1, bands.length, -1, -1], dim_order: ['batch', 'channel', 'height', 'width'], data_type: 'float32' },
      pre_processing_function: { format: 'sardine-transform', expression: transform },
    }],
    'mlm:output': [{
      name: 'classification',
      tasks: ['pixel-classifier'],
      result: { shape: [-1, 1, -1, -1], data_type: 'uint8' },
      'classification:classes': classes.map((c, i) => ({ value: i, name: c.name, color_hint: (c.color || '#4ec9d4').replace('#', '') })),
    }],
    'mlm:artifacts': [],
    license: 'CC0-1.0',
    created: new Date().toISOString(),
    software,
    'sardine:backend': 'builtin-classical',
    'sardine:strategy': 'whole',
    'sardine:interaction': 'roi',
    'sardine:params': { weights: model.weights, mean: model.mean, std: model.std },
    metrics: metrics ? {
      accuracy: metrics.accuracy, macroF1: metrics.macroF1, meanIoU: metrics.meanIoU,
      perClass: metrics.perClass, confusion: metrics.confusion, nTest: metrics.n,
    } : undefined,
    provenance: { labels: 'scatter-regions', seed: model.seed, ...provenance },
  };
}

const SAR_SR_X2_HREF = 'models/sar-sr-x2-l.onnx?v=82f50326';
const SAR_SR_X2_PROVENANCE = {
  method: 'Self-supervised on multilook pairs: target = GCOV power box-filtered by b (b ∈ {1,2}), input = target box-filtered 2×2 (the ROI extractor\'s own filter); L1 in dB. Held-out rivers (Copper, Kobuk, Kuparuk) share no site with training.',
  trained_on: 'NISAR L2 GCOV HH + HV, 10 m, Alaska rivers, breakup 2026 (500 chips)',
  // RMSE in dB against the finer image, held-out rivers. Most of what a 2×
  // multilook removes is speckle, which no model can predict — hence the
  // small margin over bicubic.
  metrics: {
    rmse_db_20m_to_10m: { model: 1.803, bicubic: 1.877, nearest: 1.897 },
    rmse_db_40m_to_20m: { model: 1.258, bicubic: 1.362, nearest: 1.426 },
  },
  checkpoint: 'nisar_breakup_2026/sar_sr/model.pt (8000 steps, seed 1337); sha256 of the .onnx starts 82f50326',
  preprocessing: 'dB standardization, nodata-sentinel mask and dB→power conversion baked into the ONNX graph (see tools/train_sar_sr.py)',
  caveat: 'Predicts the most likely finer image given the coarse one — it sharpens structure a multilook blurred; it cannot add detail the radar did not record, and it returns a speckle-reduced estimate, not a single-look image. Output is not radiometrically calibrated for measurement. L-band GCOV only; a 10 m input is extrapolated to a nominal 5 m grid beyond what training could verify.',
};

/** Built-in demo plugins — one per backend tier. */
export function builtinManifests() {
  return [
    {
      'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
      id: 'water-threshold-db',
      'mlm:name': 'Water threshold (dB)',
      'mlm:architecture': 'threshold rule',
      'mlm:framework': 'sardine-builtin',
      'mlm:tasks': ['pixel-classifier'],
      'mlm:input': [{
        name: 'bands', bands: ['ACTIVE'],
        pre_processing_function: { format: 'sardine-transform', expression: 'dB' },
      }],
      'mlm:output': [{
        name: 'classification', tasks: ['pixel-classifier'],
        result: { shape: [-1, 1, -1, -1], data_type: 'uint8' },
        'classification:classes': [
          { value: 0, name: 'not water', color_hint: '00000000' },
          { value: 1, name: 'water', color_hint: '4ec9d4' },
        ],
      }],
      'mlm:artifacts': [],
      license: 'CC0-1.0',
      software: 'SARdine',
      'sardine:backend': 'builtin-heuristic',
      'sardine:strategy': 'whole',
      'sardine:interaction': 'roi',
      // Smooth open water is a specular reflector: low backscatter. The
      // -17.5 dB default is the classic HH open-water starting point —
      // adjustable per scene in the UI (wind/incidence dependent).
      'sardine:params': { rules: [{ band: 0, op: '<', value: -17.5, class: 1 }], default: 0 },
      provenance: { method: 'literature default threshold; tune per scene' },
    },
    {
      'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
      id: 'speckle-smooth-demo',
      'mlm:name': 'Speckle smooth (ONNX demo)',
      'mlm:architecture': '5×5 Gaussian conv (generated demo network)',
      'mlm:framework': 'onnx',
      'mlm:tasks': ['enhancement'],
      'mlm:input': [{
        name: 'bands', bands: ['ACTIVE'],
        input: { shape: [1, 1, -1, -1], dim_order: ['batch', 'channel', 'height', 'width'], data_type: 'float32' },
        pre_processing_function: { format: 'sardine-transform', expression: 'power' },
      }],
      'mlm:output': [{
        name: 'output', tasks: ['enhancement'],
        result: { shape: [1, 1, -1, -1], data_type: 'float32' },
      }],
      'mlm:artifacts': [],
      license: 'CC0-1.0',
      software: 'SARdine (tools/make-demo-onnx.py)',
      'sardine:backend': 'onnx',
      'sardine:strategy': 'tiled',
      'sardine:tile': { size: 256, overlap: 16 },
      'sardine:interaction': 'roi',
      'sardine:params': { modelBase64: SPECKLE_SMOOTH_DEMO_ONNX_B64 },
      provenance: {
        method: 'proof-of-concept: proves lazy ORT load, EP negotiation (webgpu→wasm), tiled execution. Not a trained despeckler — W024 lands that.',
      },
    },
    {
      'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
      id: 'river-ice-unet-l',
      'mlm:name': 'River ice / open water (L-band U-Net)',
      'mlm:architecture': '4-level U-Net, widths (32,64,128,256), 7.77M params',
      'mlm:framework': 'onnx',
      'mlm:tasks': ['pixel-classifier'],
      'mlm:input': [{
        name: 'bands',
        // Co-pol + cross-pol, in this order. HV carries the ice/water
        // separation (rough ice depolarizes, smooth water does not).
        bands: ['HHHH', 'HVHV'],
        input: { shape: [1, 2, -1, -1], dim_order: ['batch', 'channel', 'height', 'width'], data_type: 'float32' },
        pre_processing_function: { format: 'sardine-transform', expression: 'dB' },
      }],
      'mlm:output': [{
        name: 'logits', tasks: ['pixel-classifier'],
        result: { shape: [1, 3, -1, -1], data_type: 'float32' },
        // Channel order is fixed by training (f_water, f_ice, f_mixed).
        'classification:classes': [
          { value: 0, name: 'open water', color_hint: '2b6cb0' },
          { value: 1, name: 'ice', color_hint: 'e8f4f8' },
          { value: 2, name: 'mixed', color_hint: 'd69e2e' },
        ],
      }],
      // Hosted on Hugging Face, pinned to the upload commit (CORS *, Range).
      // sha256 d63d83510c8c68d2596065d47d0ed76d6bcd357dd83dd12557ba239559c66d08
      'mlm:artifacts': [{ href: 'https://huggingface.co/datasets/nicksteiner/sardine-demo-data/resolve/1dad471a86e0aa68c15bcc12b8d55c61cf83cc26/models/river-ice-unet-l.onnx', type: 'application/octet-stream' }],
      license: 'CC-BY-4.0',
      software: 'SARdine (tools/export_unet_onnx.py)',
      'sardine:backend': 'onnx',
      'sardine:strategy': 'tiled',
      // size MUST stay a multiple of 16: four pooling levels floor-divide
      // the tile, and an odd size makes a skip-connection concat fail
      // ("Non concat axis dimensions must match"). 128 is the training tile.
      'sardine:tile': { size: 128, overlap: 16 },
      // NATIVE RESOLUTION ONLY. The net reads speckle texture; a box-filter
      // multilook (even 2×2) smooths it away and the whole reach comes back
      // "open water" (measured: ml1 58% ice → ml2 0% ice on a 99.9%-ice
      // training chip). The ROI extractor honours this cap; strided
      // subsampling would survive 2× but the export path box-filters.
      'sardine:multilook': { max: 1 },
      'sardine:interaction': 'roi',
      provenance: {
        method: 'Trained on PlanetScope-derived dense ice/water labels over Alaska rivers, 2026 breakup; soft 3-class cross-entropy weighted by river-surface validity. Spatial-block split (~25 km) so val/test never share a block with train.',
        trained_on: 'NISAR L2 GCOV HH/HV, 10 m, Alaska breakup 2026',
        checkpoint: 'planet_training/models/unet (30 epochs)',
        metrics: { pixel_acc_confident: 0.923, tile_ice_vs_open_auc: 0.986, tile_ice_mae: 0.059, photo_auc_test_blocks: 0.819 },
        // Standardization (dB mean/std), the finite-data mask channel and
        // the NaN fill are COMPILED INTO the graph, not carried as manifest
        // numbers — the manifest transform vocabulary stops at 'dB', and a
        // silent normalization mismatch is an unreadable failure. Feed the
        // graph two dB bands; it builds its own third channel.
        preprocessing: 'mean/std + validity mask baked into the ONNX graph (see tools/export_unet_onnx.py)',
        caveat: 'L-band HH/HV, native 10 m grid, no multilook (texture cue). Does not transfer to C-band or X-band (Capella/ICEYE) imagery.',
      },
    },
    {
      'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
      id: 'sar-sr-x2-l',
      'mlm:name': 'Super-resolution ×2 (L-band, SAR-native)',
      'mlm:architecture': 'EDSR-style: 8 residual blocks × 48 ch → PixelShuffle(2), 335k params',
      'mlm:framework': 'onnx',
      'mlm:tasks': ['enhancement'],
      'mlm:input': [{
        // One band at a time, any polarization (trained on HH and HV alike).
        name: 'bands', bands: ['ACTIVE'],
        input: { shape: [1, 1, -1, -1], dim_order: ['batch', 'channel', 'height', 'width'], data_type: 'float32' },
        pre_processing_function: { format: 'sardine-transform', expression: 'dB' },
      }],
      'mlm:output': [{
        // Linear power on a grid 2× finer per axis; 0 where the input was nodata.
        name: 'power', tasks: ['enhancement'],
        result: { shape: [1, 1, -1, -1], data_type: 'float32' },
      }],
      // 1.3 MB, shipped with the app (not gitignored like the 31 MB U-Net).
      // ?v= is the weight's sha256 prefix: the IndexedDB weight cache keys on
      // the href, so a retrain MUST change it or browsers keep the old net.
      'mlm:artifacts': [{ href: SAR_SR_X2_HREF, type: 'application/octet-stream' }],
      license: 'CC-BY-4.0',
      software: 'SARdine (tools/train_sar_sr.py)',
      'sardine:backend': 'onnx',
      'sardine:strategy': 'tiled',
      // Tile size/overlap are INPUT pixels.
      'sardine:tile': { size: 128, overlap: 16 },
      // dB sentinel the graph masks (anything below −1000). The backend
      // substitutes it for NaN and pads tiles with it — a zero pad would be
      // 0 dB (bright), and NaN tests are wrong on the WebGPU provider.
      'sardine:nodata': -9999,
      // Training mean. The backend shifts the ROI median here and back, so
      // uncalibrated or oddly scaled data is not clipped by the graph.
      'sardine:levelDb': -15,
      'sardine:scale': 2,
      'sardine:interaction': 'roi',
      provenance: SAR_SR_X2_PROVENANCE,
    },
    {
      'sardine:model': SARDINE_MODEL_SCHEMA_VERSION,
      id: 'real-esrgan-x4',
      'mlm:name': 'Enhance ×4 (Real-ESRGAN, optical)',
      'mlm:architecture': 'SRVGGNetCompact 64 feat × 32 conv, ×4 (realesr-general-x4v3), 1.21M params',
      'mlm:framework': 'onnx',
      'mlm:tasks': ['enhancement'],
      'mlm:input': [{
        name: 'bands', bands: ['ACTIVE'],
        input: { shape: [1, 1, -1, -1], dim_order: ['batch', 'channel', 'height', 'width'], data_type: 'float32' },
        pre_processing_function: { format: 'sardine-transform', expression: 'display' },
      }],
      'mlm:output': [{
        name: 'enhanced', tasks: ['enhancement'],
        result: { shape: [1, 1, -1, -1], data_type: 'float32' },
      }],
      // sha256 3ad41483…; ?v= busts the IndexedDB weight cache on re-export.
      'mlm:artifacts': [{ href: 'models/real-esrgan-x4.onnx?v=3ad41483', type: 'application/octet-stream' }],
      license: 'BSD-3-Clause',
      software: 'Real-ESRGAN (Wang et al. 2021), exported by tools/export_realesrgan_onnx.py',
      'sardine:backend': 'onnx',
      'sardine:strategy': 'tiled',
      'sardine:tile': { size: 128, overlap: 16 },
      'sardine:scale': 4,
      'sardine:nodata': -9999,
      // Treated as an image: ROI stretched 1–99% to [0, 1] in the domain the
      // viewer shows (dB or raw), enhanced, mapped back to source units.
      'sardine:normalize': { percentiles: [1, 99] },
      'sardine:interaction': 'roi',
      provenance: {
        method: 'Pretrained general-purpose image super-resolution network, wrapped for one band: the ROI is stretched 1–99% to grey [0, 1] (in dB when the viewer shows dB), run as RGB, averaged back and un-stretched.',
        trained_on: 'Optical photographs with synthetic degradations (DIV2K / Flickr2K / OST). No SAR.',
        source: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth (sha256 8dc7edb9…)',
        caveat: 'A picture, not a measurement. Suits optical imagery; on SAR it removes speckle as if it were camera noise and invents photo-like texture and edges. Values outside the ROI 1–99% range are clipped. One band at a time (grey), not RGB.',
      },
    },
  ];
}
