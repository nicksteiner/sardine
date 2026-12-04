/**
 * Figure style — the single source of truth for how *exported figures* look.
 *
 * This is deliberately separate from the app's UI THEME (theme-tokens.js). The
 * UI is a dark navy instrument panel; a figure that goes into a paper, poster,
 * or slide wants a different, restrained house style. Two presets:
 *
 *   - 'publication' (default): white ground, near-black ink, sans labels with
 *     mono only for numerics, hairline OPEN chrome — no pill boxes, no dashed
 *     border, no rounded insets. Matches the Nature/RSE house style already used
 *     by the chart SVGs (svg-export.js).
 *   - 'dark': the legacy on-screen look, kept for presentation/projector use.
 *
 * Draw helpers read the *active* style (setFigureStyle → getFigureStyle) rather
 * than threading a param through ~15 functions. Each export function sets the
 * style once, synchronously, at entry; there is no concurrency within a single
 * export call, so a module-level active binding is safe.
 */

import { FONTS } from './theme-tokens.js';

// Sans for labels/titles; mono ONLY for coordinate + dB numerics (where digit
// alignment helps). Serif optional for a formal title.
const SANS  = FONTS.body;    // 'IBM Plex Sans'
const MONO  = FONTS.mono;    // numerics
const TITLE = FONTS.display; // 'Space Grotesk'

// Publication figures use ONE face. Every journal artwork guide asks for
// Helvetica or Arial (Nature: "sans-serif, preferably Helvetica or Arial";
// Science, AGU, Elsevier the same), and system faces keep the SVG's live text
// portable — a web font is not installed on the art editor's machine. Their
// figures are tabular, so a mono face buys nothing for numerals.
const JOURNAL = "Helvetica, Arial, 'Liberation Sans', 'Nimbus Sans', sans-serif";

// ── Publication (light) — the default ───────────────────────────────────────
// Set to journal artwork rules (Nature "Guide to preparing final artwork",
// Elsevier artwork sizing, AGU graphic requirements — reviewed 2026-12):
// white page, black ink, one Helvetica/Arial face at 5–7 pt at the stated
// final width, regular weight, 0.5 pt rules. Chrome sits in MARGINS around the
// image (axes left/bottom, colour bar right, legend and credit below) instead
// of on it — nothing overprints the data except the scale bar and user marks.
export const PUBLICATION = Object.freeze({
  id: 'publication',

  // 'margins': the export canvas grows gutters for chrome. 'overlay' (dark):
  // chrome is drawn on the image, as on screen.
  layout: 'margins',

  // Page is white. `background` is the NO-DATA ground, confined to the map
  // frame: a neutral light gray, because white no-data reads as a bright valid
  // pixel in a dB ramp and hides the scene footprint (matplotlib set_bad, GMT).
  page: '#ffffff',
  background: '#d9d9d9',

  ink:        '#000000',
  inkSoft:    '#000000',
  inkMuted:   '#000000',
  hairline:   '#000000', // neatline, ticks, colour-bar keyline
  gridLine:   'rgba(0,0,0,0.4)', // optional gridlines, 0.25 pt, clipped to the frame
  accent:     '#000000', // chrome carries no colour: colour implies data

  // Halo only for text that must sit ON pixels (scale-bar label, mark
  // readouts): thin, opaque. Margin text is drawn without it.
  halo:        'rgba(255,255,255,1)',
  haloWidthEm: 0.06,

  panelFill:   null,
  panelStroke: null,
  borderStyle: 'none', // the neatline is drawn by the margin layout
  borderColor: '#000000',
  radius: 0,

  fontLabel:   JOURNAL,
  fontTitle:   JOURNAL,
  fontNumeric: JOURNAL,
  // Regular weight throughout; bold is reserved for the panel letter.
  weightTitle: 400,
  weightNumeric: 400,

  cornerCoords: false,   // replaced by labelled axes
  letterSpacedCredit: false,

  // Legend swatches follow the display guns; the key never relies on hue
  // alone — each row carries its R/G/B letter in black.
  channelColors: { R: '#d62728', G: '#2ca02c', B: '#1f77b4' },

  branding: false,
});

// ── Dark (legacy app look) — for presentation/projector ─────────────────────
export const DARK_FIGURE = Object.freeze({
  id: 'dark',

  layout: 'overlay',
  page: '#0a1628',
  background: '#0a1628',

  ink:        '#e8edf5',
  inkSoft:    '#8fa4c4',
  inkMuted:   '#5a7099',
  hairline:   '#1e3a5f',
  gridLine:   'rgba(30, 58, 95, 0.14)',
  accent:     '#4ec9d4',

  // Dark preset uses subtle panels for legibility instead of halos.
  halo:       null,
  haloWidthEm: 0,

  // Dark keeps subtle panels so light chrome stays legible over bright imagery,
  // but drops the dashed border and heavy rounding for a cleaner read.
  panelFill:   'rgba(10, 22, 40, 0.72)',
  panelStroke: 'rgba(120, 150, 190, 0.28)',
  borderStyle: 'solid-thin',
  borderColor: '#1e3a5f',
  radius: 2,

  fontLabel:   SANS,
  fontTitle:   TITLE,
  fontNumeric: MONO,
  weightTitle: 600,
  weightNumeric: 500,

  cornerCoords: true,
  letterSpacedCredit: true,

  channelColors: { R: '#ff5c5c', G: '#3ddc84', B: '#4ea8ff' },

  branding: false,
});

const PRESETS = { publication: PUBLICATION, dark: DARK_FIGURE };

let _active = PUBLICATION;

/** Resolve a theme name (or object) to a style preset. Unknown → publication. */
export function resolveFigureStyle(theme) {
  if (theme && typeof theme === 'object' && theme.id) return theme;
  return PRESETS[theme] || PUBLICATION;
}

/** Set the active figure style for the current (synchronous) export call. */
export function setFigureStyle(theme) {
  _active = resolveFigureStyle(theme);
  return _active;
}

/** Read the active figure style. */
export function getFigureStyle() {
  return _active;
}

// ── Size-proportional scaling ────────────────────────────────────────────────
// Chrome (fonts, bars, pads) was tuned to read well on a ~900px-wide figure.
// The legacy scale factor was device-pixel-ratio only, so a 3200px full-res
// export drew the SAME absolute 13px labels — microscopic relative to the image.
// Instead, scale chrome by the figure's own size so text stays proportional at
// any export resolution.

// Chrome type is sized as a fixed FRACTION of the figure's short edge, so it
// reads correctly on full-screen / full-resolution exports (the common case)
// — not off a small nominal reference, which left labels tiny on big canvases.
//
// Target: the ~12px "body" chrome size should land at short-edge / BODY_DIVISOR.
// BODY_DIVISOR = 32 → body ≈ 3.1% of the short edge: readable but restrained —
// the imagery, not the chrome, should carry the figure (was 28 / 3.6%, which
// read a touch heavy). The per-tier sizes (tick 12 · title 13 · branding 18 …)
// scale together from this, their ratios already close to a golden progression.
const BODY_NOMINAL = 12;   // the reference "body" px used throughout draw* helpers
const BODY_DIVISOR = 32;   // body text = shortEdge / 32  (~3.1% of short edge)

// Reference short-edge at which the nominal 12px renders 1:1.
const NOMINAL_SHORT_EDGE = BODY_NOMINAL * BODY_DIVISOR; // = 384

// Clamp so thumbnails keep legible chrome and enormous exports don't explode.
const MIN_FACTOR = 1.0;
const MAX_FACTOR = 10.0;

/**
 * Scale factor for figure chrome given the output canvas size (device px).
 * Multiply tuned pixel sizes by this so labels/bars track the figure.
 *
 * @param {number} W canvas width (device px)
 * @param {number} H canvas height (device px)
 * @returns {number}
 */
export function figureScale(W, H) {
  const shortEdge = Math.min(W || NOMINAL_SHORT_EDGE, H || NOMINAL_SHORT_EDGE);
  const f = shortEdge / NOMINAL_SHORT_EDGE;
  return Math.max(MIN_FACTOR, Math.min(MAX_FACTOR, f));
}

/**
 * Build the chrome-scale function used throughout figure export. Replaces the
 * old `s = v => round(v * dpr)`: chrome now scales with FIGURE SIZE, not dpr.
 * (glCanvas dimensions already bake in dpr, so scaling by size covers it.)
 *
 * @param {number} W canvas width (device px)
 * @param {number} H canvas height (device px)
 * @returns {(v:number)=>number}
 */
export function makeScale(W, H) {
  // Publication figures: type is set in POINTS at a declared final width, so
  // the nominal 12 px "body" is BODY_PT whatever the canvas or its aspect.
  const factor = _pxPerPt ? _pxPerPt * (BODY_PT / BODY_NOMINAL) : figureScale(W, H);
  return (v) => Math.round(v * factor);
}

// ── Point-based metrics (publication) ───────────────────────────────────────
// Journals specify type at FINAL PRINTED SIZE: Nature 5–7 pt (8 pt bold panel
// letter), Elsevier 7 pt, AGU 8 pt (6 pt GRL). The short-edge rule above made
// body text 5.9 pt at single column but 12 pt at double column for the same
// export. With a declared final width, 1 pt = outputWidthPx / widthPt.

/** Column widths offered in the Publish panel (mm). Nature: 89 / 120 / 183. */
export const FINAL_WIDTHS_MM = Object.freeze({ single: 89, onehalf: 120, double: 183 });
export const DEFAULT_FINAL_WIDTH_MM = FINAL_WIDTHS_MM.double;
const BODY_PT = 7;

let _pxPerPt = 0; // 0 → legacy size-proportional scaling (dark theme)

/** Width of the final figure in points. */
export function finalWidthPt(finalWidthMm = DEFAULT_FINAL_WIDTH_MM) {
  return (finalWidthMm / 25.4) * 72;
}

/**
 * Declare the output scale for the current (synchronous) export call:
 * device px per printed point. Pass 0 to return to size-proportional scaling.
 */
export function setFigurePxPerPt(pxPerPt) {
  _pxPerPt = pxPerPt > 0 ? pxPerPt : 0;
}

/** Device px for a length in printed points (0 when no final width is set). */
export function pt(v) {
  return v * _pxPerPt;
}
