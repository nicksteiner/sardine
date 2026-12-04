/**
 * scene-collection.js — a tagged group of scenes as a STAC ItemCollection.
 *
 * A "scene collection" is a GeoJSON FeatureCollection whose features are STAC
 * Items: one per file, footprint as geometry, `assets.data.href` pointing at
 * the file (relative hrefs resolve against the collection's own URL, so a
 * collection folder is self-contained and relocatable).
 *
 * Tags follow STAC 1.1 common metadata: free-form labels live in
 * `properties.keywords`. Anything derivable from the file (product type, orbit
 * direction, track/frame, polarisations, dates) goes in the structured
 * `sar:` / `sat:` / `nisar:` fields instead, and the UI offers both as facets —
 * nobody should have to type "ascending" by hand. The site/event a scene
 * belongs to is `sardine:group`.
 *
 * Pure functions only: shared by the browser panel (SceneCatalog.jsx) and the
 * node CLI (server/make-catalog.mjs).
 */

export const SCENE_COLLECTION_VERSION = 1;

/** NISAR polarisation mode code (first two letters = frequency A) → channels. */
const POL_CODES = {
  SH: ['HH'], SV: ['VV'],
  DH: ['HH', 'HV'], DV: ['VV', 'VH'],
  QP: ['HH', 'HV', 'VH', 'VV'], QD: ['HH', 'VV'],
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TS_RE = /^\d{8}T\d{6}$/;

function isoFromCompact(ts) {
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}Z`;
}

export function basename(pathOrUrl) {
  const clean = String(pathOrUrl).split(/[?#]/)[0];
  return clean.slice(clean.lastIndexOf('/') + 1);
}

/**
 * Parse a NISAR L2 granule filename. Returns null when the name doesn't follow
 * the convention (the scene is still listable, just without derived facets).
 *
 *   NISAR_L2_PR_GCOV_033_010_D_103_2005_DHDH_A_<start>_<end>_...
 *   NISAR_L2_PR_GUNW_032_010_D_103_033_2000_SH_<refStart>_<refEnd>_<secStart>_<secEnd>_...
 */
export function parseNisarFilename(name) {
  const f = basename(name).replace(/\.(h5|hdf5|he5)$/i, '').split('_');
  if (f[0] !== 'NISAR' || f.length < 12 || !/^[AD]$/.test(f[6])) return null;
  const times = f.filter((x) => TS_RE.test(x)).map(isoFromCompact);
  if (times.length < 2) return null;
  const paired = times.length >= 4;
  const out = {
    level: f[1],
    product: f[3],
    cycle: Number(f[4]),
    track: Number(f[5]),
    direction: f[6] === 'A' ? 'ascending' : 'descending',
    frame: Number(f[7]),
    // e.g. "010_D_103" — the repeat-pass geometry; scenes sharing it stack.
    trackFrame: `${f[5]}_${f[6]}_${f[7]}`,
    mode: paired ? f[9] : f[8],
    polMode: paired ? f[10] : f[9],
    start: times[0],
    end: times[1],
  };
  if (paired) {
    out.secondaryCycle = Number(f[8]);
    out.secondaryStart = times[2];
    out.secondaryEnd = times[3];
  }
  const pols = POL_CODES[(out.polMode || '').slice(0, 2)];
  if (pols) out.polarizations = pols;
  return out;
}

export function slugify(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'group';
}

function normTag(t) {
  return String(t).trim().replace(/^#/, '').toLowerCase();
}

/**
 * Parse a plain scene list — the kind you'd write in notes:
 *
 *   ## Uruguaiana (crest about 17 Oct 2026)  #flood
 *   /mnt/archive/.../NISAR_L2_PR_GCOV_033_010_D_103_....h5  #peak #talk
 *   https://host/scene.tif
 *
 * Markdown headings start a group; trailing `#tags` on a heading apply to the
 * whole group, on a path line to that scene. A parenthetical on the heading is
 * kept as the group's note. Code fences and prose are ignored, so a notes file
 * can be fed in unedited.
 *
 * @returns {{group: string, note: string, path: string, tags: string[]}[]}
 */
export function parseSceneList(text) {
  const out = [];
  let group = '';
  let note = '';
  let groupTags = [];
  const takeTags = (s) => {
    const tags = [];
    const rest = s.replace(/(^|\s)#([\w][\w:.-]*)/g, (_, pre, t) => { tags.push(normTag(t)); return pre; }).trim();
    return { rest, tags };
  };
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      const { rest, tags } = takeTags(h[1]);
      const paren = /^(.*?)\s*\((.*)\)\s*$/.exec(rest);
      group = (paren ? paren[1] : rest).trim();
      note = paren ? paren[2].trim() : '';
      groupTags = tags;
      continue;
    }
    const cleaned = line.replace(/^[-*]\s+/, '').replace(/^`|`$/g, '');
    if (!/^(\/|\.\.?\/|~\/|https?:\/\/|s3:\/\/)\S/.test(cleaned)) continue;
    const sp = cleaned.search(/\s/);
    const path = sp < 0 ? cleaned : cleaned.slice(0, sp);
    const { tags } = takeTags(sp < 0 ? '' : cleaned.slice(sp));
    out.push({ group, note, path, tags: [...new Set([...groupTags, ...tags])] });
  }
  return out;
}

function ringBbox(geometry) {
  if (!geometry) return undefined;
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const walk = (c) => {
    if (typeof c[0] === 'number') {
      if (c[0] < w) w = c[0]; if (c[0] > e) e = c[0];
      if (c[1] < s) s = c[1]; if (c[1] > n) n = c[1];
    } else c.forEach(walk);
  };
  walk(geometry.coordinates);
  return Number.isFinite(w) ? [w, s, e, n] : undefined;
}

function mediaType(name) {
  if (/\.(h5|hdf5|he5)$/i.test(name)) return 'application/x-hdf5';
  if (/\.tiff?$/i.test(name)) return 'image/tiff; application=geotiff';
  if (/\.vrt$/i.test(name)) return 'application/xml';
  if (/\.(ntf|nitf)$/i.test(name)) return 'application/vnd.nitf';
  return 'application/octet-stream';
}

/**
 * Build one STAC Item for a scene.
 * @param {object} o
 * @param {string} o.href      Asset href (relative to the collection file, or absolute URL)
 * @param {string} [o.name]    Filename used for parsing (defaults to basename of href)
 * @param {string} [o.group]   Site/event the scene belongs to
 * @param {string} [o.note]    Free-text note for the group
 * @param {string[]} [o.tags]  Free-form tags → properties.keywords
 * @param {object} [o.geometry] GeoJSON footprint (WGS84); null when unknown
 * @param {string} [o.source]  Original path, kept for provenance
 */
export function buildSceneItem({ href, name, group, note, tags = [], geometry = null, source }) {
  const file = name || basename(href);
  const n = parseNisarFilename(file);
  const properties = { title: file };
  if (n) {
    // A pair has no single instant: STAC wants datetime null + a start/end range.
    if (n.secondaryStart) {
      properties.datetime = null;
      properties.start_datetime = n.start;
      properties.end_datetime = n.secondaryEnd;
    } else {
      properties.datetime = n.start;
      properties.start_datetime = n.start;
      properties.end_datetime = n.end;
    }
    properties.platform = 'nisar';
    properties['sar:product_type'] = n.product;
    properties['sar:frequency_band'] = 'L';
    if (n.polarizations) properties['sar:polarizations'] = n.polarizations;
    properties['sat:orbit_state'] = n.direction;
    properties['sat:relative_orbit'] = n.track;
    properties['nisar:frame'] = n.frame;
    properties['nisar:cycle'] = n.cycle;
    if (n.secondaryCycle != null) properties['nisar:secondary_cycle'] = n.secondaryCycle;
    properties['nisar:track_frame'] = n.trackFrame;
    properties['nisar:mode'] = `${n.mode}_${n.polMode}`;
  } else {
    properties.datetime = null;
  }
  if (group) properties['sardine:group'] = group;
  if (note) properties['sardine:note'] = note;
  const keywords = [...new Set(tags.map(normTag).filter(Boolean))];
  if (keywords.length) properties.keywords = keywords;
  if (source) properties['sardine:source'] = source;

  const item = {
    type: 'Feature',
    stac_version: '1.1.0',
    id: file.replace(/\.[^.]+$/, ''),
    geometry,
    properties,
    assets: { data: { href, type: mediaType(file), roles: ['data'] } },
    links: [],
  };
  const bbox = ringBbox(geometry);
  if (bbox) item.bbox = bbox;
  return item;
}

export function buildSceneCollection(items, { title, description } = {}) {
  const fc = {
    type: 'FeatureCollection',
    'sardine:collection': SCENE_COLLECTION_VERSION,
    features: items,
  };
  if (title) fc.title = title;
  if (description) fc.description = description;
  return fc;
}

// ─── Reading side (UI) ──────────────────────────────────────────────────────
// These accept both STAC Items and the older flat catalogs
// (properties.url / filename / track / frame).

/** Best loadable URL for a feature; relative hrefs resolve against baseUrl. */
export function sceneUrl(feature, baseUrl) {
  const p = feature?.properties || {};
  const assets = feature?.assets || {};
  const asset = assets.data
    || Object.values(assets).find((a) => Array.isArray(a?.roles) && a.roles.includes('data'))
    || Object.values(assets)[0];
  const href = p.presigned_url || p.url || p.s3_url || asset?.href || null;
  if (!href) return null;
  if (!baseUrl || /^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  try { return new URL(href, baseUrl).href; } catch { return href; }
}

export function sceneName(feature, idx = 0) {
  const p = feature?.properties || {};
  return p.filename || p.title || p.name || p.granule_id || feature?.id || `Scene ${idx + 1}`;
}

export function sceneGroup(feature) {
  const p = feature?.properties || {};
  return p['sardine:group'] || p.group || feature?.collection || '';
}

/** ISO date (YYYY-MM-DD) for sorting/labels; pairs report their later date. */
export function sceneDate(feature) {
  const p = feature?.properties || {};
  const d = p.datetime || p.end_datetime || p.start_datetime || p.date || '';
  return typeof d === 'string' ? d.slice(0, 10) : '';
}

/** Short human label: "GCOV · 12 Oct 2026 · 010_D_103" (falls back to the name). */
export function sceneLabel(feature, idx = 0) {
  const p = feature?.properties || {};
  // Fixed month names: Intl's short months vary by ICU version ("Sep"/"Sept").
  const day = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  };
  const paired = p.datetime == null && p.start_datetime && p.end_datetime;
  let when = sceneDate(feature) ? day(sceneDate(feature)) : '';
  if (paired) {
    // "17–29 Jan 2026", "30 Sep–12 Oct 2026", "28 Dec 2025–9 Jan 2026"
    const a = day(p.start_datetime).split(' ');
    const b = day(p.end_datetime).split(' ');
    const keep = a[2] !== b[2] ? 3 : a[1] !== b[1] ? 2 : 1;
    when = `${a.slice(0, keep).join(' ')}–${b.join(' ')}`;
  }
  const tf = p['nisar:track_frame']
    || (p.track != null && p.frame != null ? `T${p.track}F${p.frame}` : '');
  const parts = [p['sar:product_type'], when, tf].filter(Boolean);
  return parts.length >= 2 ? parts.join(' · ') : sceneName(feature, idx);
}

/**
 * Every facet value a scene can be filtered by: its keywords first, then the
 * derived product type and orbit direction, lowercased and de-duplicated.
 * Track/frame is deliberately not a chip — one per geometry floods the row;
 * it is in the label, so the text filter finds it.
 */
export function sceneTags(feature) {
  const p = feature?.properties || {};
  const tags = [];
  const add = (t) => { if (t != null && t !== '') tags.push(normTag(t)); };
  (Array.isArray(p.keywords) ? p.keywords : []).forEach(add);
  (Array.isArray(p.tags) ? p.tags : typeof p.tags === 'string' ? p.tags.split(',') : []).forEach(add);
  add(p['sar:product_type']);
  add(p['sat:orbit_state']);
  return [...new Set(tags)];
}

/** [[tag, count], …] over the given features, most frequent first. */
export function tagCounts(features) {
  const counts = new Map();
  for (const f of features || []) {
    for (const t of sceneTags(f)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Split a collection's tags into a compact filter UI model.
 *
 * `key:value` tags become facets — one dropdown per key — and the rest stay
 * as chips. A long tag vocabulary as one flat chip wall pushes the scene list
 * off the panel; a facet costs one row however many values it has.
 *
 * Counts follow faceted-search convention: a facet's values are counted over
 * the scenes matching every OTHER filter, so you can switch value within a
 * facet; chips are counted over the current result. Anything that cannot
 * narrow the result (one value, on every remaining scene) is left out unless
 * it is the active choice.
 *
 * @returns {{ facets: Array<{key: string, active: string, values: Array<[string, number]>}>,
 *             chips: Array<[string, number]> }}
 */
export function tagFacets(features, { tags = [], text = '' } = {}) {
  const active = [...tags].map(normTag);
  const keyOf = (t) => (t.includes(':') ? t.slice(0, t.indexOf(':')) : null);
  const current = filterScenes(features, { tags: active, text });

  const chips = tagCounts(current)
    .filter(([t, n]) => keyOf(t) == null && (n < current.length || active.includes(t)));
  for (const t of active) {
    if (keyOf(t) == null && !chips.some(([c]) => c === t)) chips.unshift([t, 0]);
  }

  const keys = new Set();
  for (const f of features || []) for (const t of sceneTags(f)) if (keyOf(t)) keys.add(keyOf(t));
  const facets = [];
  for (const key of [...keys].sort()) {
    const mine = active.find((t) => keyOf(t) === key) || '';
    const pool = filterScenes(features, { tags: active.filter((t) => keyOf(t) !== key), text });
    const values = tagCounts(pool).filter(([t]) => keyOf(t) === key);
    if (mine && !values.some(([t]) => t === mine)) values.unshift([mine, 0]);
    const narrows = values.length > 1 || (values.length === 1 && values[0][1] < pool.length);
    if (mine || narrows) facets.push({ key, active: mine, values });
  }
  return { facets, chips };
}

/** Scenes matching ALL selected tags and the free-text query. */
export function filterScenes(features, { tags = [], text = '' } = {}) {
  const want = [...tags].map(normTag);
  const q = text.trim().toLowerCase();
  return (features || []).filter((f, i) => {
    if (want.length) {
      const have = new Set(sceneTags(f));
      if (!want.every((t) => have.has(t))) return false;
    }
    if (!q) return true;
    const p = f.properties || {};
    const hay = [sceneName(f, i), sceneGroup(f), sceneLabel(f, i), p.track, p.frame, p['sardine:note']]
      .filter((x) => x != null).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

/** Group scenes for display: [{group, scenes}] in first-seen order, each date-sorted. */
export function groupScenes(features) {
  const groups = new Map();
  for (const f of features || []) {
    const g = sceneGroup(f);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(f);
  }
  return [...groups.entries()].map(([group, scenes]) => ({
    group,
    scenes: scenes.slice().sort((a, b) => sceneDate(a).localeCompare(sceneDate(b))),
  }));
}
