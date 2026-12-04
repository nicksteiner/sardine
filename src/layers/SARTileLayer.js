import { TileLayer } from '@deck.gl/geo-layers';
import { computeRGBBands } from '../utils/sar-composites.js';
import { SARGPULayer } from './SARGPULayer.js';
import { debugLog } from '../utils/debug-log.js';
import { buildHalo, tileSourceRect, rectsTouch } from './tile-halo.js';
import { estimateLocalENL, levelENL } from '../utils/enl-estimate.js';

/** RGB bands of a composite tile, computed once per tile and composite. */
function rgbBandsOf(tileData) {
  if (!tileData._rgbCache || tileData._rgbCache.compositeId !== tileData.compositeId) {
    tileData._rgbCache = {
      compositeId: tileData.compositeId,
      bands: computeRGBBands(tileData.bands, tileData.compositeId, tileData.width),
    };
  }
  return tileData._rgbCache.bands;
}

/** The float bands a tile is drawn from: {R,G,B}, {data}, or null. */
function displayBandsOf(tileData) {
  if (!tileData) return null;
  if (tileData.bands && tileData.compositeId) return rgbBandsOf(tileData);
  if (tileData.data) return { data: tileData.data };
  return null;
}

// Stable ids for tile contents, so a halo is rebuilt only when the set of
// neighbours it was built from changes.
const _contentIds = new WeakMap();
let _nextContentId = 1;
function contentId(obj) {
  let id = _contentIds.get(obj);
  if (!id) { id = _nextContentId++; _contentIds.set(obj, id); }
  return id;
}

/**
 * SARTileLayer - A deck.gl TileLayer specialized for SAR imagery
 *
 * Raw float data is cached in getTileData; rendering (dB, colormap, contrast)
 * is applied in renderSubLayers so prop changes are instant without refetching.
 *
 * Speckle filtering is handled by SARGPULayer via WebGL2 FBO render-to-texture
 * passes — the filter runs entirely on the GPU with no CPU readback.
 * The WebGPU compute path (spatial-filter.js) is retained for the export pipeline.
 *
 * Each tile is filtered on its own texture, so the layer hands SARGPULayer a
 * padded copy with a margin sampled from the loaded neighbours (tile-halo.js).
 * Without it kernels stop at the tile edge and tile boundaries show as seams.
 *
 * The filter's ENL is estimated from the tiles on screen, one value per zoom
 * level (enl-estimate.js): an overview has many more looks than the native
 * grid, and a fixed ENL turns the adaptive filters into a plain mean there.
 */
export class SARTileLayer extends TileLayer {
  static componentName = 'SARTileLayer';

  constructor(props) {
    const {
      getTile,
      getTileData: externalGetTileData,
      bounds,
      contrastLimits = [-25, 0],
      useDecibels = true,
      colormap = 'grayscale',
      reverseColormap = false,
      colormapBand = null,
      gamma = 1.0,
      stretchMode = 'linear',
      rgbSaturation = 1.0,
      colorblindMode = 'off',
      opacity = 1,
      multiLook = false,
      maskInvalid = false,
      maskLayoverShadow = false,
      useCoherenceMask = false,
      coherenceThreshold = 0.3,
      coherenceThresholdMax = 1.0,
      coherenceMaskMode = 0,
      incidenceAngleData = null,
      verticalDisplacement = false,
      valueScale = 1.0, // unit conversion, e.g. λ/4π for phase(rad) → LOS meters
      correctionLayers = null, // {ionosphere, troposphereWet, ...} each {data, width, height}
      enabledCorrections = null, // Set of enabled correction keys
      auxiliaryCoherenceData = null, // {data: Float32Array, width, height} from GUNW
      speckleFilterType = 'none',
      speckleKernelSize = 3,
      pixelMode = false,
      classMode = false,
      classPalette = null,
      classPaletteEntries = 0,
      minZoom,
      maxZoom = 20,
      tileSize = 256,
      ...otherProps
    } = props;

    let computedMinZoom = minZoom;
    if (computedMinZoom === undefined && bounds) {
      const [minX, minY, maxX, maxY] = bounds;
      const maxSpan = Math.max(maxX - minX, maxY - minY);
      // Use negative zoom for large extents so the whole image can be
      // covered by a manageable number of tiles at the outermost zoom level.
      // At minZoom, each tile covers tileSize * 2^(-minZoom) world units.
      computedMinZoom = -Math.ceil(Math.log2(maxSpan / tileSize));
    }
    if (computedMinZoom === undefined) computedMinZoom = -8;

    // No filter suffix in layer ID — filter changes no longer trigger tile re-fetch.
    // Filter params are passed to SARGPULayer and applied via WebGL2 FBO on the GPU.
    const layerId = `${props.id || 'sar-tile-layer'}-${multiLook ? 'ml' : 'nn'}`;

    // Use external getTileData if provided (stable reference from SARViewer),
    // otherwise create a default closure from getTile + multiLook.
    const getTileDataFn = externalGetTileData || (async (tile) => {
      const { bbox } = tile;
      const tileData = await getTile({
        x: tile.index.x,
        y: tile.index.y,
        z: tile.index.z,
        bbox,
        multiLook,
      });
      if (!tileData) return null;
      return tileData;
    });

    super({
      id: layerId,

      // getTileData caches RAW float data (not rendered textures)
      getTileData: getTileDataFn,

      extent: bounds,
      minZoom: computedMinZoom,
      maxZoom,
      tileSize,
      opacity,

      // Force sublayer re-render when rendering or filter params change
      updateTriggers: {
        renderSubLayers: [contrastLimits, useDecibels, colormap, reverseColormap, colormapBand, gamma, stretchMode, rgbSaturation, colorblindMode, maskInvalid, maskLayoverShadow, useCoherenceMask, coherenceThreshold, coherenceThresholdMax, coherenceMaskMode, incidenceAngleData, verticalDisplacement, valueScale, correctionLayers, enabledCorrections, auxiliaryCoherenceData, speckleFilterType, speckleKernelSize, pixelMode, classMode, classPalette, classPaletteEntries, opacity],
      },

      renderSubLayers: (subProps) => {
        const tileData = subProps.data;
        if (!tileData) return null;

        const { bbox } = subProps.tile;
        const tileBounds = bbox.west !== undefined
          ? [bbox.west, bbox.south, bbox.east, bbox.north]
          : [bbox.left, Math.min(bbox.top, bbox.bottom), bbox.right, Math.max(bbox.top, bbox.bottom)];

        // Mask data (if available from tile)
        const maskProps = tileData.mask ? { dataMask: tileData.mask, maskInvalid, maskLayoverShadow } : { maskInvalid: false, maskLayoverShadow: false };

        // Speckle filter props — SARGPULayer handles filtering via WebGL2 FBO.
        // Class-map props ride along here too (single-band only; ignored for RGB).
        const filterProps = {
          speckleFilterType,
          speckleKernelSize,
          filterHalo: subProps._filterHalo || null,
          speckleENL: subProps._speckleENL || 4,
          pixelMode,
          classMode,
          classPalette,
          classPaletteEntries,
        };

        // Dual-pol H/α/γ: pass C2 covariance + coherence — eigendecomp runs in GLSL
        if (tileData.bands && tileData.compositeId === 'dual-pol-h-alpha-gamma') {
          const b = tileData.bands;
          // Coherence texture: use auxiliary GUNW data if available, else zeros
          const cohData = auxiliaryCoherenceData
            ? auxiliaryCoherenceData.data
            : new Float32Array(tileData.width * tileData.height);
          const cohW = auxiliaryCoherenceData ? auxiliaryCoherenceData.width : tileData.width;
          const cohH = auxiliaryCoherenceData ? auxiliaryCoherenceData.height : tileData.height;
          return new SARGPULayer({
            id: `${subProps.id}-gpu-dualpol-halpha`,
            mode: 'dual-pol-h-alpha',
            data: {length: 0},
            dataR: b['HHHH'],          // C11 → unit 0
            dataG: b['HVHV'],          // C22 → unit 1
            dataB: cohData,            // γ (coherence) → unit 2
            dataCov12Re: b['HHHV_re'], // Re(C12) → unit 3
            dataCov12Im: b['HHHV_im'], // Im(C12) → unit 4
            width: tileData.width,
            height: tileData.height,
            bounds: tileBounds,
            contrastLimits,
            useDecibels: false,
            colormap,
            gamma,
            stretchMode,
            rgbSaturation,
            colorblindMode,
            opacity: subProps.opacity,
            // Pass image bounds for UV remapping if coherence is full-extent
            imageBounds: auxiliaryCoherenceData ? bounds : null,
            ...filterProps,
          });
        }

        // H/Alpha/Entropy: pass raw covariance bands directly — eigendecomp runs in GLSL
        if (tileData.bands && tileData.compositeId === 'h-alpha-entropy') {
          const b = tileData.bands;
          return new SARGPULayer({
            id: `${subProps.id}-gpu-halpha`,
            mode: 'h-alpha',
            data: {length: 0},
            dataR: b['HHHH'],          // C11 → unit 0
            dataG: b['HVHV'],          // C22 → unit 1
            dataB: b['VVVV'],          // C33 → unit 2
            dataCov12Re: b['HHHV_re'], // Re(C12) → unit 3
            dataCov12Im: b['HHHV_im'], // Im(C12) → unit 4
            dataCov13Re: b['HHVV_re'], // Re(C13) → unit 5
            dataCov13Im: b['HHVV_im'], // Im(C13) → unit 6
            dataCov23Re: b['HVVV_re'], // Re(C23) → unit 7
            dataCov23Im: b['HVVV_im'], // Im(C23) → unit 8
            width: tileData.width,
            height: tileData.height,
            bounds: tileBounds,
            contrastLimits,
            useDecibels: false,
            colormap,
            gamma,
            stretchMode,
            rgbSaturation,
            colorblindMode,
            opacity: subProps.opacity,
            ...filterProps,
          });
        }

        // RGB composite mode - GPU accelerated (3x R32F textures)
        if (tileData.bands && tileData.compositeId) {
          // Cache computeRGBBands on the tile data — only recompute when
          // bands or compositeId change, not on every visual prop update
          // (contrast, colormap, stretch). This avoids ~65K Float32Array
          // operations per tile on every slider drag.
          const rgbBands = rgbBandsOf(tileData);

          return new SARGPULayer({
            id: `${subProps.id}-gpu-rgb`,
            mode: 'rgb',
            data: {length: 0},  // deck.gl requires non-null data object
            dataR: rgbBands.R,
            dataG: rgbBands.G,
            dataB: rgbBands.B,
            width: tileData.width,
            height: tileData.height,
            bounds: tileBounds,
            mesh: tileData._mesh || null,
            contrastLimits,
            useDecibels,
            colormap,
            reverseColormap,
            gamma,
            stretchMode,
            rgbSaturation,
            colorblindMode,
            opacity,
            ...maskProps,
            ...filterProps,
          });
        } else if (tileData.data) {
          // Auxiliary mask props: coherence (GUNW) or incidence angle (GCOV)
          const cohProps = tileData.coherenceData ? {
            dataCoherence: tileData.coherenceData,
            coherenceWidth: tileData.width,
            coherenceHeight: tileData.height,
            useCoherenceMask,
            coherenceThreshold,
            coherenceThresholdMax,
            coherenceMaskMode,
          } : (incidenceAngleData ? {
            dataCoherence: incidenceAngleData.data,
            coherenceWidth: incidenceAngleData.width,
            coherenceHeight: incidenceAngleData.height,
            useCoherenceMask,
            coherenceThreshold,
            coherenceThresholdMax,
            coherenceMaskMode,
          } : {});

          // Incidence angle props for vertical displacement correction
          // Incidence angle is a full-extent grid — needs imageBounds for UV remap
          const incProps = (verticalDisplacement && incidenceAngleData) ? {
            dataIncidence: incidenceAngleData.data,
            incidenceWidth: incidenceAngleData.width,
            incidenceHeight: incidenceAngleData.height,
            verticalDisplacement,
            imageBounds: bounds,
          } : {};

          // Phase correction props — ionosphere is per-tile; cube corrections are full-extent
          const corProps = {};
          if (enabledCorrections?.size > 0) {
            // Ionosphere: per-tile data (same grid as phase), fetched in getTileData
            if (enabledCorrections.has('ionosphere') && tileData.ionosphereData) {
              corProps.dataCorIono = tileData.ionosphereData;
              corProps.corIonoWidth = tileData.width;
              corProps.corIonoHeight = tileData.height;
              corProps.corIono = true;
              // Debug: log first tile's iono stats
              if (subProps.tile.index.x === 0 && subProps.tile.index.y === 0) {
                const d = tileData.ionosphereData;
                let min = Infinity, max = -Infinity, nanCount = 0;
                for (let i = 0; i < d.length; i++) {
                  if (isNaN(d[i])) { nanCount++; continue; }
                  if (d[i] < min) min = d[i];
                  if (d[i] > max) max = d[i];
                }
                debugLog(`[SARTileLayer] iono tile(0,0): min=${min.toFixed(3)} max=${max.toFixed(3)} nan=${nanCount}/${d.length}`);
                const pd = tileData.data;
                let pmin = Infinity, pmax = -Infinity, pnan = 0;
                for (let i = 0; i < pd.length; i++) {
                  if (isNaN(pd[i])) { pnan++; continue; }
                  if (pd[i] < pmin) pmin = pd[i];
                  if (pd[i] > pmax) pmax = pd[i];
                }
                debugLog(`[SARTileLayer] phase tile(0,0): min=${pmin.toFixed(3)} max=${pmax.toFixed(3)} nan=${pnan}/${pd.length}`);
              }
            }
            // Full-extent cube corrections: tropo, SET, ramp — need imageBounds for UV remap
            if (correctionLayers) {
              const cubeMap = {
                troposphereWet: { data: 'dataCorTropo', w: 'corTropoWidth', h: 'corTropoHeight', flag: 'corTropo' },
                troposphereHydrostatic: { data: 'dataCorTropo', w: 'corTropoWidth', h: 'corTropoHeight', flag: 'corTropo' },
                solidEarthTides: { data: 'dataCorSET', w: 'corSETWidth', h: 'corSETHeight', flag: 'corSET' },
                planarRamp: { data: 'dataCorRamp', w: 'corRampWidth', h: 'corRampHeight', flag: 'corRamp' },
              };
              for (const key of enabledCorrections) {
                const slot = cubeMap[key];
                const layer = correctionLayers[key];
                if (slot && layer?.data) {
                  corProps[slot.data] = layer.data;
                  corProps[slot.w] = layer.width;
                  corProps[slot.h] = layer.height;
                  corProps[slot.flag] = true;
                }
              }
            }
            // Pass full image bounds for UV remapping of full-extent corrections
            if (bounds) corProps.imageBounds = bounds;
            // Debug: log which corrections are active and their stats
            if (subProps.tile.index.x === 0 && subProps.tile.index.y === 0) {
              const active = Object.entries(corProps).filter(([k, v]) => k.startsWith('cor') && v === true).map(([k]) => k);
              debugLog(`[SARTileLayer] corrections active:`, active, 'imageBounds:', bounds);
              for (const [k, v] of Object.entries(corProps)) {
                if (v instanceof Float32Array) {
                  let mn = Infinity, mx = -Infinity, nn = 0;
                  for (let i = 0; i < Math.min(v.length, 10000); i++) {
                    if (isNaN(v[i])) { nn++; continue; }
                    if (v[i] < mn) mn = v[i];
                    if (v[i] > mx) mx = v[i];
                  }
                  debugLog(`[SARTileLayer] ${k}: min=${mn.toFixed(3)} max=${mx.toFixed(3)} nan=${nn}`);
                }
              }
            }
          }

          return new SARGPULayer({
            id: `${subProps.id}-gpu`,
            data: tileData.data,  // Raw Float32Array - uploaded as R32F texture
            width: tileData.width,
            height: tileData.height,
            bounds: tileBounds,
            mesh: tileData._mesh || null,
            contrastLimits,
            useDecibels,
            colormap,
            reverseColormap,
            colormapBand,
            gamma,
            stretchMode,
            opacity,
            valueScale,
            ...maskProps,
            ...filterProps,
            ...cohProps,
            ...incProps,
            ...corProps,
          });
        } else {
          return null;
        }
      },

      ...otherProps,

      // Read by the halo methods below.
      _haloPad: props.tileHalo !== false && speckleFilterType && speckleFilterType !== 'none'
        ? (Math.max(3, Math.min(15, speckleKernelSize | 1)) - 1) / 2 : 0,
    });
  }

  renderSubLayers(props) {
    const halfK = this.props._haloPad;
    if (!halfK || !props.data) return super.renderSubLayers(props);
    const z = props.tile.index?.z;
    const enlByZ = this._enlByZ();
    if (!(z in enlByZ)) enlByZ[z] = this._levelENL(z);
    return super.renderSubLayers({
      ...props,
      _filterHalo: this._haloFor(props.tile, props.data, halfK),
      _speckleENL: enlByZ[z],
    });
  }

  /** ENL in use per zoom level; lives in layer state so it survives re-renders. */
  _enlByZ() {
    if (!this.state._enlByZ) this.state._enlByZ = {};
    return this.state._enlByZ;
  }

  /** ENL for a zoom level from the loaded tiles' data (4 if none can be estimated). */
  _levelENL(z) {
    const estimates = [];
    for (const t of this.state.tileset?.tiles || []) {
      const c = t.content;
      if (!c || t.index?.z !== z) continue;
      if (c._enlEstimate === undefined) {
        // First display band: for composites that is a power band; ratio and
        // decomposition bands are filtered with the same value.
        const bands = displayBandsOf(c);
        const band = bands && (bands.data || bands.R);
        c._enlEstimate = band ? estimateLocalENL(band, c.width, c.height) : null;
      }
      estimates.push(c._enlEstimate);
    }
    return levelENL(estimates);
  }

  // A neighbour arriving changes the margin of the tiles around it: let those
  // re-render (a halo is rebuilt only if its neighbour set changed).
  // It can also move the level's ENL, which every tile of the level shares.
  _onTileLoad(tile) {
    super._onTileLoad(tile);
    const halfK = this.props._haloPad;
    if (!halfK || !tile.content) return;
    const z = tile.index?.z;
    const enlByZ = this._enlByZ();
    const enl = this._levelENL(z);
    const enlChanged = enlByZ[z] !== enl;
    if (enlChanged) {
      debugLog(`[SARTileLayer] speckle ENL at z=${z}: ${enlByZ[z] ?? '—'} → ${enl.toFixed(1)}`);
      enlByZ[z] = enl;
    }
    const rect = tileSourceRect(tile, tile.content);
    for (const t of this.state.tileset?.tiles || []) {
      if (t === tile || !t.content || t.index?.z !== z) continue;
      if (enlChanged) { t.layers = null; continue; }
      const g = rect && this._haloGeometry(t, t.content, halfK);
      if (g && rectsTouch(g.rect, rect, g.marginX, g.marginY)) t.layers = null;
    }
  }

  /** A tile's source rect, tap spacing and margin (texels and rect units). */
  _haloGeometry(tile, tileData, halfK) {
    const rect = tileSourceRect(tile, tileData);
    const { width, height } = tileData;
    if (!rect || !width || !height) return null;
    const step = (tileData._texelOversample || [1, 1]).map((v) => (Number.isFinite(v) && v > 1 ? v : 1));
    // Bounded: a sliver tile at the image edge can be oversampled many times.
    const pad = step.map((v) => Math.min(96, Math.ceil(halfK * v)));
    return {
      rect, step, pad,
      marginX: Math.abs(rect.x1 - rect.x0) / width * pad[0],
      marginY: Math.abs(rect.y1 - rect.y0) / height * pad[1],
    };
  }

  /**
   * The tile's bands with a margin sampled from same-zoom neighbours, as
   * {pad, step, width, height, bands}. Cached on the tile data. Null when the
   * filter can run on the tile as it is: no neighbour loaded and unit taps.
   */
  _haloFor(tile, tileData, halfK) {
    const bands = displayBandsOf(tileData);
    const g = bands && this._haloGeometry(tile, tileData, halfK);
    if (!g) return null;
    const { width, height } = tileData;

    const neighbors = [];
    for (const t of this.state.tileset?.tiles || []) {
      const c = t.content;
      if (t === tile || !c || c === tileData || t.index?.z !== tile.index?.z) continue;
      const r = tileSourceRect(t, c);
      if (!r || !c.width || !c.height || !rectsTouch(g.rect, r, g.marginX, g.marginY)) continue;
      const b = displayBandsOf(c);
      if (b) neighbors.push({ content: c, bands: b, rect: r });
    }

    const key = `${g.pad}|${tileData.compositeId || ''}|${neighbors.map((n) => contentId(n.content)).sort((a, b) => a - b).join(',')}`;
    if (tileData._haloCache?.key === key) return tileData._haloCache.halo;

    let halo = null;
    if (neighbors.length || g.step[0] > 1 || g.step[1] > 1) {
      const padded = {};
      for (const name of Object.keys(bands)) {
        padded[name] = buildHalo(
          { data: bands[name], width, height, rect: g.rect },
          neighbors.filter((n) => n.bands[name]).map((n) => ({
            data: n.bands[name], width: n.content.width, height: n.content.height, rect: n.rect,
          })),
          g.pad[0], g.pad[1],
        );
      }
      halo = { pad: g.pad, step: g.step, width: width + 2 * g.pad[0], height: height + 2 * g.pad[1], bands: padded };
    }
    tileData._haloCache = { key, halo };
    return halo;
  }
}

export default SARTileLayer;
