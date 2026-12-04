/**
 * GPU histogram computation via WebGPU compute shaders.
 *
 * Two-pass architecture:
 *   Pass 1 (reduce): parallel min/max reduction using workgroup shared memory
 *   Pass 2 (bin):    each workgroup bins into shared memory, then adds its
 *                    counts into one 256-bin storage buffer
 *
 * Returns the same shape as computeChannelStats() from stats.js:
 *   { bins, min, max, mean, binWidth, count, p2, p98 }
 */

import { getDevice, hasWebGPU, guarded } from './webgpu-device.js';

const NUM_BINS = 256;
const WORKGROUP_SIZE = 256;

// ── WGSL Shaders ────────────────────────────────────────────────────────────

const reduceShader = /* wgsl */ `
// Pass 1: parallel min/max/sum/count reduction.
// Each workgroup reduces WORKGROUP_SIZE elements, writes partial results
// to an output buffer. CPU does the final reduction over workgroup results.

struct Params {
  count: u32,        // number of elements in input
  useDecibels: u32,  // 1 = apply 10*log10
  _pad0: u32,
  _pad1: u32,
};

struct ReduceResult {
  rMin: f32,
  rMax: f32,
  rSum: f32,
  rCount: u32,
};

@group(0) @binding(0) var<storage, read> inputData: array<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> results: array<ReduceResult>;

var<workgroup> sMin: array<f32, ${WORKGROUP_SIZE}>;
var<workgroup> sMax: array<f32, ${WORKGROUP_SIZE}>;
var<workgroup> sSum: array<f32, ${WORKGROUP_SIZE}>;
var<workgroup> sCount: array<u32, ${WORKGROUP_SIZE}>;

fn toValue(raw: f32) -> f32 {
  if (params.useDecibels == 1u) {
    return 10.0 * log2(max(raw, 1e-10)) * 0.30103;
  }
  return raw;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn reduceMain(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
) {
  let idx = gid.x;
  let local = lid.x;

  // Initialize shared memory
  sMin[local] = 3.402823e+38;  // FLT_MAX
  sMax[local] = -3.402823e+38;
  sSum[local] = 0.0;
  sCount[local] = 0u;

  if (idx < params.count) {
    let raw = inputData[idx];
    // skip nodata (zero, negative, NaN); in dB also below-noise clamps
    // (DB_NOISE_FLOOR_POWER in utils/stats.js)
    if (raw > select(0.0, 1e-6, params.useDecibels == 1u)) {
      let val = toValue(raw);
      sMin[local] = val;
      sMax[local] = val;
      sSum[local] = val;
      sCount[local] = 1u;
    }
  }

  workgroupBarrier();

  // Tree reduction within workgroup
  for (var stride = ${WORKGROUP_SIZE / 2}u; stride > 0u; stride >>= 1u) {
    if (local < stride) {
      if (sCount[local + stride] > 0u) {
        if (sCount[local] == 0u) {
          sMin[local] = sMin[local + stride];
          sMax[local] = sMax[local + stride];
        } else {
          sMin[local] = min(sMin[local], sMin[local + stride]);
          sMax[local] = max(sMax[local], sMax[local + stride]);
        }
        sSum[local] += sSum[local + stride];
        sCount[local] += sCount[local + stride];
      }
    }
    workgroupBarrier();
  }

  // Thread 0 writes workgroup result
  if (local == 0u) {
    results[wid.x] = ReduceResult(sMin[0], sMax[0], sSum[0], sCount[0]);
  }
}
`;

const histogramShader = /* wgsl */ `
// Pass 2: histogram binning with workgroup-local accumulation.
// Each workgroup accumulates into shared memory first, then adds its
// non-empty bins into the final histogram. This keeps global atomic
// traffic at O(workgroups × occupied bins) instead of O(elements).

struct Params {
  count: u32,
  useDecibels: u32,
  rangeMin: f32,
  rangeMax: f32,
};

@group(0) @binding(0) var<storage, read> inputData: array<f32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> finalBins: array<atomic<u32>, ${NUM_BINS}>;

var<workgroup> localBins: array<atomic<u32>, ${NUM_BINS}>;

fn toValue(raw: f32) -> f32 {
  if (params.useDecibels == 1u) {
    return 10.0 * log2(max(raw, 1e-10)) * 0.30103;
  }
  return raw;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn histMain(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  // Zero local bins — each thread zeros one bin (WORKGROUP_SIZE >= NUM_BINS)
  if (lid.x < ${NUM_BINS}u) {
    atomicStore(&localBins[lid.x], 0u);
  }
  workgroupBarrier();

  // Bin into workgroup-local shared memory
  let idx = gid.x;
  if (idx < params.count) {
    let raw = inputData[idx];
    // skip nodata (zero, negative, NaN); in dB also below-noise clamps
    // (DB_NOISE_FLOOR_POWER in utils/stats.js)
    if (raw > select(0.0, 1e-6, params.useDecibels == 1u)) {
      let val = toValue(raw);
      let range = params.rangeMax - params.rangeMin;
      if (range > 0.0) {
        var bin = i32(floor((val - params.rangeMin) / range * f32(${NUM_BINS})));
        bin = max(0, min(${NUM_BINS - 1}, bin));
        atomicAdd(&localBins[bin], 1u);
      }
    }
  }

  workgroupBarrier();

  // Add this workgroup's bins into the final histogram
  if (lid.x < ${NUM_BINS}u) {
    let count = atomicLoad(&localBins[lid.x]);
    if (count > 0u) {
      atomicAdd(&finalBins[lid.x], count);
    }
  }
}
`;

// ── Pipeline Cache ──────────────────────────────────────────────────────────

let _reducePipeline = null;
let _histPipeline = null;
let _pipelineDevice = null;

async function ensurePipelines(device) {
  if (_pipelineDevice === device && _reducePipeline && _histPipeline) return;

  const make = (code, entryPoint) => device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code }), entryPoint },
  });
  // Kept only if both compiled (see guarded()).
  const [reduce, hist] = await guarded(device, () => [
    make(reduceShader, 'reduceMain'),
    make(histogramShader, 'histMain'),
  ]);
  _reducePipeline = reduce;
  _histPipeline = hist;
  _pipelineDevice = device;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Compute histogram of Float32 SAR data on the GPU.
 *
 * @param {Float32Array} data - Raw SAR amplitude data
 * @param {Object} opts
 * @param {boolean} opts.useDecibels - Apply 10*log10 conversion (default true)
 * @returns {Promise<Object|null>} { bins, min, max, mean, binWidth, count, p2, p98 }
 *   with 256 bins; null when there is no valid data
 * @throws on a GPU error (callers fall back to CPU)
 */
export async function computeHistogramGPU(data, { useDecibels = true } = {}) {
  if (!hasWebGPU()) {
    throw new Error('WebGPU not available');
  }

  const device = await getDevice();
  await ensurePipelines(device);
  const reducePipeline = _reducePipeline;
  const histPipeline = _histPipeline;

  const elementCount = data.length;
  const numWorkgroups = Math.ceil(elementCount / WORKGROUP_SIZE);
  const reduceResultSize = numWorkgroups * 16; // 4 floats/uints × 4 bytes

  const buffers = [];
  const make = (size, usage) => {
    const buf = device.createBuffer({ size, usage });
    buffers.push(buf);
    return buf;
  };
  const uniform = (bytes) => {
    const buf = make(bytes.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(buf, 0, bytes);
    return buf;
  };
  // One compute dispatch, then copy `result` into `readback`.
  const dispatch = (pipeline, entries, result, readback, size) => {
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: entries.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(numWorkgroups);
    pass.end();
    encoder.copyBufferToBuffer(result, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
  };

  try {
    // ── Pass 1: Min/Max/Sum/Count reduction ─────────────────────────────
    let inputBuffer;
    const reduceReadBuffer = await guarded(device, () => {
      inputBuffer = make(data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(inputBuffer, 0, data);
      const result = make(reduceResultSize, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const readback = make(reduceResultSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const params = uniform(new Uint32Array([elementCount, useDecibels ? 1 : 0, 0, 0]));
      dispatch(reducePipeline, [inputBuffer, params, result], result, readback, reduceResultSize);
      return readback;
    });

    await reduceReadBuffer.mapAsync(GPUMapMode.READ);
    const reduceData = new Float32Array(reduceReadBuffer.getMappedRange().slice(0));
    reduceReadBuffer.unmap();

    // Final reduction on CPU (over workgroup partial results)
    const reduceCounts = new Uint32Array(reduceData.buffer); // rCount is a u32
    let globalMin = Infinity;
    let globalMax = -Infinity;
    let globalSum = 0;
    let globalCount = 0;

    for (let i = 0; i < numWorkgroups; i++) {
      const base = i * 4;
      const rCount = reduceCounts[base + 3];
      if (rCount > 0) {
        globalMin = Math.min(globalMin, reduceData[base + 0]);
        globalMax = Math.max(globalMax, reduceData[base + 1]);
        globalSum += reduceData[base + 2];
        globalCount += rCount;
      }
    }

    if (globalCount === 0) return null;

    const globalMean = globalSum / globalCount;

    // ── Pass 2: histogram binning ───────────────────────────────────────
    // New buffers are zero-filled, so the bins start at 0.
    const finalReadBuffer = await guarded(device, () => {
      const bins = make(NUM_BINS * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const readback = make(NUM_BINS * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const paramsData = new ArrayBuffer(16);
      new Uint32Array(paramsData, 0, 2).set([elementCount, useDecibels ? 1 : 0]);
      new Float32Array(paramsData, 8, 2).set([globalMin, globalMax]);
      const params = uniform(paramsData);
      dispatch(histPipeline, [inputBuffer, params, bins], bins, readback, NUM_BINS * 4);
      return readback;
    });

    await finalReadBuffer.mapAsync(GPUMapMode.READ);
    const binsU32 = new Uint32Array(finalReadBuffer.getMappedRange().slice(0));
    finalReadBuffer.unmap();

    return summarize(binsU32, globalMin, globalMax, globalMean, globalCount);
  } finally {
    for (const buf of buffers) buf.destroy();
  }
}

/** Percentiles and the stats.js result shape from the 256 GPU bins. */
function summarize(binsU32, globalMin, globalMax, globalMean, globalCount) {
  const numBins = NUM_BINS;
  // ── Percentile walk (CPU — trivial on 256 bins) ───────────────────────
  const binWidth = (globalMax - globalMin) / numBins;
  const p2Target = Math.floor(0.02 * globalCount);
  const p98Target = Math.min(Math.floor(0.98 * globalCount), globalCount - 1);
  let cumulative = 0;
  let p2 = globalMin;
  let p98 = globalMax;
  let foundP2 = false;

  for (let b = 0; b < numBins; b++) {
    cumulative += binsU32[b];
    if (!foundP2 && cumulative > p2Target) {
      p2 = globalMin + b * binWidth;
      foundP2 = true;
    }
    if (cumulative > p98Target) {
      p98 = globalMin + (b + 1) * binWidth;
      break;
    }
  }

  // Convert bins to regular Array for compatibility with existing Histogram.jsx
  const bins = Array.from(binsU32);

  return {
    bins,
    min: globalMin,
    max: globalMax,
    mean: globalMean,
    binWidth,
    count: globalCount,
    p2,
    p98,
  };
}
