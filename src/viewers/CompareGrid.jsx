import React, {
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect,
  useImperativeHandle,
  forwardRef,
} from 'react';
import { GeoJsonLayer } from '@deck.gl/layers';
import { COORDINATE_SYSTEM } from '@deck.gl/core';
import { SARViewer } from './SARViewer.jsx';
import { OpticalPeekLayer } from '../layers/OpticalPeekLayer.js';
import { loadLocalTIFs } from '../loaders/cog-loader.js';
import {
  loadNISARGCOV, listNISARDatasets, listNISARDatasetsFromUrl, loadNISARGCOVFromUrl,
} from '../loaders/nisar-loader.js';
import { autoContrastWithDbDetect, sampleViewportStats, toDb } from '../utils/stats.js';
import { reprojectBbox } from '../utils/roi-subset.js';
import { label as labelColor } from '../utils/colormap.js';

/**
 * CompareGrid — load up to 4 GeoTIFF/COG files into an adaptive grid of GPU
 * SARViewer panels that all track the same area (synced pan/zoom).
 *
 * Layout: 1 → full, 2 → side-by-side, 3-4 → 2×2.
 * Each panel keeps its own contrast / colormap / dB toggle, computed
 * independently from its data, while sharing one world-coordinate viewState.
 *
 * Per-panel SARViewer refs are exposed via the imperative handle so the parent
 * can stitch all panels into a single figure PNG (exportFigureGrid).
 *
 * Files over different areas/CRS only co-register where their bounds overlap —
 * the shared view fits the union of all panel bounds.
 */

const MAX_PANELS = 4;
const COLORMAPS = ['grayscale', 'sardine', 'viridis', 'inferno', 'plasma', 'magma', 'cividis', 'turbo', 'rdbu', 'diverging'];
const STRETCH_MODE_KEYS = ['linear', 'sqrt', 'cbrt', 'log', 'gamma', 'sigmoid'];
// Chip swatch colors — mirror the overlay layer line colors (see overlayLayers).
const OVERLAY_CHIP_COLORS = ['#ffc800', '#00c8ff', '#ff64c8', '#64ff64', '#ff8c00'];

let panelSeq = 0;
const nextPanelId = () => `cmp-panel-${++panelSeq}`;

/**
 * Build a 256×3 packed-RGB class palette for a categorical raster.
 *
 * Prefers the GeoTIFF's embedded color table (authored land-cover colors,
 * etc.). When absent, synthesizes distinct colors from the deterministic
 * `label` colormap so any integer-class raster still renders one color per
 * class. Index 0 stays black (background — masked to transparent in-shader).
 *
 * @param {{ entries:number, rgb:Uint8Array } | null} colorTable
 * @returns {{ palette: Uint8Array, entries: number }}
 */
export function buildClassPalette(colorTable) {
  if (colorTable?.rgb) return { palette: colorTable.rgb, entries: colorTable.entries };
  const palette = new Uint8Array(256 * 3);
  for (let i = 1; i < 256; i++) {
    const [r, g, b] = labelColor(i / 255);
    palette[i * 3 + 0] = r;
    palette[i * 3 + 1] = g;
    palette[i * 3 + 2] = b;
  }
  return { palette, entries: 256 };
}

/**
 * Build an initial class legend from the GeoTIFF's embedded class names +
 * palette, so a class panel shows its legend the instant it loads (before the
 * viewport tile-scan runs). Returns null when there are no class names.
 * @param {{[index:number]:string}|null} classNames
 * @param {Uint8Array|null} palette  256×3 packed RGB
 */
export function seedLegendFromNames(classNames, palette) {
  if (!classNames) return null;
  const values = Object.keys(classNames)
    .map(Number)
    .filter((v) => Number.isFinite(v) && v > 0 && v <= 255)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const items = values.map((cls) => ({
    value: cls,
    color: palette ? [palette[cls * 3], palette[cls * 3 + 1], palette[cls * 3 + 2]] : [128, 128, 128],
    name: classNames[cls] || `Class ${cls}`,
  }));
  return { items, truncated: false };
}

const H5_RE = /\.(h5|hdf5|he5)$/i;
const TIF_RE = /\.(tif|tiff)$/i;

/**
 * Re-frame a loaded source so its deck.gl render quad lives in GEOGRAPHIC
 * coordinates (the file's geoBounds / worldBounds) instead of its own pixel
 * grid ([0,0,W,H]).
 *
 * WHY: every SARdine source renders into `bounds` = [0,0,width,height] — pixel
 * space — and its getTile() interprets the incoming deck.gl bbox as pixel
 * coordinates. That is fine for a single viewer (the pixel grid IS the world),
 * but CompareGrid shares ONE viewState across panels. When two files cover the
 * same ground at different resolutions (e.g. 20 m @5490² vs 10 m @10980²), their
 * pixel boxes differ in size, so the shared view overlays a 10980-wide box on a
 * 5490-wide box and the panels do not co-register.
 *
 * The fix: give each panel a geographic render frame (same CRS + real extent =
 * true overlap) and wrap getTile so the geo-bbox deck.gl now passes is mapped
 * back to the panel's own pixel-space bbox before hitting the underlying loader.
 * All overlays (ScaleBar, ROIOverlay, CoordinateGrid, legend/auto-stretch region
 * math) read `bounds` + imageWidth/Height with a linear pixel↔world map, so they
 * keep working unchanged — and the ScaleBar/coords become geographically correct.
 *
 * Panels still only visually co-register where their footprints overlap AND
 * share a CRS; mismatched CRS is not reprojected (documented limitation).
 *
 * @param {object} source  loadLocalTIF/loadNISARGCOV result
 * @returns {object} same source with geographic `bounds` + wrapped getTile,
 *   or the source unchanged if it has no usable geo extent.
 */
function geoFrameSource(source) {
  const geo = source?.worldBounds || source?.geoBounds;
  const w = source?.sourceWidth || source?.width;
  const h = source?.sourceHeight || source?.height;
  if (!geo || geo.length !== 4 || !(w > 0) || !(h > 0)) return source;

  const [gMinX, gMinY, gMaxX, gMaxY] = geo;
  const gSpanX = gMaxX - gMinX;
  const gSpanY = gMaxY - gMinY;
  // Degenerate extent (missing georeferencing) — leave in pixel space.
  if (!(Math.abs(gSpanX) > 0) || !(Math.abs(gSpanY) > 0)) return source;

  const origGetTile = source.getTile;
  const wrappedGetTile = origGetTile
    ? async (params) => {
        const bbox = params?.bbox;
        // Only geo bboxes carry left/right/top/bottom (OrthographicView). Map
        // each geo edge to the panel's pixel-space world rectangle, where the
        // underlying getTile expects: X ∈ [0,width] (columns) and world-Y ∈
        // [0,height] running bottom→top (it flips to rows via height - Y).
        if (bbox && bbox.left !== undefined) {
          const gx0 = Math.min(bbox.left, bbox.right);
          const gx1 = Math.max(bbox.left, bbox.right);
          const gy0 = Math.min(bbox.top, bbox.bottom);
          const gy1 = Math.max(bbox.top, bbox.bottom);
          const pxbbox = {
            left: ((gx0 - gMinX) / gSpanX) * w,
            right: ((gx1 - gMinX) / gSpanX) * w,
            bottom: ((gy0 - gMinY) / gSpanY) * h,
            top: ((gy1 - gMinY) / gSpanY) * h,
          };
          return origGetTile({ ...params, bbox: pxbbox });
        }
        return origGetTile(params);
      }
    : origGetTile;

  return {
    ...source,
    getTile: wrappedGetTile,
    bounds: [gMinX, gMinY, gMaxX, gMaxY], // geographic render frame (shared)
    pixelBounds: [0, 0, w, h],            // original pixel extent (for reference)
  };
}

/**
 * dB auto-contrast from NISAR metadata stats (mean ± 2·std), matching
 * app/main.jsx's NISAR path. Falls back to a sane dB range.
 */
function nisarAutoContrast(stats) {
  if (stats?.mean_value > 0 && stats?.sample_stddev > 0) {
    const meanDb = toDb(stats.mean_value, 0);
    const stdDb = Math.abs(toDb(stats.sample_stddev / stats.mean_value, 0));
    return [Math.round(meanDb - 2 * stdDb), Math.round(meanDb + 2 * stdDb)];
  }
  return [-25, 0];
}

/** Build a viewState centred on a world-coordinate rect (assumes ~1000px viewport). */
function viewStateForRect(minX, minY, maxX, maxY) {
  const maxSpan = Math.max(maxX - minX, maxY - minY) || 1;
  return {
    target: [(minX + maxX) / 2, (minY + maxY) / 2],
    zoom: Math.log2(1000 / maxSpan),
    minZoom: -15,
    maxZoom: 25,
  };
}

/**
 * Fit a viewState to the union of panel bounds (assumes ~1000px viewport).
 *
 * When `bbox4326` is given (?bbox=/?wkt= deep link), fit to that region instead:
 * it is reprojected from WGS84 into the panels' CRS (panels render in their
 * file's CRS after geoFrameSource), then intersected with the scene so an
 * off-scene bbox falls back to the full extent rather than an empty view.
 *
 * @param {Array} panels
 * @param {number[]|null} [bbox4326] — [west, south, east, north] in EPSG:4326
 */
function fitViewState(panels, bbox4326 = null) {
  const withBounds = panels.filter((p) => p.source?.bounds);
  if (withBounds.length === 0) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of withBounds) {
    const [a, b, c, d] = p.source.bounds;
    minX = Math.min(minX, a);
    minY = Math.min(minY, b);
    maxX = Math.max(maxX, c);
    maxY = Math.max(maxY, d);
  }

  if (Array.isArray(bbox4326) && bbox4326.length === 4) {
    // All panels share a CRS in practice (mixed-CRS grids don't co-register
    // anyway); take it from the first panel that reports one.
    const crs = withBounds.find((p) => p.source?.crs)?.source.crs || 'EPSG:4326';
    try {
      const [rMinX, rMinY, rMaxX, rMaxY] = reprojectBbox(bbox4326, crs);
      // Clamp to the scene — a bbox that misses entirely would zoom to nowhere.
      const cMinX = Math.max(rMinX, minX), cMaxX = Math.min(rMaxX, maxX);
      const cMinY = Math.max(rMinY, minY), cMaxY = Math.min(rMaxY, maxY);
      if (cMaxX > cMinX && cMaxY > cMinY) return viewStateForRect(cMinX, cMinY, cMaxX, cMaxY);
      console.warn('[CompareGrid] bbox= does not intersect the panels — showing full extent.');
    } catch (e) {
      console.warn(`[CompareGrid] Could not reproject bbox= to ${crs}: ${e.message}`);
    }
  }

  return viewStateForRect(minX, minY, maxX, maxY);
}

/** Grid template (cols, rows) for n panels. */
function gridTemplate(n) {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  return { cols: 2, rows: 2 }; // 3 or 4
}

export const CompareGrid = forwardRef(function CompareGrid(
  { initialFiles = null, initialUrls = null, initialBbox = null, onStatus = () => {}, onExport = null,
    figureTheme = 'publication', onFigureThemeChange = null, style = {} },
  ref
) {
  // panel: {id, name, source, contrastLimits, colormap, useDecibels, stretchMode, gamma}
  const [panels, setPanels] = useState([]);
  // Mirror of `panels` for handlers that must read latest state without
  // depending on it (keeps those useCallbacks stable so React.memo holds).
  const panelsRef = useRef(panels);
  panelsRef.current = panels;
  const [viewState, setViewState] = useState(null);
  const [syncViews, setSyncViews] = useState(true);
  const [syncColormap, setSyncColormap] = useState(false);
  const [loading, setLoading] = useState(false);
  // Vector overlays (WGS84 GeoJSON), shown on every panel: [{id, name, data}]
  const [overlays, setOverlays] = useState([]);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef(null);

  // Per-panel SARViewer refs (for canvas capture on export), keyed by panel id.
  const panelRefs = useRef(new Map());
  const setPanelRef = useCallback((id, el) => {
    if (el) panelRefs.current.set(id, el);
    else panelRefs.current.delete(id);
  }, []);

  // Expose panel data + refs so the parent can build a stitched figure.
  useImperativeHandle(ref, () => ({
    getPanels: () =>
      panels.map((p) => ({
        ...p,
        viewer: panelRefs.current.get(p.id) || null,
      })),
    getViewState: () => viewState,
    addFiles: (files) => loadFiles(files),
    clear: () => setPanels([]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }));

  /** Append a fully-built panel, reserving its slot immediately. */
  // NISAR sources paint a coarse first pass and refine in the background;
  // without a version bump the panel would keep showing the coarse tiles.
  const wireRefine = useCallback((id, source) => {
    if (!source || !('onRefine' in source)) return;
    source.onRefine = () => setPanels((prev) => prev.map((p) => (
      p.id === id && p.source === source ? { ...p, tileVersion: (p.tileVersion || 0) + 1 } : p)));
  }, []);

  const addPanel = useCallback((panel) => {
    panelRefs.current.set(panel.id, null); // reserve slot (cap holds under concurrency)
    wireRefine(panel.id, panel.source);
    setPanels((prev) => [...prev, panel]);
  }, [wireRefine]);

  /** Load one GeoTIFF/COG as a panel. */
  const loadCOGPanel = useCallback(
    async (file) => {
      const raw = await loadLocalTIFs([file]);
      const { useDecibels, contrastLimits } = autoContrastWithDbDetect(raw.data);
      // Re-frame into geographic coords so panels co-register across resolutions.
      const data = geoFrameSource(raw);
      // Class-map rendering: auto-enable when the file has an embedded color
      // table or its values look like integer labels. Palette prefers the
      // embedded table, falling back to deterministic label colors.
      const isCategorical = !!data.isCategorical;
      const { palette, entries } = isCategorical
        ? buildClassPalette(data.colorTable)
        : { palette: null, entries: 0 };
      addPanel({
        id: nextPanelId(), name: file.name, kind: 'cog', file, source: data,
        contrastLimits, colormap: 'grayscale', useDecibels, stretchMode: 'linear', gamma: 1.0,
        classMode: isCategorical, classPalette: palette, classPaletteEntries: entries,
        hasClasses: isCategorical, hasColorTable: !!data.colorTable,
        classNames: data.classNames || null, classLegend: null,
      });
      const tag = isCategorical ? (data.colorTable ? ' [classes: color table]' : ' [classes]') : '';
      onStatus('success', `Compare: added ${file.name} (${data.width}×${data.height})${tag}`);
    },
    [addPanel, onStatus]
  );

  /**
   * Load one GeoTIFF/COG panel from a URL (?compare= deep links). Reuses the
   * same loadLocalTIFs machinery — which now accepts URL strings — so URL
   * panels carry the identical class-map path (embedded color table / class
   * names) as dropped files. `label` overrides the derived filename.
   */
  const loadUrlPanel = useCallback(
    async (url, label) => {
      // NISAR GCOV by URL (scene collections): stream it like the main viewer
      // does — frequency B first when present. A streamed full-scene panel is
      // paid for in range requests, and the loader's overview byte budget runs
      // out on the frequency-A grid before every tile refines.
      if (/\.(h5|hdf5|he5)$/i.test(url.split(/[?#]/)[0])) {
        const listed = await listNISARDatasetsFromUrl(url);
        const datasets = listed.datasets || listed;
        if (!datasets || datasets.length === 0) throw new Error('no GCOV datasets found');
        const pick = datasets.find((d) => d.frequency === 'B') || datasets[0];
        const source = await loadNISARGCOVFromUrl(url, {
          frequency: pick.frequency, polarization: pick.polarization, _streamReader: listed._streamReader,
        });
        source.prefetchOverviewChunks?.().catch((e) =>
          console.warn('[CompareGrid] overview prefetch failed:', e.message));
        const h5name = label || url.split(/[?#]/)[0].split('/').pop();
        addPanel({
          id: nextPanelId(), name: h5name, kind: 'nisar', file: null, url, source,
          datasets, frequency: pick.frequency, polarization: pick.polarization,
          contrastLimits: nisarAutoContrast(pick.stats), colormap: 'grayscale',
          useDecibels: true, stretchMode: 'linear', gamma: 1.0,
        });
        onStatus('success', `Compare: added ${h5name} (freq${pick.frequency}/${pick.polarization})`);
        return;
      }
      const raw = await loadLocalTIFs([url]);
      const name = label || url.split(/[?#]/)[0].split('/').pop() || url;
      const { useDecibels, contrastLimits } = autoContrastWithDbDetect(raw.data);
      // Re-frame into geographic coords so panels co-register across resolutions.
      const data = geoFrameSource(raw);
      const isCategorical = !!data.isCategorical;
      const { palette, entries } = isCategorical
        ? buildClassPalette(data.colorTable)
        : { palette: null, entries: 0 };
      addPanel({
        id: nextPanelId(), name, kind: 'cog', file: null, url, source: data,
        contrastLimits, colormap: 'grayscale', useDecibels, stretchMode: 'linear', gamma: 1.0,
        classMode: isCategorical, classPalette: palette, classPaletteEntries: entries,
        hasClasses: isCategorical, hasColorTable: !!data.colorTable,
        classNames: data.classNames || null,
        // Seed the legend from the file's own class names so it renders
        // immediately; the viewport scan later refines it to visible classes.
        classLegend: seedLegendFromNames(data.classNames, palette),
      });
      const tag = isCategorical ? (data.colorTable ? ' [classes: color table]' : ' [classes]') : '';
      onStatus('success', `Compare: added ${name}${tag}`);
    },
    [addPanel, onStatus]
  );

  /**
   * Load 1+ COG URLs, each as its own panel (cap MAX_PANELS). Each entry may be
   * a bare URL string or `{ url, label }`.
   */
  const loadUrls = useCallback(
    async (entries) => {
      const list = Array.from(entries || []);
      if (list.length === 0) return;
      setLoading(true);
      try {
        for (const entry of list) {
          const url = typeof entry === 'string' ? entry : entry?.url;
          const label = typeof entry === 'string' ? null : entry?.label;
          if (!url) continue;
          if (panelRefs.current.size >= MAX_PANELS) {
            onStatus('info', `Compare grid full — skipped ${label || url}`);
            continue;
          }
          try {
            onStatus('info', `Compare: loading ${label || url}`);
            await loadUrlPanel(url, label);
          } catch (e) {
            onStatus('error', `Compare: failed ${label || url}`, e.message);
          }
        }
      } finally {
        setLoading(false);
      }
    },
    [onStatus, loadUrlPanel]
  );

  /** Load one NISAR .h5 as a panel — auto-picks the first freq/pol dataset. */
  const loadNISARPanel = useCallback(
    async (file) => {
      const datasets = await listNISARDatasets(file);
      if (!datasets || datasets.length === 0) throw new Error('no GCOV datasets found');
      const pick = datasets.find((d) => d.frequency === 'A') || datasets[0];
      const source = await loadNISARGCOV(file, { frequency: pick.frequency, polarization: pick.polarization });
      addPanel({
        id: nextPanelId(), name: file.name, kind: 'nisar', file, source,
        datasets, frequency: pick.frequency, polarization: pick.polarization,
        contrastLimits: nisarAutoContrast(pick.stats), colormap: 'grayscale',
        useDecibels: true, stretchMode: 'linear', gamma: 1.0,
      });
      onStatus('success', `Compare: added ${file.name} (freq${pick.frequency}/${pick.polarization})`);
    },
    [addPanel, onStatus]
  );

  /** Load 1+ raster files (.tif or .h5), each as its own panel (cap MAX_PANELS). */
  const loadFiles = useCallback(
    async (files) => {
      const list = Array.from(files || []);
      if (list.length === 0) return;

      setLoading(true);
      try {
        for (const file of list) {
          // Cap against the live panel count (refs are the source of truth,
          // since setPanels is async and several files load in one call).
          if (panelRefs.current.size >= MAX_PANELS) {
            onStatus('info', `Compare grid full — skipped ${file.name}`);
            continue;
          }
          try {
            onStatus('info', `Compare: loading ${file.name}`);
            if (H5_RE.test(file.name)) await loadNISARPanel(file);
            else await loadCOGPanel(file);
          } catch (e) {
            onStatus('error', `Compare: failed ${file.name}`, e.message);
          }
        }
      } finally {
        setLoading(false);
      }
    },
    [onStatus, loadCOGPanel, loadNISARPanel]
  );

  /** Parse dropped GeoJSON files (WGS84) and add them as overlays on all panels. */
  const loadGeoJSONFiles = useCallback(
    (files) => {
      const gjFiles = Array.from(files || []).filter((f) => /\.(geojson|json)$/i.test(f.name));
      for (const file of gjFiles) {
        const reader = new FileReader();
        reader.onload = (evt) => {
          try {
            const parsed = JSON.parse(evt.target.result);
            const t = parsed?.type;
            if (t !== 'FeatureCollection' && t !== 'Feature' && t !== 'GeometryCollection') {
              onStatus('error', `Not a GeoJSON object: ${file.name}`);
              return;
            }
            const data = t === 'Feature' ? { type: 'FeatureCollection', features: [parsed] } : parsed;
            setOverlays((prev) => [...prev, { id: `gj-${nextPanelId()}-${file.name}`, name: file.name, data }]);
            onStatus('success', `Overlay added: ${file.name}`);

            // GeoJSON is WGS84 by spec; warn if any panel raster is projected,
            // since we render vectors in LNGLAT and won't reproject.
            const projected = panelsRef.current.some((p) => {
              const crs = p.source?.crs;
              return crs && !/4326|WGS\s*84|CRS84/i.test(crs);
            });
            if (projected) {
              onStatus('warning', `${file.name}: overlay is WGS84; projected panels may not align (no reprojection)`);
            }
          } catch (e) {
            onStatus('error', `Failed to parse ${file.name}`, e.message);
          }
        };
        reader.readAsText(file);
      }
    },
    [onStatus]
  );

  const removeOverlay = useCallback((id) => {
    setOverlays((prev) => prev.filter((o) => o.id !== id));
  }, []);

  // Drop router: rasters → panels, GeoJSON → overlays.
  const handleDrop = useCallback(
    (e) => {
      e.preventDefault();
      e.stopPropagation(); // don't let main.jsx's app-level onDrop also fire
      setDragActive(false);
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length === 0) return;
      const rasters = files.filter((f) => TIF_RE.test(f.name) || H5_RE.test(f.name));
      const vectors = files.filter((f) => /\.(geojson|json)$/i.test(f.name));
      const other = files.filter((f) => !TIF_RE.test(f.name) && !H5_RE.test(f.name) && !/\.(geojson|json)$/i.test(f.name));
      if (rasters.length) loadFiles(rasters);
      if (vectors.length) loadGeoJSONFiles(vectors);
      if (other.length) onStatus('info', `Ignored ${other.length} unsupported file(s)`);
    },
    [loadFiles, loadGeoJSONFiles, onStatus]
  );

  // Load any files or URLs handed in at mount. URLs come from ?compare= deep
  // links; files from a drag/drop-into-compare open.
  useEffect(() => {
    if (initialFiles && initialFiles.length) loadFiles(initialFiles);
    if (initialUrls && initialUrls.length) loadUrls(initialUrls);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-fit the shared view to the union of all panel bounds whenever a panel
  // is added or removed (boundsKey changes only on add/remove, not on pan/zoom
  // since each panel's bounds are stable). This guarantees a newly added file
  // is brought into view rather than left off-screen.
  //
  // A deep-link ?bbox= scopes the fits during the link's initial load only.
  // Panels load sequentially, so this effect fires once per panel — the bbox
  // must survive every one of those fits (consuming it on the first would let
  // panels 2..N re-fit to the union and undo the zoom). `bboxConsumed` flips
  // when the initial load finishes, after which adds/removes fit the union as
  // usual and never yank the user back to the link's bbox.
  const bboxConsumed = useRef(false);
  const boundsKey = panels.map((p) => p.source?.bounds?.join(',')).join('|');
  useEffect(() => {
    if (panels.length === 0) {
      setViewState(null);
      return;
    }
    const bbox = bboxConsumed.current ? null : initialBbox;
    const fit = fitViewState(panels, bbox);
    if (fit) setViewState(fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundsKey]);

  // Retire the deep-link bbox once the initial load settles.
  useEffect(() => {
    if (!loading && panels.length > 0) bboxConsumed.current = true;
  }, [loading, panels.length]);

  const handleViewStateChange = useCallback(
    (panelId) =>
      ({ viewState: vs }) => {
        // With sync on, any panel drives the shared view. With sync off,
        // we still keep a single state (panels stay locked to same area by
        // design); the toggle is reserved for future independent control.
        if (syncViews) setViewState(vs);
      },
    [syncViews]
  );

  const removePanel = useCallback((id) => {
    panelRefs.current.delete(id);
    setPanels((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const updatePanel = useCallback((id, patch) => {
    setPanels((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }, []);

  // Switch a NISAR panel to a different frequency/polarization: reload the
  // GCOV source and re-derive dB auto-contrast from that dataset's stats.
  const changePanelDataset = useCallback(
    async (id, frequency, polarization) => {
      const panel = panelsRef.current.find((p) => p.id === id);
      if (!panel || panel.kind !== 'nisar' || !(panel.file || panel.url)) return;
      try {
        onStatus('info', `Compare: ${panel.name} → freq${frequency}/${polarization}`);
        const source = panel.file
          ? await loadNISARGCOV(panel.file, { frequency, polarization })
          : await loadNISARGCOVFromUrl(panel.url, { frequency, polarization });
        const ds = panel.datasets?.find((d) => d.frequency === frequency && d.polarization === polarization);
        wireRefine(id, source);
        setPanels((prev) => prev.map((p) => (p.id === id
          ? { ...p, source, frequency, polarization, contrastLimits: nisarAutoContrast(ds?.stats) }
          : p)));
      } catch (e) {
        onStatus('error', `Compare: dataset switch failed for ${panel.name}`, e.message);
      }
    },
    [onStatus, wireRefine]
  );

  // Colormap change — applies to all panels when syncColormap is on.
  const changeColormap = useCallback(
    (id, colormap) => {
      setPanels((prev) =>
        prev.map((p) => (syncColormap || p.id === id ? { ...p, colormap } : p))
      );
    },
    [syncColormap]
  );

  // Reverse-colormap toggle — follows the same sync rule as colormap changes.
  const changeReverse = useCallback(
    (id, reverseColormap) => {
      setPanels((prev) =>
        prev.map((p) => (syncColormap || p.id === id ? { ...p, reverseColormap } : p))
      );
    },
    [syncColormap]
  );

  // Auto-stretch a panel's contrast to p2/p98 of WHAT'S CURRENTLY IN VIEW.
  // Derives the panel's visible world rectangle from its viewState + canvas
  // size (deck.gl OrthographicView: visible world extent = canvasPx / 2^zoom),
  // clamps to the panel's bounds, then samples a 3×3 tile grid over that region
  // via sampleViewportStats — so zooming into a bright/dark area restretches to
  // that area, matching the main viewer's "viewport" histogram scope.
  const autoStretchPanel = useCallback(
    async (id) => {
      const panel = panelsRef.current.find((p) => p.id === id);
      if (!panel?.source?.getTile || !panel.source.bounds) return;

      const [bMinX, bMinY, bMaxX, bMaxY] = panel.source.bounds;
      let regionX = bMinX, regionY = bMinY;
      let regionW = bMaxX - bMinX, regionH = bMaxY - bMinY;
      let scope = 'scene';

      // Read the panel's current view to compute the visible rectangle.
      const viewer = panelRefs.current.get(id);
      const vs = viewer?.getViewState?.();
      const canvas = viewer?.getCanvas?.();
      if (vs && Array.isArray(vs.target) && typeof vs.zoom === 'number' && canvas) {
        const ppu = Math.pow(2, vs.zoom); // screen px per world unit
        const halfW = (canvas.clientWidth || 900) / 2 / ppu;
        const halfH = (canvas.clientHeight || 700) / 2 / ppu;
        const [cx, cy] = vs.target;
        const vpLeft = Math.max(bMinX, cx - halfW);
        const vpRight = Math.min(bMaxX, cx + halfW);
        const vpTop = Math.max(bMinY, cy - halfH);
        const vpBottom = Math.min(bMaxY, cy + halfH);
        if (vpRight > vpLeft && vpBottom > vpTop) {
          regionX = vpLeft; regionY = vpTop;
          regionW = vpRight - vpLeft; regionH = vpBottom - vpTop;
          scope = 'viewport';
        }
      }

      try {
        const stats = await sampleViewportStats(
          panel.source.getTile, regionW, regionH, panel.useDecibels, 128,
          regionX, regionY,
        );
        if (!stats) {
          onStatus('info', `Auto-stretch: no data sampled for ${panel.name}`);
          return;
        }
        const contrastLimits = [stats.p2, stats.p98];
        setPanels((prev) => prev.map((p) => (p.id === id ? { ...p, contrastLimits } : p)));
        const u = panel.useDecibels ? ' dB' : '';
        const fx = panel.useDecibels ? 1 : 3;
        onStatus('success', `Auto-stretch (${scope}) ${panel.name}: ${stats.p2.toFixed(fx)} to ${stats.p98.toFixed(fx)}${u}`);
      } catch (e) {
        onStatus('error', `Auto-stretch failed for ${panel.name}`, e.message);
      }
    },
    [onStatus]
  );

  // Compute a class-map panel's legend: the distinct integer class values
  // PRESENT in the current view, each paired with its palette color and name
  // (from the file's class table, else "Class N"). Samples a coarse tile grid
  // over the visible world rectangle (same region math as autoStretchPanel) so
  // the legend tracks pan/zoom and stays short. Stores `classLegend` on the
  // panel; skipped for non-class panels.
  const MAX_LEGEND_CLASSES = 24;
  const computePanelLegend = useCallback(
    async (id) => {
      const panel = panelsRef.current.find((p) => p.id === id);
      if (!panel?.classMode || !panel.source) return;

      const pal = panel.classPalette;
      const names = panel.classNames;
      const buildLegend = (present) => {
        const sorted = [...present].sort((a, b) => a - b);
        const truncated = sorted.length > MAX_LEGEND_CLASSES;
        const items = sorted.slice(0, MAX_LEGEND_CLASSES).map((cls) => ({
          value: cls,
          color: pal ? [pal[cls * 3], pal[cls * 3 + 1], pal[cls * 3 + 2]] : [128, 128, 128],
          name: names?.[cls] || `Class ${cls}`,
        }));
        setPanels((prev) => prev.map((p) => (
          p.id === id ? { ...p, classLegend: { items, truncated } } : p
        )));
      };

      // Plain (non-COG) TIFs render via the bitmap path and expose no getTile —
      // scan the full raster in memory instead (whole-scene, not viewport-scoped).
      if (!panel.source.getTile && panel.source.data) {
        const d = panel.source.data;
        const present = new Set();
        const step = Math.max(1, Math.floor(d.length / 65536));
        for (let k = 0; k < d.length; k += step) {
          const v = d[k];
          if (v === 0 || Number.isNaN(v)) continue;
          const cls = Math.round(v);
          if (cls > 0 && cls <= 255) present.add(cls);
        }
        buildLegend(present);
        return;
      }
      if (!panel.source.getTile || !panel.source.bounds) return;

      const [bMinX, bMinY, bMaxX, bMaxY] = panel.source.bounds;
      let rX = bMinX, rY = bMinY, rW = bMaxX - bMinX, rH = bMaxY - bMinY;

      const viewer = panelRefs.current.get(id);
      const vs = viewer?.getViewState?.();
      const canvas = viewer?.getCanvas?.();
      if (vs && Array.isArray(vs.target) && typeof vs.zoom === 'number' && canvas) {
        const ppu = Math.pow(2, vs.zoom);
        const halfW = (canvas.clientWidth || 900) / 2 / ppu;
        const halfH = (canvas.clientHeight || 700) / 2 / ppu;
        const [cx, cy] = vs.target;
        const l = Math.max(bMinX, cx - halfW), r = Math.min(bMaxX, cx + halfW);
        const t = Math.max(bMinY, cy - halfH), b = Math.min(bMaxY, cy + halfH);
        if (r > l && b > t) { rX = l; rY = t; rW = r - l; rH = b - t; }
      }

      // Sample a 3×3 grid of tiles across the region; union the classes seen.
      const present = new Set();
      const NS = 3;
      try {
        for (let iy = 0; iy < NS; iy++) {
          for (let ix = 0; ix < NS; ix++) {
            const left = rX + (ix / NS) * rW;
            const right = rX + ((ix + 1) / NS) * rW;
            const top = rY + (iy / NS) * rH;
            const bottom = rY + ((iy + 1) / NS) * rH;
            const tile = await panel.source.getTile({
              x: 0, y: 0, z: 0, bbox: { left, right, top, bottom },
            });
            const d = tile?.data;
            if (!d) continue;
            for (let k = 0; k < d.length; k++) {
              const v = d[k];
              if (v === 0 || Number.isNaN(v)) continue;      // background
              const cls = Math.round(v);
              if (cls > 0 && cls <= 255) present.add(cls);
            }
            if (present.size > MAX_LEGEND_CLASSES * 2) break; // enough to render + note overflow
          }
        }
      } catch (e) {
        // Legend is best-effort; leave whatever we had.
        return;
      }

      buildLegend(present);
    },
    []
  );

  // Recompute legends when panels change (add/remove/toggle class mode) and,
  // debounced, when the shared view changes. Keyed on things that alter which
  // classes are visible or how they're colored.
  const legendKey = panels
    .map((p) => `${p.id}:${p.classMode ? 1 : 0}`)
    .join('|');
  useEffect(() => {
    if (!syncViews && !legendKey) return;
    const t = setTimeout(() => {
      for (const p of panelsRef.current) {
        if (p.classMode) computePanelLegend(p.id);
      }
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legendKey, viewState, computePanelLegend]);

  // Vector overlay layers — WGS84 GeoJSON, rendered in lon/lat (no reprojection).
  // One set shared across all panels (each panel gets the same deck.gl layers).
  const overlayLayers = useMemo(() => {
    const colors = [
      [255, 200, 0], [0, 200, 255], [255, 100, 200], [100, 255, 100], [255, 140, 0],
    ];
    return overlays.map((o, i) => {
      const color = colors[i % colors.length];
      return new GeoJsonLayer({
        id: o.id,
        data: o.data,
        coordinateSystem: COORDINATE_SYSTEM.LNGLAT,
        pickable: false,
        stroked: true,
        filled: true,
        lineWidthMinPixels: 2,
        pointRadiusMinPixels: 5,
        getLineColor: [...color, 220],
        getFillColor: [...color, 40],
        getLineWidth: 2,
        getPointRadius: 5,
      });
    });
  }, [overlays]);

  const { cols, rows } = gridTemplate(panels.length || 1);

  const containerStyle = useMemo(
    () => ({
      position: 'relative',
      width: '100%',
      height: '100%',
      display: 'grid',
      gridTemplateColumns: `repeat(${cols}, 1fr)`,
      gridTemplateRows: `repeat(${rows}, 1fr)`,
      gap: '2px',
      backgroundColor: 'var(--sardine-border, #1e3a5f)',
      ...style,
    }),
    [cols, rows, style]
  );

  // Empty state — prompt to drop/select files.
  if (panels.length === 0) {
    return (
      <div
        onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragActive(true); }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleDrop}
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '14px',
          color: 'var(--text-muted, #5a7099)',
          background: 'var(--sardine-bg, #030201)',
          outline: dragActive ? '2px dashed var(--sardine-cyan, #4ec9d4)' : 'none',
          outlineOffset: '-8px',
          ...style,
        }}
      >
        <div style={{ fontSize: 'var(--text-md)', fontFamily: 'var(--font-mono, monospace)' }}>
          Compare grid — drop up to {MAX_PANELS} GeoTIFFs or NISAR .h5 (+ .geojson overlays), or
        </div>
        <button type="button" onClick={() => fileInputRef.current?.click()} style={pickButtonStyle}>
          Select files…
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".tif,.tiff,.h5,.hdf5,.he5"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => loadFiles(e.target.files)}
        />
      </div>
    );
  }

  return (
    <div
      style={{ position: 'relative', width: '100%', height: '100%' }}
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragActive(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragActive(false); }}
      onDrop={handleDrop}
    >
      <div style={containerStyle}>
        {panels.map((p) => (
          <Panel
            key={p.id}
            panel={p}
            viewState={viewState}
            extraLayers={overlayLayers}
            setPanelRef={setPanelRef}
            onViewStateChange={handleViewStateChange}
            onUpdate={updatePanel}
            onColormap={changeColormap}
            onReverse={changeReverse}
            onAutoStretch={autoStretchPanel}
            onDataset={changePanelDataset}
            onRemove={removePanel}
          />
        ))}
      </div>

      {dragActive && (
        <div style={dropHintStyle}>Drop GeoTIFFs or .geojson overlays…</div>
      )}

      {/* Overlay chips */}
      {overlays.length > 0 && (
        <div style={overlayChipsStyle}>
          {overlays.map((o, i) => (
            <span key={o.id} style={overlayChipStyle}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: OVERLAY_CHIP_COLORS[i % OVERLAY_CHIP_COLORS.length] }} />
              <span style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.name}</span>
              <button type="button" onClick={() => removeOverlay(o.id)} style={removeButtonStyle} title="Remove overlay">×</button>
            </span>
          ))}
        </div>
      )}

      {/* Toolbar */}
      <div style={toolbarStyle}>
        <label style={syncLabelStyle}>
          <input
            type="checkbox"
            checked={syncViews}
            onChange={(e) => setSyncViews(e.target.checked)}
          />
          Sync pan/zoom
        </label>
        <label style={syncLabelStyle}>
          <input
            type="checkbox"
            checked={syncColormap}
            onChange={(e) => {
              const on = e.target.checked;
              setSyncColormap(on);
              // On enable, push the first panel's colormap to all others.
              if (on) {
                setPanels((prev) =>
                  prev.length ? prev.map((p) => ({ ...p, colormap: prev[0].colormap, reverseColormap: !!prev[0].reverseColormap })) : prev
                );
              }
            }}
          />
          Sync colormap
        </label>
        {panels.length < MAX_PANELS && (
          <button type="button" onClick={() => fileInputRef.current?.click()} style={addButtonStyle}>
            + Add panel
          </button>
        )}
        {onExport && onFigureThemeChange && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginLeft: '4px' }}
               title="Figure style for export. Publication = light/open (paper). Presentation = dark (slides).">
            {[['publication', 'Publication'], ['dark', 'Presentation']].map(([val, lbl], i) => (
              <button
                key={val}
                type="button"
                onClick={() => onFigureThemeChange(val)}
                style={{
                  ...addButtonStyle,
                  padding: '3px 8px',
                  fontWeight: figureTheme === val ? 600 : 400,
                  borderColor: figureTheme === val ? 'var(--sardine-cyan, #4ec9d4)' : 'var(--sardine-border, #1e3a5f)',
                  color: figureTheme === val ? 'var(--sardine-cyan, #4ec9d4)' : 'var(--text-muted)',
                  background: figureTheme === val ? 'var(--sardine-cyan-bg, transparent)' : 'transparent',
                  borderTopRightRadius: i === 0 ? 0 : undefined, borderBottomRightRadius: i === 0 ? 0 : undefined,
                  borderTopLeftRadius: i === 1 ? 0 : undefined, borderBottomLeftRadius: i === 1 ? 0 : undefined,
                  borderLeft: i === 1 ? 'none' : undefined,
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}
        {onExport && (
          <>
            <button
              type="button"
              onClick={() => onExport('png')}
              style={{ ...addButtonStyle, borderColor: 'var(--sardine-cyan, #4ec9d4)', color: 'var(--sardine-cyan, #4ec9d4)' }}
              title="Export all panels as one flattened PNG"
            >
              Export PNG
            </button>
            <button
              type="button"
              onClick={() => onExport('svg')}
              style={{ ...addButtonStyle, borderColor: 'var(--sardine-cyan, #4ec9d4)', color: 'var(--sardine-cyan, #4ec9d4)' }}
              title="Export all panels as one SVG — panel images embedded, chrome editable vector"
            >
              Export SVG
            </button>
          </>
        )}
        {loading && <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>loading…</span>}
        <input
          ref={fileInputRef}
          type="file"
          accept=".tif,.tiff,.h5,.hdf5,.he5"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => loadFiles(e.target.files)}
        />
      </div>
    </div>
  );
});

/**
 * One grid cell: a GPU SARViewer + its control overlay. Memoized so editing
 * one panel (e.g. dragging its contrast slider) does NOT re-render the other
 * panels. The handler props (onUpdate/onColormap/onAutoStretch/onRemove,
 * onViewStateChange factory) are stable useCallbacks from the parent, and are
 * bound to this panel's id internally — keeping the memo effective.
 */
const Panel = React.memo(function Panel({
  panel,
  viewState,
  extraLayers,
  setPanelRef,
  onViewStateChange,
  onUpdate,
  onColormap,
  onReverse,
  onAutoStretch,
  onDataset,
  onRemove,
}) {
  const id = panel.id;
  const refCb = useCallback((el) => setPanelRef(id, el), [setPanelRef, id]);
  const vsCb = useMemo(() => onViewStateChange(id), [onViewStateChange, id]);
  const change = useCallback((patch) => onUpdate(id, patch), [onUpdate, id]);
  const colormap = useCallback((cm) => onColormap(id, cm), [onColormap, id]);
  const reverse = useCallback((rev) => onReverse(id, rev), [onReverse, id]);
  const autoStretch = useCallback(() => onAutoStretch(id), [onAutoStretch, id]);
  const dataset = useCallback((f, p) => onDataset(id, f, p), [onDataset, id]);
  const remove = useCallback(() => onRemove(id), [onRemove, id]);

  // Optical Peek: Esri World Imagery rendered UNDER this panel's SAR/class
  // raster (so class labels sit over real ground). Per-panel toggle; same
  // two-bounds recipe as the main viewer (bounds = quad coord space,
  // geoBounds = geographic extent for the proj4 atlas warp).
  const underlayLayers = useMemo(() => {
    if (!panel.opticalPeek || !panel.source?.bounds) return [];
    return [new OpticalPeekLayer({
      id: `optical-peek-${id}`,
      bounds: panel.source.bounds,
      geoBounds: panel.source.worldBounds || panel.source.geoBounds || panel.source.bounds,
      crs: panel.source.crs || 'EPSG:4326',
      tileUrlTemplate: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      maxZoom: 19,
      opacity: 1.0,
    })];
  }, [id, panel.opticalPeek, panel.source]);

  return (
    <div style={{ position: 'relative', overflow: 'hidden', background: 'var(--sardine-bg, #030201)' }}>
      <SARViewer
        ref={refCb}
        getTile={panel.source.getTile}
        tileVersion={panel.tileVersion || 0}
        imageData={panel.source.data ? panel.source : null}
        bounds={panel.source.bounds}
        contrastLimits={panel.contrastLimits}
        useDecibels={panel.useDecibels}
        colormap={panel.colormap}
        reverseColormap={!!panel.reverseColormap}
        stretchMode={panel.stretchMode}
        gamma={panel.gamma}
        classMode={!!panel.classMode}
        classPalette={panel.classPalette || null}
        classPaletteEntries={panel.classPaletteEntries || 0}
        imageWidth={panel.source.sourceWidth || panel.source.width}
        imageHeight={panel.source.sourceHeight || panel.source.height}
        xCoords={panel.source.xCoords}
        yCoords={panel.source.yCoords}
        initialViewState={viewState || undefined}
        onViewStateChange={vsCb}
        extraLayers={extraLayers}
        underlayLayers={underlayLayers}
        // Auto-dim the raster when optical peek is on so the imagery shows
        // through the (otherwise opaque) class/SAR raster.
        opacity={panel.opticalPeek ? 0.6 : 1}
        showGrid={false}
      />
      {/* Optical Peek toggle — upper-right. Esri imagery under the raster. */}
      <button
        type="button"
        onClick={() => change({ opticalPeek: !panel.opticalPeek })}
        style={{
          ...opticalToggleStyle,
          background: panel.opticalPeek ? 'rgba(78,201,212,0.85)' : 'var(--overlay-bg)',
          color: panel.opticalPeek ? '#0a1628' : 'var(--text-muted, #9bb0d0)',
          borderColor: panel.opticalPeek ? 'var(--sardine-cyan, #4ec9d4)' : 'var(--sardine-border, #1e3a5f)',
        }}
        title={panel.opticalPeek ? 'Hide optical basemap' : 'Show Esri optical imagery under this panel'}
      >
        ◎ optical
      </button>
      <PanelControls
        panel={panel}
        onChange={change}
        onColormap={colormap}
        onReverse={reverse}
        onAutoStretch={autoStretch}
        onDataset={dataset}
        onRemove={remove}
      />
      {panel.classMode && panel.classLegend && (
        <ClassLegend legend={panel.classLegend} />
      )}
    </div>
  );
});

/**
 * Class-map legend overlay — bottom-left of a panel. Lists the classes present
 * in the current view: a color swatch + name (or "Class N"). Collapsible so it
 * doesn't obscure the imagery. Recomputed by the parent on pan/zoom.
 */
function ClassLegend({ legend }) {
  const [open, setOpen] = useState(true);
  const items = legend?.items || [];
  if (items.length === 0) return null;

  return (
    <div style={legendStyle}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={legendHeaderStyle}
        title={open ? 'Collapse legend' : 'Expand legend'}
      >
        <span>Classes ({items.length}{legend.truncated ? '+' : ''})</span>
        <span style={{ opacity: 0.7 }}>{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div style={legendBodyStyle}>
          {items.map((it) => (
            <div key={it.value} style={legendRowStyle} title={`value ${it.value}`}>
              <span
                style={{
                  width: 11, height: 11, flexShrink: 0, borderRadius: 2,
                  border: '1px solid rgba(255,255,255,0.25)',
                  background: `rgb(${it.color[0]},${it.color[1]},${it.color[2]})`,
                }}
              />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {it.name}
              </span>
            </div>
          ))}
          {legend.truncated && (
            <div style={{ ...legendRowStyle, color: 'var(--text-muted, #9bb0d0)', fontStyle: 'italic' }}>
              …more classes in view
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Editable numeric readout — shows `value` but lets the user type a new one.
 * Commits on blur or Enter (so partial entries like "-" or "1." don't fight
 * the slider mid-keystroke); Escape reverts. Reflects external changes when
 * not being edited.
 */
function NumField({ value, onCommit, format = (v) => v.toFixed(1), title, style }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const display = editing ? draft : format(value);

  const commit = () => {
    setEditing(false);
    const n = parseFloat(draft);
    if (!Number.isNaN(n)) onCommit(n);
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      value={display}
      title={title}
      onFocus={(e) => { setEditing(true); setDraft(format(value)); e.target.select(); }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { commit(); e.target.blur(); }
        else if (e.key === 'Escape') { setEditing(false); e.target.blur(); }
        e.stopPropagation(); // don't let the app's keyboard shortcuts fire
      }}
      style={{ ...numFieldStyle, ...style }}
    />
  );
}

/** Per-panel overlay: label + full stretch controls. */
function PanelControls({ panel, onChange, onColormap, onReverse, onAutoStretch, onDataset, onRemove }) {
  // NISAR panels expose a freq/pol picker built from the file's dataset list.
  const isNISAR = panel.kind === 'nisar' && Array.isArray(panel.datasets);
  const freqs = isNISAR ? [...new Set(panel.datasets.map((d) => d.frequency))] : [];
  const polsForFreq = isNISAR
    ? panel.datasets.filter((d) => d.frequency === panel.frequency).map((d) => d.polarization)
    : [];
  const [lo, hi] = panel.contrastLimits || [0, 1];
  // Slider bounds: pad the current range so both handles stay draggable
  // across dB (negative) and linear (0–1+) data.
  const span = Math.max(Math.abs(hi - lo), 1e-3);
  const sMin = lo - span;
  const sMax = hi + span;
  const step = span / 200;

  // rAF-throttle contrast updates: a fast drag fires `input` many times per
  // frame; coalesce to ONE state commit per animation frame (latest value
  // wins). `pendingRef` holds the in-flight [lo,hi] so successive events in
  // the same frame build on each other, not on the stale prop.
  const pendingRef = useRef(null);
  const rafRef = useRef(0);
  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  const scheduleCommit = useCallback(
    (next) => {
      pendingRef.current = next;
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        if (pendingRef.current) {
          onChange({ contrastLimits: pendingRef.current });
          pendingRef.current = null;
        }
      });
    },
    [onChange]
  );

  const setLo = (v) => {
    const curHi = pendingRef.current ? pendingRef.current[1] : hi;
    const nv = Math.min(Number(v), curHi - step);
    scheduleCommit([nv, curHi]);
  };
  const setHi = (v) => {
    const curLo = pendingRef.current ? pendingRef.current[0] : lo;
    const nv = Math.max(Number(v), curLo + step);
    scheduleCommit([curLo, nv]);
  };

  return (
    <div style={panelLabelStyle}>
      {/* Row 1 — filename + remove */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%' }}>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {panel.name}
        </span>
        <button type="button" onClick={onRemove} style={removeButtonStyle} title="Remove panel">×</button>
      </div>

      {/* Row 1b — NISAR frequency + polarization (only for .h5 panels) */}
      {isNISAR && (
        <div style={ctrlRowStyle}>
          <select
            value={panel.frequency}
            onChange={(e) => {
              const f = e.target.value;
              // Pick a valid polarization for the new frequency.
              const pols = panel.datasets.filter((d) => d.frequency === f).map((d) => d.polarization);
              const pol = pols.includes(panel.polarization) ? panel.polarization : pols[0];
              onDataset(f, pol);
            }}
            style={miniSelectStyle}
            title="NISAR frequency"
          >
            {freqs.map((f) => <option key={f} value={f}>freq{f}</option>)}
          </select>
          <select
            value={panel.polarization}
            onChange={(e) => onDataset(panel.frequency, e.target.value)}
            style={miniSelectStyle}
            title="Polarization"
          >
            {polsForFreq.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
      )}

      {/* Row 1c — class-map toggle (only for categorical rasters) */}
      {panel.hasClasses && (
        <div style={ctrlRowStyle}>
          <label style={dbToggleStyle} title="Render integer labels via the class color palette">
            <input
              type="checkbox"
              checked={!!panel.classMode}
              onChange={(e) => onChange({ classMode: e.target.checked })}
            />
            Classes
          </label>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted, #9bb0d0)' }}>
            {panel.hasColorTable ? 'color table' : 'auto colors'}
            {panel.classPaletteEntries ? ` · ${panel.classPaletteEntries}` : ''}
          </span>
        </div>
      )}

      {/* Row 2 — colormap, stretch mode, dB (continuous rendering; hidden in class mode) */}
      {!panel.classMode && (
      <div style={ctrlRowStyle}>
        <select
          value={panel.colormap}
          onChange={(e) => onColormap(e.target.value)}
          style={miniSelectStyle}
          title="Colormap"
        >
          {COLORMAPS.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => onReverse(!panel.reverseColormap)}
          style={{
            ...autoStretchBtnStyle,
            ...(panel.reverseColormap
              ? { background: 'var(--sardine-cyan)', color: 'var(--sardine-bg)', borderColor: 'var(--sardine-cyan)' }
              : {}),
          }}
          title={panel.reverseColormap ? 'Colormap reversed — click to restore' : 'Reverse colormap'}
        >
          ⇅
        </button>
        <select
          value={panel.stretchMode}
          onChange={(e) => onChange({ stretchMode: e.target.value })}
          style={miniSelectStyle}
          title="Stretch mode"
        >
          {STRETCH_MODE_KEYS.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <label style={dbToggleStyle} title="Decibel scaling">
          <input
            type="checkbox"
            checked={panel.useDecibels}
            onChange={(e) => onChange({ useDecibels: e.target.checked })}
          />
          dB
        </label>
      </div>
      )}

      {/* Row 3 — gamma (only in gamma mode; not in class mode) */}
      {!panel.classMode && panel.stretchMode === 'gamma' && (
        <div style={ctrlRowStyle}>
          <span style={{ ...sliderLabelStyle, minWidth: '14px' }}>γ</span>
          <input
            type="range"
            min={0.2}
            max={3}
            step={0.05}
            value={panel.gamma}
            onChange={(e) => onChange({ gamma: Number(e.target.value) })}
            style={{ flex: 1 }}
          />
          <NumField
            value={panel.gamma}
            onCommit={(v) => onChange({ gamma: Math.max(0.05, v) })}
            format={(v) => v.toFixed(2)}
            title="Gamma exponent"
          />
        </div>
      )}

      {/* Row 4 — contrast min/max sliders + editable numbers + auto-stretch.
          Irrelevant in class mode (labels map directly through the palette). */}
      {!panel.classMode && (
      <div style={ctrlRowStyle}>
        <NumField
          value={lo}
          onCommit={(v) => setLo(v)}
          title="Contrast minimum (editable)"
        />
        <input
          type="range"
          min={sMin}
          max={sMax}
          step={step}
          value={lo}
          onChange={(e) => setLo(e.target.value)}
          style={{ flex: 1 }}
          title="Contrast min"
        />
        <input
          type="range"
          min={sMin}
          max={sMax}
          step={step}
          value={hi}
          onChange={(e) => setHi(e.target.value)}
          style={{ flex: 1 }}
          title="Contrast max"
        />
        <NumField
          value={hi}
          onCommit={(v) => setHi(v)}
          title="Contrast maximum (editable)"
        />
        <button
          type="button"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); onAutoStretch(); }}
          style={autoStretchBtnStyle}
          title="Auto-stretch (p2–p98)"
        >
          auto
        </button>
      </div>
      )}
    </div>
  );
}

// ── styles ────────────────────────────────────────────────────────────────
const legendStyle = {
  position: 'absolute',
  // Bottom-RIGHT: the scale bar lives at bottom-left (ScaleBar.jsx) and the
  // panel label at top — right keeps the class legend clear of both.
  bottom: '8px',
  right: '8px',
  maxWidth: '46%',
  background: 'var(--overlay-bg)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: 'var(--radius-sm, 4px)',
  color: 'var(--text-primary, #e8edf5)',
  fontSize: 'var(--text-xs)',
  fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
  zIndex: 1200,
  overflow: 'hidden',
};

const legendHeaderStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  width: '100%',
  background: 'transparent',
  border: 'none',
  color: 'var(--text-primary, #e8edf5)',
  padding: '3px 7px',
  cursor: 'pointer',
  fontSize: 'var(--text-xs)',
  fontFamily: 'inherit',
};

const legendBodyStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: '2px',
  padding: '2px 7px 5px',
  maxHeight: '38vh',
  overflowY: 'auto',
};

const legendRowStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '5px',
};

const pickButtonStyle = {
  background: 'var(--sardine-bg-raised, #0f1f38)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  color: 'var(--text-primary, #e8edf5)',
  padding: '8px 18px',
  borderRadius: 'var(--radius-sm, 4px)',
  cursor: 'pointer',
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 'var(--text-md)',
};

// Optical Peek toggle — pinned to the panel's upper-right corner.
const opticalToggleStyle = {
  position: 'absolute',
  top: '6px',
  right: '6px',
  zIndex: 1300,
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: 'var(--radius-sm, 4px)',
  padding: '2px 8px',
  fontSize: 'var(--text-xs)',
  fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
  cursor: 'pointer',
};

const panelLabelStyle = {
  position: 'absolute',
  top: '6px',
  left: '6px',
  right: '6px',
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
  background: 'var(--overlay-bg)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  color: 'var(--text-primary, #e8edf5)',
  padding: '4px 6px',
  borderRadius: 'var(--radius-sm, 4px)',
  fontSize: 'var(--text-sm)',
  fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
  zIndex: 1000,
};

const ctrlRowStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '5px',
  width: '100%',
};

const sliderLabelStyle = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-muted, #9bb0d0)',
  minWidth: '34px',
  textAlign: 'center',
  fontVariantNumeric: 'tabular-nums',
};

const autoStretchBtnStyle = {
  background: 'var(--sardine-bg, #030201)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  color: 'var(--text-primary, #e8edf5)',
  borderRadius: '3px',
  fontSize: 'var(--text-xs)',
  padding: '1px 5px',
  cursor: 'pointer',
};

const numFieldStyle = {
  width: '46px',
  background: 'var(--sardine-bg, #030201)',
  color: 'var(--text-primary, #e8edf5)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: '3px',
  fontSize: 'var(--text-xs)',
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'center',
  padding: '1px 2px',
  fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
};

const miniSelectStyle = {
  background: 'var(--sardine-bg, #030201)',
  color: 'var(--text-primary, #e8edf5)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: '3px',
  fontSize: 'var(--text-xs)',
  padding: '1px 2px',
};

const dbToggleStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '2px',
  fontSize: 'var(--text-xs)',
  cursor: 'pointer',
};

const removeButtonStyle = {
  background: 'transparent',
  border: 'none',
  color: 'var(--text-muted, #5a7099)',
  cursor: 'pointer',
  fontSize: 'var(--text-lg)',
  lineHeight: 1,
  padding: '0 2px',
};

const toolbarStyle = {
  position: 'absolute',
  bottom: '10px',
  left: '50%',
  transform: 'translateX(-50%)',
  display: 'flex',
  alignItems: 'center',
  gap: '12px',
  background: 'var(--overlay-bg)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: 'var(--radius-sm, 4px)',
  padding: '5px 12px',
  zIndex: 1500,
};

const syncLabelStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '5px',
  color: 'var(--text-primary, #e8edf5)',
  fontSize: 'var(--text-sm)',
  fontFamily: 'var(--font-mono, monospace)',
  cursor: 'pointer',
};

const addButtonStyle = {
  background: 'var(--sardine-bg, #030201)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  color: 'var(--text-primary, #e8edf5)',
  padding: '3px 10px',
  borderRadius: '3px',
  cursor: 'pointer',
  fontSize: 'var(--text-sm)',
  fontFamily: 'var(--font-mono, monospace)',
};

const dropHintStyle = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'var(--overlay-bg)',
  border: '2px dashed var(--sardine-cyan, #4ec9d4)',
  color: 'var(--sardine-cyan, #4ec9d4)',
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 'var(--text-md)',
  pointerEvents: 'none',
  zIndex: 1800,
};

const overlayChipsStyle = {
  position: 'absolute',
  top: '10px',
  left: '50%',
  transform: 'translateX(-50%)',
  display: 'flex',
  flexWrap: 'wrap',
  gap: '6px',
  maxWidth: '80%',
  justifyContent: 'center',
  zIndex: 1500,
};

const overlayChipStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '5px',
  background: 'var(--overlay-bg)',
  border: '1px solid var(--sardine-border, #1e3a5f)',
  borderRadius: 'var(--radius-sm, 4px)',
  padding: '2px 6px',
  color: 'var(--text-primary, #e8edf5)',
  fontSize: 'var(--text-xs)',
  fontFamily: 'var(--font-mono, monospace)',
};

export default CompareGrid;
