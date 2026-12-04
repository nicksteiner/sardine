/**
 * deep-link.js — granule deep-link URL schema for SARdine (W008).
 *
 * Pure functions (no React, no window requirement) so the serializer/parser
 * round-trip is unit-testable in Node. A deep link points at a single dataset
 * URL plus optional render + view state, e.g.:
 *
 *   https://.../sardine/?url=https://host/scene.tif&colormap=viridis&contrastMin=-20&contrastMax=0
 *   https://.../sardine/?cog=https://...&cmap=viridis&min=-25&max=0
 *   https://.../sardine/?nisar=https://...&pol=HHHH&freq=B&db=1
 *
 * Two spellings are accepted on parse:
 *   - short keys (what buildShareLink emits — links get pasted into chat apps
 *     that truncate): cmap, min, max, db, stretch, comp, pol, freq, …
 *   - long keys (human-writable): colormap, contrastMin, contrastMax,
 *     useDecibels, stretchMode, compositeId, polarization, frequency.
 *
 * The generic `?url=` param routes by file extension (see inferDataTypeFromUrl);
 * the explicit `?cog=` / `?nisar=` / `?nitf=` params override inference.
 *
 * Multi-band RGB COGs: `?cog=` (or `?url=`) accepts a comma-separated list of
 * per-band COG URLs whose order matches the composite's required
 * polarizations, rendered as RGB via `comp=`/`mode=rgb`:
 *
 *   ?cog=demo/scene_hh.tif,demo/scene_hv.tif&comp=dual-pol-h&mode=rgb&db=1
 *
 * Commas inside a URL must be %2C-encoded (same convention as ?compare=).
 *
 * The recipient still needs their own Earthdata Login token for DAAC URLs —
 * tokens never travel in deep links.
 *
 * Spatial subset (W016): `?bbox=w,s,e,n` (WGS84 lon/lat) or `?wkt=<POLYGON/BBOX>`
 * loads only the region — the app fits the view to it, applies it as the ROI,
 * and (for remote NISAR) scopes chunk prefetch to the intersecting chunk range.
 * `wkt` wins over `bbox` when both are present; internally the WKT reduces to
 * its bbox for fetch scoping (polygon fidelity is kept only for the ROI/WKT
 * input display). Malformed values are ignored with a console warning.
 *
 * Local-file state links: `?file=<name>` + render params, NO data URL. Local
 * files can't travel in a URL, so the link carries the render/view state and a
 * filename hint; the app applies the state (pinned against auto-derivation)
 * and the user drops the matching local file to reproduce the view.
 *
 * Region-first links (W017): `bbox`/`wkt` WITHOUT any data param is a valid
 * link — the app resolves the granule from the region via CMR spatial search
 * (src/utils/granule-resolve.js). Optional refinements:
 *   `t=<start>/<end>` — ISO acquisition date range, either half optional
 *                       (`t=2026-01-01/`, `t=/2026-02-01`, `t=2026-01-15`)
 *   `col=<short_name>` — CMR collection override (default try order:
 *                       VALIDATED → PROVISIONAL → BETA, first with hits wins)
 */

import { validateWKT } from './wkt.js';

// Keep emitted param keys short — links get pasted into chat apps that truncate.
const KEYS = {
  url: 'url',         // generic source URL, type inferred from extension
  cog: 'cog',
  nisar: 'nisar',
  nitf: 'nitf',       // also matches ?sicd= (SICD-in-NITF is the common case)
  compare: 'compare', // multi-panel: comma-separated COG URLs (each opt. "label~url")
  file: 'file',       // local-file state link: filename hint, no URL (see below)
  // Rendering
  cmap: 'cmap',
  rev: 'rev',         // reverse colormap (0/1)
  band: 'band',       // colormap band: min,max,cmap[,r] (r = reversed)
  db: 'db',           // use decibels (0/1)
  min: 'min',         // contrast min
  max: 'max',         // contrast max
  stretch: 'stretch', // linear | sqrt | gamma | sigmoid
  gamma: 'gamma',
  // NISAR-only
  pol: 'pol',
  freq: 'freq',
  ml: 'ml',
  comp: 'comp',       // compositeId (e.g. 'dual-pol-h', 'pauli')
  mode: 'mode',       // 'single' | 'composite'
  // Viewport (optional — center as lon,lat, plus zoom)
  c: 'c',
  z: 'z',
  // Basemap (W033): map=0/1 draws the scene on the Web Mercator basemap or on
  // its native grid; base= picks the OpenFreeMap style (positron|bright|liberty|dark).
  // The app persists the viewer's own basemap choice, so a link that wants a
  // particular setting must say so — map= is always emitted when known.
  map: 'map',
  base: 'base',
  // Model to run on the region (registry id, e.g. 'river-ice-unet-l').
  // Needs a region (bbox/wkt): the model runs on the ROI once the scene loads.
  model: 'model',
  // Spatial subset (W016) — WGS84 lon/lat
  bbox: 'bbox',       // w,s,e,n
  wkt: 'wkt',         // URL-encoded WKT (POLYGON/BBOX/...); wins over bbox
  // Region-first resolution (W017) — only used when no data param is present
  t: 't',             // ISO date range start/end (either half optional)
  col: 'col',         // CMR collection short_name override
};

// Long-form aliases accepted on parse (short key → long key).
const LONG = {
  cmap: 'colormap',
  min: 'contrastMin',
  max: 'contrastMax',
  db: 'useDecibels',
  stretch: 'stretchMode',
  comp: 'compositeId',
  pol: 'polarization',
  freq: 'frequency',
  ml: 'multilook',
};

/**
 * Parse `band=min,max[,cmap[,r]]` → {min, max, colormap, reverse} or null.
 * Malformed values are ignored with a warning, never a throw.
 */
export function parseColormapBand(v) {
  if (!v) return null;
  const [minS, maxS, cmap, flag] = v.split(',').map((s) => s.trim());
  const min = num(minS);
  const max = num(maxS);
  if (min == null || max == null || !(max > min)) {
    console.warn(`[deep-link] ignoring malformed band=${v}`);
    return null;
  }
  return { min, max, colormap: cmap || 'inferno', reverse: flag === 'r' };
}

function num(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function bool(v) {
  if (v == null) return null;
  return v === '1' || v === 'true';
}

/**
 * Parse the ?compare= value into an ordered list of panel sources.
 *
 * Grammar: comma-separated entries, each either a bare URL or `label~url`
 * (the `~` separates an optional human label from the URL; `~` is URL-safe and
 * never appears in a scheme, so it can't collide with `https://`). Commas
 * inside URLs must be percent-encoded (%2C) — bare commas always split.
 * Capped at 4 (CompareGrid's MAX_PANELS); extras dropped with a warning.
 *
 * @returns {Array<{url:string,label:(string|null)}>} (empty if none valid)
 */
function parseCompareList(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of String(raw).split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    const tilde = seg.indexOf('~');
    let label = null, url = seg;
    if (tilde >= 0) { label = seg.slice(0, tilde).trim() || null; url = seg.slice(tilde + 1).trim(); }
    if (!url) continue;
    // Decode a comma that was percent-encoded by the serializer to survive the
    // comma-split (URLSearchParams already decoded the outer layer, so only the
    // literal `%2C` sentinel remains). Guard against malformed sequences.
    if (url.indexOf('%2C') >= 0 || url.indexOf('%2c') >= 0) url = url.replace(/%2c/gi, ',');
    out.push({ url, label });
  }
  if (out.length > 4) {
    console.warn(`[deep-link] compare= has ${out.length} panels; capping at 4.`);
    out.length = 4;
  }
  return out;
}

/** Get a param by its short key, falling back to the long-form alias. */
function pick(p, shortKey) {
  const v = p.get(shortKey);
  if (v != null) return v;
  const longKey = LONG[shortKey];
  return longKey ? p.get(longKey) : null;
}

/**
 * Infer the SARdine data type from a URL's file extension (query string and
 * fragment ignored). Returns 'nisar' | 'cog' | 'nitf' | null (unknown).
 * Mirrors the routing in main.jsx's direct-URL handler:
 *   .h5/.he5/.hdf5/.hdf → remote NISAR HDF5 path
 *   .tif/.tiff/.geotiff → COG path
 *   .vrt                → COG path (handleLoadCOG hands it to loadVRT)
 *   .ntf/.nitf          → NITF/SICD path
 */
export function inferDataTypeFromUrl(url) {
  const path = String(url || '').split(/[?#]/)[0].toLowerCase();
  if (/\.(h5|he5|hdf5|hdf)$/.test(path)) return 'nisar';
  if (/\.(tif|tiff|geotiff|vrt)$/.test(path)) return 'cog';
  if (/\.(ntf|nitf)$/.test(path)) return 'nitf';
  return null;
}

/**
 * Parse a window.location.search-style string into a normalized share-state
 * object. Returns { dataUrl, dataType, view } where dataType is 'cog' |
 * 'nisar' | 'nitf' | null, dataUrl is the un-proxied target URL, and view
 * holds any render options that were present.
 *
 * Explicit type params (?cog=, ?nisar=, ?nitf=/?sicd=) win over the generic
 * ?url= param; ?url= with an unknown extension falls back to 'nisar' (same
 * fallback as the manual direct-URL input).
 */
export function parseShareLink(search = (typeof window !== 'undefined' ? window.location.search : '')) {
  const p = new URLSearchParams(search || '');

  let dataUrl = null;
  let dataType = null;
  if (p.has(KEYS.nisar)) {
    dataUrl = p.get(KEYS.nisar);
    dataType = 'nisar';
  } else if (p.has(KEYS.cog)) {
    dataUrl = p.get(KEYS.cog);
    dataType = 'cog';
  } else if (p.has(KEYS.nitf) || p.has('sicd')) {
    dataUrl = p.get(KEYS.nitf) || p.get('sicd');
    dataType = 'nitf';
  } else if (p.has(KEYS.url)) {
    dataUrl = p.get(KEYS.url);
    dataType = inferDataTypeFromUrl(dataUrl) || 'nisar';
  }

  // Multi-band RGB COG list: ?cog=/?url= accepts comma-separated per-band
  // URLs, ordered to match the composite's required polarizations (?comp=).
  // Commas inside a URL must be %2C-encoded — same convention as ?compare=
  // (bare commas always split; URLSearchParams already decoded the outer
  // layer, so only the literal %2C sentinel remains).
  let dataUrls = null;
  if (dataType === 'cog' && dataUrl && dataUrl.includes(',')) {
    dataUrls = dataUrl.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((u) => (/%2c/i.test(u) ? u.replace(/%2c/gi, ',') : u));
    if (dataUrls.length >= 2) dataUrl = dataUrls[0];
    else dataUrls = null;
  }

  const view = {};
  const cmap = pick(p, KEYS.cmap);   if (cmap) view.colormap = cmap;
  const rev = bool(p.get(KEYS.rev)); if (rev != null) view.reverseColormap = rev;
  const band = parseColormapBand(p.get(KEYS.band)); if (band) view.colormapBand = band;
  const db = bool(pick(p, KEYS.db));   if (db != null) view.useDecibels = db;
  const minV = num(pick(p, KEYS.min)); if (minV != null) view.contrastMin = minV;
  const maxV = num(pick(p, KEYS.max)); if (maxV != null) view.contrastMax = maxV;
  const stretch = pick(p, KEYS.stretch); if (stretch) view.stretchMode = stretch;
  const gamma = num(p.get(KEYS.gamma)); if (gamma != null) view.gamma = gamma;
  const pol = pick(p, KEYS.pol);     if (pol) view.selectedPolarization = pol;
  const freq = pick(p, KEYS.freq);   if (freq) view.selectedFrequency = freq;
  const ml = num(pick(p, KEYS.ml));  if (ml != null) view.multiLook = ml;
  const comp = pick(p, KEYS.comp);   if (comp) view.compositeId = comp;
  const mode = p.get(KEYS.mode);   if (mode) view.displayMode = mode;

  const c = p.get(KEYS.c);
  if (c) {
    const parts = c.split(',').map(Number);
    if (parts.length === 2 && parts.every(Number.isFinite)) view.viewCenter = parts;
  }
  const z = num(p.get(KEYS.z));    if (z != null) view.viewZoom = z;
  const mapMode = bool(p.get(KEYS.map)); if (mapMode != null) view.mapMode = mapMode;
  const base = (p.get(KEYS.base) || '').trim();
  if (base) {
    if (/^[a-z0-9_-]{1,32}$/i.test(base)) view.basemapStyle = base.toLowerCase();
    else console.warn(`[deep-link] Ignoring malformed base= param: ${base}`);
  }

  // Model (edge-materialized product link: input + region + model). The id
  // is validated against the registry by the app, not here.
  const model = (p.get(KEYS.model) || '').trim();
  if (model) {
    if (/^[A-Za-z0-9._-]{1,128}$/.test(model)) view.modelId = model;
    else console.warn(`[deep-link] Ignoring malformed model= param: ${model}`);
  }

  // Spatial subset (W016): wkt wins over bbox; both reduce to a WGS84 bbox.
  // Malformed values are rejected with a warning, never a throw.
  const wktStr = p.get(KEYS.wkt);
  let roiFromWkt = false;
  if (wktStr) {
    const v = validateWKT(wktStr);
    if (v.valid && v.bbox[0] < v.bbox[2] && v.bbox[1] < v.bbox[3]) {
      view.roiWkt = wktStr;
      view.roiBbox = v.bbox; // [west, south, east, north]
      roiFromWkt = true;
    } else {
      console.warn(`[deep-link] Ignoring malformed wkt= param: ${v.error || 'degenerate geometry (zero-area bbox)'}`);
    }
  }
  if (!roiFromWkt) {
    const bboxStr = p.get(KEYS.bbox);
    if (bboxStr) {
      const parts = bboxStr.split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite)
          && parts[0] < parts[2] && parts[1] < parts[3]) {
        view.roiBbox = parts;
      } else {
        console.warn(`[deep-link] Ignoring malformed bbox= param (want w,s,e,n with w<e, s<n): ${bboxStr}`);
      }
    }
  }

  // Region-first refinements (W017): acquisition date range + collection
  // override for CMR granule resolution. Harmless when a data URL is present.
  const t = p.get(KEYS.t);
  if (t) {
    const slash = t.indexOf('/');
    const start = (slash >= 0 ? t.slice(0, slash) : t).trim();
    const end = (slash >= 0 ? t.slice(slash + 1) : '').trim();
    const okDate = (v) => !v || Number.isFinite(Date.parse(v));
    if ((start || end) && okDate(start) && okDate(end)) {
      view.dateRange = { start: start || null, end: end || null };
    } else {
      console.warn(`[deep-link] Ignoring malformed t= param (want ISO <start>/<end>, either half optional): ${t}`);
    }
  }
  const col = p.get(KEYS.col);
  if (col) view.collection = col;

  // Multi-panel compare (?compare=): an ordered list of COG URLs opened as a
  // synced 4-panel grid. Independent of the single-source params above; when
  // present, main.jsx opens compare mode and seeds panels from this list.
  const compare = parseCompareList(p.get(KEYS.compare));

  // Local-file state link (?file=): a filename hint for a link with no data
  // URL — the render/view params above ARE the payload.
  const localFile = p.get(KEYS.file) || null;

  // Scene collection (?catalog=<url>): opens the catalog panel on a tagged
  // group of scenes. Independent of the data params — a link may carry both.
  const catalogUrl = (p.get('catalog') || '').trim() || null;

  return { dataUrl, dataUrls, dataType, view, compare, localFile, catalogUrl };
}

/**
 * Build a share URL for the current viewer state.
 *
 * @param {Object} opts
 * @param {string} [opts.baseUrl]   — defaults to window.location origin+pathname (no query)
 * @param {string} [opts.dataUrl]   — raw (un-proxied) data URL to share
 * @param {'cog'|'nisar'|'nitf'} [opts.dataType] — required with dataUrl
 * @param {string} [opts.localFile] — local-file state link: filename hint emitted
 *                                    as ?file= instead of a data URL
 * @param {Object} [opts.view]      — partial render state (same shape as parseShareLink output)
 * @returns {string} full share URL
 */
export function buildShareLink({ baseUrl, dataUrl, dataUrls, dataType, localFile, view = {} }) {
  const hasRgbList = Array.isArray(dataUrls) && dataUrls.length >= 2;
  if (!dataUrl && !localFile && !hasRgbList) throw new Error('buildShareLink: dataUrl or localFile is required');
  if ((dataUrl || hasRgbList) && !dataType) throw new Error('buildShareLink: dataType is required with dataUrl');

  const base = baseUrl || (typeof window !== 'undefined'
    ? `${window.location.origin}${window.location.pathname}`
    : 'https://nicksteiner.github.io/sardine/');

  const p = new URLSearchParams();
  if (hasRgbList) {
    // Multi-band RGB COG list — inverse of the parse-side comma split.
    // %2C-encode commas inside each URL so they survive the split.
    p.set(KEYS.cog, dataUrls.map((u) => String(u).replace(/,/g, '%2C')).join(','));
  } else if (dataUrl) {
    // Emit the generic ?url= when the extension round-trips to the same type;
    // otherwise pin the type explicitly (?cog=/?nisar=/?nitf=).
    if (inferDataTypeFromUrl(dataUrl) === dataType) p.set(KEYS.url, dataUrl);
    else p.set(KEYS[dataType], dataUrl);
  } else {
    // Local file — no URL exists; carry the filename as a hint so the opener
    // knows which file to drop. The render params below are the payload.
    p.set(KEYS.file, localFile);
  }

  // Only emit params that differ from defaults — keep URLs short and readable.
  if (view.colormap && view.colormap !== 'grayscale') p.set(KEYS.cmap, view.colormap);
  if (view.reverseColormap) p.set(KEYS.rev, '1');
  if (view.colormapBand) {
    const { min, max, colormap, reverse } = view.colormapBand;
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      p.set(KEYS.band, [min, max, colormap || 'inferno', ...(reverse ? ['r'] : [])].join(','));
    }
  }
  if (view.useDecibels === false) p.set(KEYS.db, '0');
  if (Number.isFinite(view.contrastMin)) p.set(KEYS.min, String(view.contrastMin));
  if (Number.isFinite(view.contrastMax)) p.set(KEYS.max, String(view.contrastMax));
  if (view.stretchMode && view.stretchMode !== 'linear') p.set(KEYS.stretch, view.stretchMode);
  if (Number.isFinite(view.gamma) && view.gamma !== 1) p.set(KEYS.gamma, String(view.gamma));
  if (view.selectedPolarization) p.set(KEYS.pol, view.selectedPolarization);
  if (view.selectedFrequency) p.set(KEYS.freq, view.selectedFrequency);
  if (Number.isFinite(view.multiLook) && view.multiLook !== 1) p.set(KEYS.ml, String(view.multiLook));
  if (view.compositeId) p.set(KEYS.comp, view.compositeId);
  if (view.displayMode && view.displayMode !== 'single') p.set(KEYS.mode, view.displayMode);

  if (Array.isArray(view.viewCenter) && view.viewCenter.length === 2
      && view.viewCenter.every(Number.isFinite)) {
    const [lon, lat] = view.viewCenter;
    p.set(KEYS.c, `${lon.toFixed(5)},${lat.toFixed(5)}`);
  }
  if (Number.isFinite(view.viewZoom)) p.set(KEYS.z, String(Math.round(view.viewZoom * 100) / 100));
  // Basemap: the recipient's persisted choice is unknown, so emit both states.
  if (typeof view.mapMode === 'boolean') p.set(KEYS.map, view.mapMode ? '1' : '0');
  if (view.basemapStyle && view.basemapStyle !== 'positron') p.set(KEYS.base, view.basemapStyle);

  // Spatial subset (W016): emit the active ROI as a WGS84 bbox. Callers with
  // projected scenes reproject to 4326 before passing roiBbox (see main.jsx).
  if (Array.isArray(view.roiBbox) && view.roiBbox.length === 4
      && view.roiBbox.every(Number.isFinite)
      && view.roiBbox[0] < view.roiBbox[2] && view.roiBbox[1] < view.roiBbox[3]) {
    p.set(KEYS.bbox, view.roiBbox.map(v => Math.round(v * 1e5) / 1e5).join(','));
  }
  if (view.modelId) p.set(KEYS.model, view.modelId);

  return `${base}?${p.toString()}`;
}

/**
 * Build a multi-panel compare share URL from an ordered list of panel sources.
 * Inverse of parseCompareList: emits `?compare=label~url,label~url,...` with
 * commas inside URLs percent-encoded so they don't split. Labels are omitted
 * when absent. Caps at 4 panels.
 *
 * @param {Object} opts
 * @param {string} [opts.baseUrl]
 * @param {Array<string|{url:string,label?:string}>} opts.panels
 * @returns {string} full share URL
 */
export function buildCompareLink({ baseUrl, panels }) {
  const list = (panels || []).slice(0, 4).map((e) => (typeof e === 'string' ? { url: e } : e))
    .filter((e) => e && e.url);
  if (list.length === 0) throw new Error('buildCompareLink: at least one panel URL is required');

  const base = baseUrl || (typeof window !== 'undefined'
    ? `${window.location.origin}${window.location.pathname}`
    : 'https://nicksteiner.github.io/sardine/');

  const value = list.map(({ url, label }) => {
    const safeUrl = String(url).replace(/,/g, '%2C');
    return label ? `${String(label).replace(/[,~]/g, ' ').trim()}~${safeUrl}` : safeUrl;
  }).join(',');

  // Set via URLSearchParams so the value is properly encoded once.
  const p = new URLSearchParams();
  p.set(KEYS.compare, value);
  return `${base}?${p.toString()}`;
}

/**
 * Strip the deep-link params from the current URL without reloading. Used
 * after auto-load so reloading the page doesn't re-trigger the share flow
 * and the user can copy a fresh link reflecting their current state.
 */
export function clearShareLinkParams() {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  for (const k of Object.values(KEYS)) url.searchParams.delete(k);
  for (const k of Object.values(LONG)) url.searchParams.delete(k);
  url.searchParams.delete('sicd');
  window.history.replaceState({}, '', url.pathname + (url.search || '') + url.hash);
}
