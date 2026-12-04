/**
 * WebGPU device manager — singleton adapter/device with graceful fallback.
 *
 * Usage:
 *   import { getDevice, hasWebGPU } from './webgpu-device.js';
 *   if (hasWebGPU()) {
 *     const device = await getDevice();
 *     // use device for compute pipelines
 *   }
 */

let _adapter = null;
let _device = null;
let _devicePromise = null;
let _probed = false;
let _available = false;

/**
 * Probe whether WebGPU is available (synchronous after first call).
 * Does NOT request a device — just checks navigator.gpu existence.
 */
export function hasWebGPU() {
  if (_probed) return _available;
  _probed = true;
  _available = typeof navigator !== 'undefined' && !!navigator.gpu;
  return _available;
}

/**
 * Get (or create) the shared GPUDevice.
 * Reuses a single device for the lifetime of the page; after a device loss
 * the next call creates a fresh one. Anything built on a device (pipelines,
 * bind group layouts) is dead once that device is lost — key such caches on
 * the device object, never on the module.
 * @returns {Promise<GPUDevice>}
 * @throws if WebGPU is not available
 */
export function getDevice() {
  if (_device) return Promise.resolve(_device);
  // One in-flight request: concurrent callers must not each make a device.
  if (!_devicePromise) {
    _devicePromise = createDevice().finally(() => { _devicePromise = null; });
  }
  return _devicePromise;
}

async function createDevice() {
  if (!hasWebGPU()) {
    throw new Error('WebGPU is not supported in this browser');
  }

  // Some setups (software adapters, single-GPU Linux) return null for a
  // high-performance request but do have a default adapter.
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    || await navigator.gpu.requestAdapter();
  if (!adapter) {
    _available = false;
    throw new Error('WebGPU adapter not available');
  }

  // Request device with defaults — no optional features needed for histogram
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupSizeY: 1,
      maxComputeWorkgroupSizeZ: 1,
    },
  });

  // Handle device loss — clear cache so next getDevice() re-creates. Only
  // if this is still the current device: a replaced device's late loss
  // callback must not drop its successor.
  device.lost.then((info) => {
    if (info.reason !== 'destroyed') console.warn('[webgpu] Device lost:', info.message);
    if (_device === device) {
      _device = null;
      _adapter = null;
    }
  });

  _adapter = adapter;
  _device = device;
  return device;
}

/**
 * Run a synchronous block of WebGPU calls and reject if any of them raised
 * a GPU error.
 *
 * WebGPU does not throw on validation or out-of-memory errors: the call
 * returns an invalid object, later commands are dropped, and a readback
 * comes back all zeros. Without this a failed dispatch looks like a nodata
 * result and a try/catch CPU fallback never runs.
 *
 * `fn` must be synchronous (create, encode, submit — no awaits): error
 * scopes are a per-device stack, and holding one open across an await lets
 * concurrent callers pop each other's scopes.
 *
 * @param {GPUDevice} device
 * @param {() => T} fn
 * @returns {Promise<T>} fn's return value, once the scopes come back clean
 * @template T
 */
export async function guarded(device, fn) {
  const filters = ['validation', 'out-of-memory', 'internal'];
  for (const f of filters) device.pushErrorScope(f);
  let out;
  let pops;
  try {
    out = fn();
  } finally {
    pops = filters.map(() => device.popErrorScope());
    for (const pop of pops) pop.catch(() => {});
  }
  const err = (await Promise.all(pops)).find(Boolean);
  if (err) throw new Error(`WebGPU ${err.constructor?.name || 'error'}: ${err.message}`);
  return out;
}

/**
 * Return adapter limits (call after getDevice()).
 */
export function getDeviceLimits() {
  return _device ? _device.limits : null;
}

/**
 * Destroy the cached device (for cleanup / tests).
 */
export function destroyDevice() {
  if (_device) {
    _device.destroy();
    _device = null;
    _adapter = null;
  }
}
