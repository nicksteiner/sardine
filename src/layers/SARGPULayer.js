import { Layer, project32, picking } from '@deck.gl/core';
import { Model, Geometry } from '@luma.gl/engine';
import { getColormapId, getStretchModeId, glslColormaps } from './shaders.js';
import { normalizeColormapBand } from '../utils/colormap.js';
import { applyWebGLFilter, FILTER_TYPE_IDS } from '../gpu/webgl-spatial-filter.js';
import { debugLog } from '../utils/debug-log.js';

/** Finite stand-in for NaN in R32F textures; the shader's isNodata() tests `< -1e30`. */
export const NODATA_SENTINEL = Math.fround(-3.0e38);

/**
 * Replace NaN with NODATA_SENTINEL. Returns the input untouched when it holds
 * no NaN (the common case) and a copy otherwise, so callers' arrays are never
 * mutated.
 */
export function sanitizeNaN(arr) {
  let i = 0;
  const n = arr.length;
  for (; i < n; i++) if (arr[i] !== arr[i]) break;
  if (i === n) return arr;
  const out = new Float32Array(arr);
  for (; i < n; i++) if (out[i] !== out[i]) out[i] = NODATA_SENTINEL;
  return out;
}

/**
 * Colorblind mode IDs for shader uniform.
 * 0 = off, 1 = deuteranopia, 2 = protanopia, 3 = tritanopia
 */
export const COLORBLIND_MODE_IDS = {
  off: 0,
  deuteranopia: 1,
  protanopia: 2,
  tritanopia: 3,
};


/**
 * Simple vertex shader using deck.gl's project module
 */
const vs = `#version 300 es
#define SHADER_NAME sar-gpu-layer-vertex

in vec3 positions;
in vec2 texCoords;

out vec2 vTexCoord;

void main() {
  // Convert LNGLAT world coordinates to clip space using deck.gl's projection
  // positions is [longitude, latitude, 0] in world coordinates
  vec3 position64Low = vec3(0.0);  // No 64-bit precision needed for now
  vec3 offset = vec3(0.0);          // No offset
  vec4 commonPosition;              // Output from projection

  gl_Position = project_position_to_clipspace(positions, position64Low, offset, commonPosition);
  vTexCoord = texCoords;
}
`;

/**
 * Scalar uniforms of the SAR shader as one std140 uniform block (deck.gl 9 /
 * luma.gl 9: per-draw scalars go through a shader module's uniform buffer,
 * not model.setUniforms). Order here IS the block layout — vec4s first, then
 * floats — and the GLSL block is generated from this same list so JS and
 * shader can never disagree. Sampler uniforms stay as bindings.
 */
const SAR_UNIFORMS = [
  // Bounds for UV remapping: full-extent corrections cover imageBounds, tile covers tileBounds
  ['uImageBounds', 'vec4'],      // [minX, minY, maxX, maxY] of full image
  ['uTileBounds', 'vec4'],       // [minX, minY, maxX, maxY] of this tile
  ['uMin', 'float'],
  ['uMax', 'float'],
  ['uUseDecibels', 'float'],
  ['uColormap', 'float'],
  ['uReverseColormap', 'float'],  // > 0.5 = invert ramp input (label cmap excluded)
  ['uGamma', 'float'],
  ['uStretchMode', 'float'],
  ['uMode', 'float'],             // 0 = single-band + colormap, 1 = RGB composite
  ['uMaskInvalid', 'float'],      // > 0.5 = hide invalid (0) and fill (255) pixels
  ['uMaskLayoverShadow', 'float'],// > 0.5 = hide layover/shadow (mask < 100)
  ['uUseCoherenceMask', 'float'], // > 0.5 = apply coherence/auxiliary mask
  ['uCoherenceThreshold', 'float'],
  ['uCoherenceThresholdMax', 'float'],
  ['uCoherenceMaskMode', 'float'],// 0 = mask below min, 1 = mask outside [min,max]
  ['uVerticalDisplacement', 'float'], // > 0.5 = divide by cos(incidence angle)
  ['uValueScale', 'float'],       // unit conversion, e.g. λ/4π for phase(rad) → LOS meters
  // Per-correction enable flags (> 0.5 = subtract this correction)
  ['uCorIono', 'float'],
  ['uCorTropo', 'float'],
  ['uCorSET', 'float'],
  ['uCorRamp', 'float'],
  // Per-channel min/max for RGB mode
  ['uMinR', 'float'], ['uMaxR', 'float'],
  ['uMinG', 'float'], ['uMaxG', 'float'],
  ['uMinB', 'float'], ['uMaxB', 'float'],
  ['uSaturation', 'float'],       // RGB saturation multiplier (1.0 = no change)
  ['uColorblindMode', 'float'],   // 0=off, 1=deuteranopia, 2=protanopia, 3=tritanopia
  ['uClassMode', 'float'],        // > 0.5 = class-map lookup instead of ramp
  ['uClassPaletteEntries', 'float'], // authored class count (unused in shader; for parity)
  ['uOpacity', 'float'],          // layer opacity multiplier (1.0 = fully opaque)
  // Colormap band: pixels whose display value (dB or linear) falls inside
  // [uBandMin, uBandMax] use their own colormap stretched over just that range;
  // everything else keeps the base colormap + contrast. Single-band mode only.
  ['uBandEnabled', 'float'],
  ['uBandMin', 'float'],
  ['uBandMax', 'float'],
  ['uBandColormap', 'float'],
  ['uBandReverse', 'float'],
];

const sarUniformBlockGLSL = `layout(std140) uniform sarUniforms {
${SAR_UNIFORMS.map(([name, type]) => `  ${type} ${name};`).join('\n')}
};`;

/** luma.gl shader module: block name is `${name}Uniforms` → `sarUniforms`. */
export const sarUniforms = {
  name: 'sar',
  fs: sarUniformBlockGLSL,
  uniformTypes: Object.fromEntries(
    SAR_UNIFORMS.map(([name, type]) => [name, type === 'vec4' ? 'vec4<f32>' : 'f32'])
  ),
};

/**
 * Fragment shader - SAR processing (dB, colormap, stretch)
 * Supports both single-band (colormap) and RGB (3-band composite) modes.
 */
const fs = `#version 300 es
#define SHADER_NAME sar-gpu-layer-fragment

precision highp float;

// Single-band texture (always bound)
uniform sampler2D uTexture;
// RGB-mode textures (only used when uMode > 0.5)
uniform sampler2D uTextureG;
uniform sampler2D uTextureB;
// Mask texture (NISAR §4.3.3: 0=invalid, 1-5=valid, 255=fill)
uniform sampler2D uTextureMask;
// Coherence mask texture (GUNW: threshold low-coherence pixels)
uniform sampler2D uTextureCoherence;
// Incidence angle texture (for vertical displacement correction)
uniform sampler2D uTextureIncidence;
// Phase correction textures — individual layers, subtracted independently on GPU
uniform sampler2D uTexCorIono;       // unit 6: ionosphere (per-tile, same grid as data)
uniform sampler2D uTexCorTropo;      // unit 7: troposphere (full-extent, needs UV remap)
uniform sampler2D uTexCorSET;        // unit 8: solid earth tides (full-extent, needs UV remap)
uniform sampler2D uTexCorRamp;       // unit 9: planar ramp (full-extent, needs UV remap)
// Class-map palette: 256×1 RGBA, one texel per class index (the GeoTIFF's
// embedded ColorMap). Sampled only when uClassMode > 0.5.
uniform sampler2D uClassPalette;

// Scalar uniforms live in the sar uniform block, declared by the sarUniforms
// shader module (injected ahead of this source by luma.gl); the block has no
// instance name, so members are referenced bare (uMin, uMode, …).

in vec2 vTexCoord;
out vec4 fragColor;

// ─── Shared: dB scaling + contrast + stretch ─────────────────────────

// Amplitude → display units (dB when enabled, else unchanged)
float toDisplay(float amplitude) {
  return uUseDecibels > 0.5 ? 10.0 * log2(max(amplitude, 1e-10)) * 0.30103 : amplitude;
}

// Display value → [0,1] via contrast window + stretch
float stretchValue(float x, float cMin, float cMax) {
  float value = clamp((x - cMin) / (cMax - cMin), 0.0, 1.0);

  int stretchMode = int(uStretchMode + 0.5);
  if (stretchMode == 1) {
    value = sqrt(value);
  } else if (stretchMode == 2) {
    value = pow(max(value, 0.0), 1.0 / 3.0);
  } else if (stretchMode == 3) {
    float k = pow(10.0, 1.0 + uGamma);
    value = log(1.0 + k * value) / log(1.0 + k);
  } else if (stretchMode == 4) {
    value = pow(value, uGamma);
  } else if (stretchMode == 5) {
    float gain = uGamma * 8.0;
    float raw = 1.0 / (1.0 + exp(-gain * (value - 0.5)));
    float lo = 1.0 / (1.0 + exp(gain * 0.5));
    float hi = 1.0 / (1.0 + exp(-gain * 0.5));
    float denom = hi - lo;
    value = denom > 0.0 ? clamp((raw - lo) / denom, 0.0, 1.0) : value;
  }

  return value;
}

float processChannel(float amplitude, float cMin, float cMax) {
  return stretchValue(toDisplay(amplitude), cMin, cMax);
}

// ─── Colormaps (imported from shaders.js - single source of truth) ──
${glslColormaps}

// Colormap dispatch by COLORMAP_IDS (reverse ignored for label, id 10)
vec3 colormapById(int colormapId, float value, bool reverse) {
  float cmapInput = (reverse && colormapId != 10) ? (1.0 - value) : value;
  if (colormapId == 1) return viridis(cmapInput);
  if (colormapId == 2) return inferno(cmapInput);
  if (colormapId == 3) return plasma(cmapInput);
  if (colormapId == 4) return phaseColormap(cmapInput);
  if (colormapId == 5) return twilightMap(cmapInput);
  if (colormapId == 6) return sardineMap(cmapInput);
  if (colormapId == 7) return floodMap(cmapInput);
  if (colormapId == 8) return divergingMap(cmapInput);
  if (colormapId == 9) return polarimetricMap(cmapInput);
  if (colormapId == 10) return labelMap(value);
  if (colormapId == 11) return rdbuMap(cmapInput);
  if (colormapId == 12) return romaOMap(cmapInput);
  if (colormapId == 13) return magma(cmapInput);
  if (colormapId == 14) return cividisMap(cmapInput);
  if (colormapId == 15) return turboMap(cmapInput);
  if (colormapId == 16) return batlowMap(cmapInput);
  if (colormapId == 17) return coherenceMap(cmapInput);
  return grayscale(cmapInput);
}

// ─── Nodata ─────────────────────────────────────────────────────────
// NaN never reaches the GPU: _createR32FTexture rewrites it to NODATA_SENTINEL
// (-3e38) before upload, and this test replaces isnan(). GLSL isnan() is
// optimised away by some drivers (fast-math), so NaN nodata rendered as
// opaque black on those GPUs while software renderers showed it transparent.
// Any bilinear blend that touches a sentinel texel stays below the threshold,
// so edges behave as NaN propagation did.
bool isNodata(float v) { return v < -1.0e30; }

// ─── H/Alpha/Entropy: Cloude-Pottier eigendecomposition on GPU ───────
// Computes H (entropy), α (alpha angle), A (anisotropy) per fragment
// from 9 covariance matrix textures uploaded to units 0-8.
// Texture mapping in h-alpha mode:
//   unit 0 (uTexture)          → C11 (HHHH)
//   unit 1 (uTextureG)         → C22 (HVHV)
//   unit 2 (uTextureB)         → C33 (VVVV)
//   unit 3 (uTextureMask)      → C12_re (Re(HHHV))
//   unit 4 (uTextureCoherence) → C12_im (Im(HHHV))
//   unit 5 (uTextureIncidence) → C13_re (Re(HHVV))
//   unit 6 (uTexCorIono)       → C13_im (Im(HHVV))
//   unit 7 (uTexCorTropo)      → C23_re (Re(HVVV))
//   unit 8 (uTexCorSET)        → C23_im (Im(HVVV))

const float HA_SQRT2 = 1.41421356;
const float HA_LOG3  = 1.09861229;
const float HA_R2D   = 57.29577951;
const float HA_2PI3  = 2.09439510;

// Eigenvector alpha angle via cofactor of (T - λI), column 0.
// Returns angle in degrees [0, 90].
float haAlpha(float t11, float t22, float t33,
              vec2 t12, vec2 t13, vec2 t23,
              float absT23sq, float lam) {
  float v0 = (t22 - lam) * (t33 - lam) - absT23sq;
  // v1 = conj(t13)·t23 - conj(t12)·(t33-λ)
  vec2 v1 = vec2(
    t13.x*t23.x + t13.y*t23.y - t12.x*(t33 - lam),
    t13.x*t23.y - t13.y*t23.x + t12.y*(t33 - lam)
  );
  // v2 = conj(t12·t23) - conj(t13)·(t22-λ)
  vec2 v2 = vec2(
    t12.x*t23.x - t12.y*t23.y - t13.x*(t22 - lam),
    -(t12.x*t23.y + t12.y*t23.x) + t13.y*(t22 - lam)
  );
  float normSq = v0*v0 + dot(v1,v1) + dot(v2,v2);
  if (normSq <= 1e-20) return 45.0;
  return acos(min(abs(v0) / sqrt(normSq), 1.0)) * HA_R2D;
}

// ─── Main ────────────────────────────────────────────────────────────

void main() {
  // Warped-mesh tiles (W033) can map vertices beyond the texture: drop those
  // texels instead of smearing the clamped edge. Plain quads stay in [0,1].
  if (vTexCoord.x < 0.0 || vTexCoord.x > 1.0 || vTexCoord.y < 0.0 || vTexCoord.y > 1.0) discard;

  // ── Class-map mode: integer label → palette lookup (before any ramp) ──
  if (uClassMode > 0.5) {
    float amp = texture(uTexture, vTexCoord).r;
    // 0 / NaN are background — transparent (SAR nodata convention).
    if (amp == 0.0 || isNodata(amp)) { fragColor = vec4(0.0); return; }
    float idx = floor(amp + 0.5);                 // nearest integer class
    float u = (idx + 0.5) / 256.0;                // center-sample the 256-wide palette
    vec3 classColor = texture(uClassPalette, vec2(clamp(u, 0.0, 1.0), 0.5)).rgb;
    fragColor = vec4(classColor, uOpacity);
    return;
  }

  if (uMode > 2.5) {
    // ── Dual-pol H/α/γ: 2×2 eigendecomposition + coherence passthrough ──
    // Texture layout: unit 0=C11(HHHH), 1=C22(HVHV), 2=γ(coherence),
    //                 3=C12_re(Re(HHHV)), 4=C12_im(Im(HHHV))
    float c11   = texture(uTexture, vTexCoord).r;           // HHHH
    float c22   = texture(uTextureG, vTexCoord).r;           // HVHV
    float c12re = texture(uTextureMask, vTexCoord).r;        // Re(HHHV)
    float c12im = texture(uTextureCoherence, vTexCoord).r;   // Im(HHHV)

    // Coherence: may need UV remap if full-extent texture (like incidence angle)
    // When imageBounds != tileBounds, remap UV from tile space to image space
    float gamma;
    vec4 ib = uImageBounds;
    vec4 tb = uTileBounds;
    bool needsRemap = (ib.x != tb.x || ib.y != tb.y || ib.z != tb.z || ib.w != tb.w);
    if (needsRemap) {
      vec2 geoPos = vec2(
        mix(tb.x, tb.z, vTexCoord.x),
        mix(tb.w, tb.y, vTexCoord.y)
      );
      vec2 cohUV = clamp(vec2(
        (geoPos.x - ib.x) / (ib.z - ib.x),
        (ib.w - geoPos.y) / (ib.w - ib.y)
      ), 0.0, 1.0);
      gamma = texture(uTextureB, cohUV).r;
    } else {
      gamma = texture(uTextureB, vTexCoord).r;
    }

    // Nodata: both diagonal terms zero
    if (c11 <= 0.0 && c22 <= 0.0) {
      fragColor = vec4(0.0);
      return;
    }

    // 2×2 eigenvalues via quadratic formula
    float trace = c11 + c22;
    float diff = (c11 - c22) / 2.0;
    float absC12sq = c12re * c12re + c12im * c12im;
    float disc = sqrt(diff * diff + absC12sq);
    float l1 = max(trace / 2.0 + disc, 0.0);
    float l2 = max(trace / 2.0 - disc, 0.0);

    float span = l1 + l2;
    if (span <= 1e-20) { fragColor = vec4(0.0); return; }

    // Pseudo-probabilities
    float p1 = l1 / span;
    float p2 = l2 / span;

    // Entropy: H = -Σ pi·log₂(pi)  — log base 2 for 2×2
    const float HA_LN2 = 0.693147180;
    float H = 0.0;
    if (p1 > 1e-10) H -= p1 * log(p1) / HA_LN2;
    if (p2 > 1e-10) H -= p2 * log(p2) / HA_LN2;

    // Eigenvector alpha: v = [l - C22, C12*], alpha = acos(|v0|/||v||)
    float v0_1 = l1 - c22;
    float normSq1 = v0_1 * v0_1 + absC12sq;
    float alpha1 = (normSq1 > 1e-20)
      ? acos(min(abs(v0_1) / sqrt(normSq1), 1.0)) * HA_R2D : 45.0;

    float v0_2 = l2 - c22;
    float normSq2 = v0_2 * v0_2 + absC12sq;
    float alpha2 = (normSq2 > 1e-20)
      ? acos(min(abs(v0_2) / sqrt(normSq2), 1.0)) * HA_R2D : 45.0;

    float alpha = p1 * alpha1 + p2 * alpha2;

    // Map H/α/γ through per-channel contrast + stretch
    vec3 rgb = vec3(
      processChannel(H, uMinR, uMaxR),
      processChannel(alpha, uMinG, uMaxG),
      processChannel(gamma, uMinB, uMaxB)
    );

    fragColor = vec4(rgb, 1.0);

  } else if (uMode > 1.5) {
    // ── H/Alpha/Entropy: full eigendecomposition in fragment shader ──
    // Read 9 covariance matrix elements from texture units 0–8
    float c11   = texture(uTexture, vTexCoord).r;           // HHHH
    float c22   = texture(uTextureG, vTexCoord).r;          // HVHV
    float c33   = texture(uTextureB, vTexCoord).r;          // VVVV
    float c12re = texture(uTextureMask, vTexCoord).r;       // Re(HHHV)
    float c12im = texture(uTextureCoherence, vTexCoord).r;  // Im(HHHV)
    float c13re = texture(uTextureIncidence, vTexCoord).r;  // Re(HHVV)
    float c13im = texture(uTexCorIono, vTexCoord).r;        // Im(HHVV)
    float c23re = texture(uTexCorTropo, vTexCoord).r;       // Re(HVVV)
    float c23im = texture(uTexCorSET, vTexCoord).r;         // Im(HVVV)

    // Nodata: all diagonal power == 0
    if (c11 <= 0.0 && c22 <= 0.0 && c33 <= 0.0) {
      fragColor = vec4(0.0);
      return;
    }

    // Build coherency matrix T3 = U·C·U†  (Pauli basis)
    float t11 = (c11 + c33 + 2.0*c13re) / 2.0;
    float t22v = (c11 + c33 - 2.0*c13re) / 2.0;
    float t33v = c22;
    vec2  t12 = vec2((c11 - c33) / 2.0, -c13im);
    vec2  t13 = vec2((c12re + c23re) / HA_SQRT2, (c12im - c23im) / HA_SQRT2);
    vec2  t23 = vec2((c12re - c23re) / HA_SQRT2, (c12im + c23im) / HA_SQRT2);

    float trace = t11 + t22v + t33v;
    if (trace <= 1e-20) { fragColor = vec4(0.0); return; }

    // Eigenvalues via Cardano's trigonometric method
    float absT12sq = dot(t12, t12);
    float absT13sq = dot(t13, t13);
    float absT23sq = dot(t23, t23);

    float m = trace / 3.0;
    float d1 = t11 - m, d2 = t22v - m, d3 = t33v - m;
    float p = (d1*d1 + d2*d2 + d3*d3 + 2.0*(absT12sq + absT13sq + absT23sq)) / 6.0;

    float l1, l2, l3;
    if (p <= 1e-20) {
      l1 = m; l2 = m; l3 = m;
    } else {
      // det(T - mI) via cofactor expansion
      float reT12T23T13c = (t12.x*t23.x - t12.y*t23.y)*t13.x
                         + (t12.x*t23.y + t12.y*t23.x)*t13.y;
      float detS = d1*(d2*d3 - absT23sq) - absT12sq*d3 - absT13sq*d2 + 2.0*reT12T23T13c;
      float q = detS / 2.0;
      float sqrtP = sqrt(p);
      float r = clamp(q / (p * sqrtP), -1.0, 1.0);
      float phi = acos(r) / 3.0;
      l1 = m + 2.0*sqrtP*cos(phi);
      l2 = m + 2.0*sqrtP*cos(phi - HA_2PI3);
      l3 = m + 2.0*sqrtP*cos(phi + HA_2PI3);
    }

    // Sort descending
    if (l1 < l2) { float t = l1; l1 = l2; l2 = t; }
    if (l1 < l3) { float t = l1; l1 = l3; l3 = t; }
    if (l2 < l3) { float t = l2; l2 = l3; l3 = t; }
    l1 = max(l1, 0.0); l2 = max(l2, 0.0); l3 = max(l3, 0.0);

    float span = l1 + l2 + l3;
    if (span <= 1e-20) { fragColor = vec4(0.0); return; }

    // Eigenvector alpha angles
    float a1 = haAlpha(t11, t22v, t33v, t12, t13, t23, absT23sq, l1);
    float a2 = haAlpha(t11, t22v, t33v, t12, t13, t23, absT23sq, l2);
    float a3 = haAlpha(t11, t22v, t33v, t12, t13, t23, absT23sq, l3);

    // Pseudo-probabilities
    float p1 = l1/span, p2 = l2/span, p3 = l3/span;

    // Entropy H = -Σ pi·log₃(pi)
    float H = 0.0;
    if (p1 > 1e-10) H -= p1 * log(p1) / HA_LOG3;
    if (p2 > 1e-10) H -= p2 * log(p2) / HA_LOG3;
    if (p3 > 1e-10) H -= p3 * log(p3) / HA_LOG3;

    // Mean alpha
    float alpha = p1*a1 + p2*a2 + p3*a3;

    // Anisotropy
    float A = (l2 + l3 > 1e-20) ? (l2 - l3) / (l2 + l3) : 0.0;

    // Map H/α/A through per-channel contrast + stretch (reuse processChannel)
    vec3 rgb = vec3(
      processChannel(H, uMinR, uMaxR),
      processChannel(alpha, uMinG, uMaxG),
      processChannel(A, uMinB, uMaxB)
    );

    fragColor = vec4(rgb, 1.0);

  } else if (uMode > 0.5) {
    // ── RGB composite mode: 3 separate R32F textures ──
    float ampR = texture(uTexture, vTexCoord).r;
    float ampG = texture(uTextureG, vTexCoord).r;
    float ampB = texture(uTextureB, vTexCoord).r;

    vec3 rgb = vec3(
      processChannel(ampR, uMinR, uMaxR),
      processChannel(ampG, uMinG, uMaxG),
      processChannel(ampB, uMinB, uMaxB)
    );

    // Saturation stretch: scale away from per-pixel luminance
    if (uSaturation != 1.0) {
      float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
      rgb = clamp(vec3(luma) + (rgb - vec3(luma)) * uSaturation, 0.0, 1.0);
    }

    // Colorblind-safe remap: replace RGB color cube with CVD-distinguishable colors.
    // Each column is the display color for that data channel (R, G, B).
    int cvdMode = int(uColorblindMode + 0.5);
    if (cvdMode == 1 || cvdMode == 2) {
      // Deuteranopia / Protanopia (red-green): Orange / Blue / Light
      mat3 cvd = mat3(
        1.0, 0.5, 0.0,    // col0: data-R → Orange
        0.0, 0.35, 1.0,   // col1: data-G → Blue
        0.85, 0.85, 0.75  // col2: data-B → Warm light gray
      );
      rgb = clamp(cvd * rgb, 0.0, 1.0);
    } else if (cvdMode == 3) {
      // Tritanopia (blue-yellow): Red / Green / Magenta
      mat3 cvd = mat3(
        1.0, 0.1, 0.1,   // col0: data-R → Red
        0.1, 1.0, 0.1,   // col1: data-G → Green
        0.7, 0.0, 0.7    // col2: data-B → Magenta (not blue)
      );
      rgb = clamp(cvd * rgb, 0.0, 1.0);
    }

    // Any channel valid → visible
    bool anyValid = (ampR != 0.0 && !isNodata(ampR)) ||
                    (ampG != 0.0 && !isNodata(ampG)) ||
                    (ampB != 0.0 && !isNodata(ampB));
    float alpha = anyValid ? 1.0 : 0.0;

    // Apply mask: NISAR uint8 mask
    // 0=invalid, 1=valid, 2+=layover/shadow flags, 255=fill
    if (uMaskInvalid > 0.5 || uMaskLayoverShadow > 0.5) {
      float maskVal = texture(uTextureMask, vTexCoord).r;
      if (uMaskInvalid > 0.5 && (maskVal < 0.5 || maskVal > 254.5)) alpha = 0.0;
      // Layover/shadow: mask > 1 (not pure-valid) and not fill
      if (uMaskLayoverShadow > 0.5 && maskVal > 1.5 && maskVal < 254.5) alpha = 0.0;
    }

    // Coherence/auxiliary mask (same logic as single-band path)
    if (uUseCoherenceMask > 0.5) {
      float auxVal = texture(uTextureCoherence, vTexCoord).r;
      if (isNodata(auxVal)) {
        alpha = 0.0;
      } else if (uCoherenceMaskMode < 0.5) {
        if (auxVal < uCoherenceThreshold) alpha = 0.0;
      } else {
        if (auxVal < uCoherenceThreshold || auxVal > uCoherenceThresholdMax) alpha = 0.0;
      }
    }

    fragColor = vec4(rgb, alpha * uOpacity);
  } else {
    // ── Single-band mode: R32F texture + colormap ──
    float amplitude = texture(uTexture, vTexCoord).r;

    // Phase corrections: subtract each enabled correction directly from GPU textures
    // GUNW nodata is NaN (not zero) — zero phase is valid (no displacement)
    if (!isNodata(amplitude)) {
      // Ionosphere: per-tile texture, same grid as data — use vTexCoord directly
      if (uCorIono > 0.5) {
        float v = texture(uTexCorIono, vTexCoord).r;
        if (!isNodata(v)) amplitude -= v;
      }
      // Full-extent corrections: remap tile UV → image UV for proper sampling
      if (uCorTropo > 0.5 || uCorSET > 0.5 || uCorRamp > 0.5) {
        // vTexCoord mapping: x: 0→west(minX), 1→east(maxX)
        //                    y: 0→north(maxY), 1→south(minY) (image is north-up)
        vec2 geoPos = vec2(
          mix(uTileBounds.x, uTileBounds.z, vTexCoord.x),
          mix(uTileBounds.w, uTileBounds.y, vTexCoord.y)
        );
        // Map geo position to correction texture UV (correction also north-up: y=0 is north)
        vec2 corUV = vec2(
          (geoPos.x - uImageBounds.x) / (uImageBounds.z - uImageBounds.x),
          (uImageBounds.w - geoPos.y) / (uImageBounds.w - uImageBounds.y)
        );
        // Clamp to valid range (tiles at image edge may extend slightly)
        corUV = clamp(corUV, 0.0, 1.0);

        if (uCorTropo > 0.5) {
          float v = texture(uTexCorTropo, corUV).r;
          if (!isNodata(v)) amplitude -= v;
        }
        if (uCorSET > 0.5) {
          float v = texture(uTexCorSET, corUV).r;
          if (!isNodata(v)) amplitude -= v;
        }
        if (uCorRamp > 0.5) {
          float v = texture(uTexCorRamp, corUV).r;
          if (!isNodata(v)) amplitude -= v;
        }
      }
    }

    // Unit conversion (e.g. unwrapped phase in radians → LOS meters via λ/4π).
    // Must run after the phase corrections above (those are in radians) and
    // before the vertical cos(θ) projection below (which expects meters).
    amplitude = amplitude * uValueScale;

    // Vertical displacement: divide LOS by cos(θ) to get vertical component
    // Incidence angle is a full-extent grid — remap UV like cube corrections
    if (uVerticalDisplacement > 0.5) {
      vec2 incGeoPos = vec2(
        mix(uTileBounds.x, uTileBounds.z, vTexCoord.x),
        mix(uTileBounds.w, uTileBounds.y, vTexCoord.y)
      );
      vec2 incUV = clamp(vec2(
        (incGeoPos.x - uImageBounds.x) / (uImageBounds.z - uImageBounds.x),
        (uImageBounds.w - incGeoPos.y) / (uImageBounds.w - uImageBounds.y)
      ), 0.0, 1.0);
      float thetaDeg = texture(uTextureIncidence, incUV).r;
      if (!isNodata(thetaDeg) && thetaDeg > 0.0) {
        float thetaRad = thetaDeg * 3.14159265 / 180.0;
        amplitude = amplitude / cos(thetaRad);
      }
    }

    float x = toDisplay(amplitude);
    vec3 rgb;
    if (uBandEnabled > 0.5 && x >= uBandMin && x <= uBandMax) {
      rgb = colormapById(int(uBandColormap + 0.5), stretchValue(x, uBandMin, uBandMax), uBandReverse > 0.5);
    } else {
      rgb = colormapById(int(uColormap + 0.5), stretchValue(x, uMin, uMax), uReverseColormap > 0.5);
    }

    float alpha = (amplitude == 0.0 || isNodata(amplitude)) ? 0.0 : 1.0;

    // Apply mask: NISAR uint8 (0=invalid, 1=valid, 2+=layover/shadow, 255=fill)
    if (uMaskInvalid > 0.5 || uMaskLayoverShadow > 0.5) {
      float maskVal = texture(uTextureMask, vTexCoord).r;
      if (uMaskInvalid > 0.5 && (maskVal < 0.5 || maskVal > 254.5)) alpha = 0.0;
      if (uMaskLayoverShadow > 0.5 && maskVal > 1.5 && maskVal < 254.5) alpha = 0.0;
    }

    // Auxiliary mask (coherence for GUNW, incidence angle for GCOV)
    if (uUseCoherenceMask > 0.5) {
      float auxVal = texture(uTextureCoherence, vTexCoord).r;
      if (isNodata(auxVal)) {
        alpha = 0.0;
      } else if (uCoherenceMaskMode < 0.5) {
        // Mode 0: mask below min threshold (coherence mode)
        if (auxVal < uCoherenceThreshold) alpha = 0.0;
      } else {
        // Mode 1: mask outside [min, max] range (incidence angle mode)
        if (auxVal < uCoherenceThreshold || auxVal > uCoherenceThresholdMax) alpha = 0.0;
      }
    }

    fragColor = vec4(rgb, alpha * uOpacity);
  }
}
`;

/**
 * SARGPULayer - Custom GPU-accelerated SAR rendering layer
 *
 * Pure GPU pipeline: R32F texture upload → shader processing → display
 * No CPU preprocessing - all dB/colormap/stretch done in fragment shader
 */
export class SARGPULayer extends Layer {
  getShaders() {
    return {
      vs,
      fs,
      modules: [project32, picking, sarUniforms]  // deck projection + picking, plus our uniform block
    };
  }

  initializeState() {
    // Initialize state - create geometry in updateState when we have bounds
    // wrappers: raw WebGLTexture → borrowed luma.gl Texture used for bindings (see _wrap)
    this.setState({ needsGeometryUpdate: true, wrappers: new Map() });

    // Setup WebGL context loss/restore handlers
    const { gl } = this.context;
    if (gl && gl.canvas) {
      // Store bound handlers so we can remove them in finalizeState
      this.handleContextLost = (event) => {
        event.preventDefault(); // Prevent default context loss behavior
        console.warn('[SARGPULayer] WebGL context lost');
        this.setState({ contextLost: true });
      };

      this.handleContextRestored = () => {
        debugLog('[SARGPULayer] WebGL context restored, recreating resources');
        this.setState({
          contextLost: false,
          needsGeometryUpdate: true,
          model: null,
          texture: null,
          textureG: null,
          textureB: null,
          textureMask: null,
          textureCoherence: null,
          textureIncidence: null,
          texCorIono: null,
          texCorTropo: null,
          texCorSET: null,
          texCorRamp: null,
          texCov12Re: null,
          texCov12Im: null,
          texCov13Re: null,
          texCov13Im: null,
          texCov23Re: null,
          texCov23Im: null,
        });
        // Trigger re-render by setting needsUpdate
        this.setNeedsUpdate();
      };

      gl.canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
      gl.canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);
    }
  }

  /**
   * deck.gl pushes props for all of its standard shader modules (layer,
   * shadow, lighting, …) onto every model; our hand-built Model only has
   * the modules it declares, so forward just those and skip luma's
   * "Module X not found" warnings.
   */
  setShaderModuleProps(...propsList) {
    for (const model of this.getModels()) {
      const known = model.shaderInputs?.modules || {};
      for (const props of propsList) {
        const filtered = {};
        for (const name of Object.keys(props)) if (name in known) filtered[name] = props[name];
        if (Object.keys(filtered).length) model.shaderInputs.setProps(filtered);
      }
    }
  }

  // Override: we draw a static quad, not instanced rendering.
  // Return 0 so deck.gl skips attribute buffer management entirely.
  // Our draw() renders the geometry directly via model.draw().
  getNumInstances() {
    return 0;
  }

  updateState({ props, oldProps }) {
    const { gl } = this.context;
    const { data, width, height, bounds } = props;

    // Skip updates if WebGL context is lost
    if (this.state.contextLost) {
      console.warn('[SARGPULayer] Skipping update while WebGL context is lost');
      return;
    }

    // Create or update model geometry when bounds change.
    // Shader program is compiled only once; subsequent bounds changes just
    // update the vertex attributes via setGeometry() to avoid recompilation.
    const { mesh } = props;
    if (this.state.needsGeometryUpdate || bounds !== oldProps.bounds || mesh !== oldProps.mesh) {
      if (!mesh && (!bounds || bounds.length !== 4)) {
        console.error('[SARGPULayer] Cannot create geometry without valid bounds');
        return;
      }

      let geometry;
      if (mesh) {
        // Reprojection (W033): the tile is drawn through a warped mesh whose
        // vertices sit in the view's CRS and whose texCoords were found by
        // projecting each vertex back into the image. Texels outside [0,1]
        // are discarded in the fragment shader.
        geometry = new Geometry({
          topology: 'triangle-list',
          attributes: {
            positions: { size: 3, value: mesh.positions },
            texCoords: { size: 2, value: mesh.texCoords }
          },
          indices: { value: mesh.indices }
        });
      } else {
        const [minX, minY, maxX, maxY] = bounds;

        const positions = new Float32Array([
          minX, minY, 0,  maxX, minY, 0,  maxX, maxY, 0,
          minX, minY, 0,  maxX, maxY, 0,  minX, maxY, 0
        ]);

        const texCoords = new Float32Array([
          0, 1,  1, 1,  1, 0,
          0, 1,  1, 0,  0, 0
        ]);

        geometry = new Geometry({
          topology: 'triangle-list',
          attributes: {
            positions: { size: 3, value: positions },
            texCoords: { size: 2, value: texCoords }
          }
        });
      }

      if (this.state.model && !this.state.needsGeometryUpdate) {
        // Model exists and shader hasn't changed — just update geometry
        this.state.model.setGeometry(geometry);
      } else {
        // First creation or context restore — compile shader + create model
        if (this.state.model) {
          this.state.model.destroy();
        }

        let model;
        try {
          model = new Model(this.context.device, {
            id: `${this.props.id}-model`,
            ...this.getShaders(),
            geometry,
            parameters: {
              blend: true,
              blendColorOperation: 'add',
              blendColorSrcFactor: 'src-alpha',
              blendColorDstFactor: 'one-minus-src-alpha',
              blendAlphaOperation: 'add',
              blendAlphaSrcFactor: 'src-alpha',
              blendAlphaDstFactor: 'one-minus-src-alpha',
              depthWriteEnabled: false,
              depthCompare: 'always',
            }
          });
        } catch (err) {
          console.error('[SARGPULayer] Shader compilation failed:', err.message);
          const infoLog = err.infoLog || err.shaderLog || '';
          if (infoLog) console.error('[SARGPULayer] Shader log:', infoLog);
          return;
        }

        this.setState({ model, needsGeometryUpdate: false });
      }
    }

    // Upload R32F texture(s) when data changes
    const { dataR, dataG, dataB, mode = 'single' } = props;
    const isRGB = mode === 'rgb';
    const isHAlpha = mode === 'h-alpha';
    const isDualPolHAlpha = mode === 'dual-pol-h-alpha';

    if (isRGB || isHAlpha || isDualPolHAlpha) {
      // RGB / H-Alpha mode: upload 3 separate R32F textures (diagonal covariance or RGB bands)
      const rChanged = dataR !== oldProps.dataR;
      const gChanged = dataG !== oldProps.dataG;
      const bChanged = dataB !== oldProps.dataB;
      const sizeChanged = width !== oldProps.width || height !== oldProps.height;

      if (dataR && dataG && dataB && (rChanged || gChanged || bChanged || sizeChanged)) {
        const texR = this._createR32FTexture(dataR, width, height);
        const texG = this._createR32FTexture(dataG, width, height);
        const texB = this._createR32FTexture(dataB, width, height);

        if (texR && texG && texB) {
          // Clean up old textures
          if (this.state.texture) this._deleteTexture(this.state.texture);
          if (this.state.textureG) this._deleteTexture(this.state.textureG);
          if (this.state.textureB) this._deleteTexture(this.state.textureB);

          this.setState({ texture: texR, textureG: texG, textureB: texB });
        } else {
          console.error('[SARGPULayer] Failed to create one or more RGB textures');
        }
      }
    } else if (data && (data !== oldProps.data || width !== oldProps.width || height !== oldProps.height)) {
      const texture = this._createR32FTexture(data, width, height);

      if (texture) {
        if (this.state.texture) this._deleteTexture(this.state.texture);
        this.setState({ texture });
      }
    }

    // ── Speckle filter (WebGL2 FBO pass — no CPU readback) ─────────────
    const { speckleFilterType, speckleKernelSize = 3, speckleENL = 4, speckleDamping = 1.0 } = props;
    const filterActive = speckleFilterType && speckleFilterType !== 'none';
    // Tile plus a margin of neighbouring pixels (tile-halo.js): the filter
    // input when present, so kernels are not cut off at the tile edge.
    const { filterHalo } = props;
    const filterChanged = speckleFilterType !== oldProps.speckleFilterType ||
      filterHalo !== oldProps.filterHalo ||
      speckleKernelSize !== oldProps.speckleKernelSize ||
      (speckleENL || 4) !== (oldProps.speckleENL || 4) ||
      (speckleDamping || 1) !== (oldProps.speckleDamping || 1);

    // Detect whether any raw texture was just (re-)uploaded this cycle
    const singleDataChanged = !isRGB && data && (data !== oldProps.data || width !== oldProps.width || height !== oldProps.height);
    const rgbDataChanged = isRGB && dataR && dataG && dataB &&
      (dataR !== oldProps.dataR || dataG !== oldProps.dataG || dataB !== oldProps.dataB ||
       width !== oldProps.width || height !== oldProps.height);
    const anyDataChanged = singleDataChanged || rgbDataChanged;

    // Clean up old filtered textures when filter is deactivated or params change
    if (filterChanged || anyDataChanged) {
      if (this.state.filteredTexture) { this._deleteTexture(this.state.filteredTexture); }
      if (this.state.filteredTextureG) { this._deleteTexture(this.state.filteredTextureG); }
      if (this.state.filteredTextureB) { this._deleteTexture(this.state.filteredTextureB); }
      this.setState({ filteredTexture: null, filteredTextureG: null, filteredTextureB: null });
    }

    // Run filter if active and data or params changed
    if (filterActive && (anyDataChanged || filterChanged)) {
      const filterOpts = {
        type: speckleFilterType,
        kernelSize: speckleKernelSize,
        enl: speckleENL || 4,
        damping: speckleDamping || 1.0,
      };

      const haloFits = filterHalo &&
        filterHalo.width === width + 2 * filterHalo.pad[0] &&
        filterHalo.height === height + 2 * filterHalo.pad[1];
      const runFilter = (rawTexture, padded) => {
        if (haloFits && padded) {
          const tmp = this._createR32FTexture(padded, filterHalo.width, filterHalo.height);
          if (tmp) {
            const out = applyWebGLFilter(gl, tmp, width, height, { ...filterOpts, pad: filterHalo.pad, step: filterHalo.step });
            this._deleteTexture(tmp);
            return out;
          }
        }
        return applyWebGLFilter(gl, rawTexture, width, height, filterOpts);
      };

      if (isRGB && this.state.texture && this.state.textureG && this.state.textureB) {
        const fR = runFilter(this.state.texture, filterHalo?.bands?.R);
        const fG = runFilter(this.state.textureG, filterHalo?.bands?.G);
        const fB = runFilter(this.state.textureB, filterHalo?.bands?.B);
        if (fR) this.setState({ filteredTexture: fR });
        if (fG) this.setState({ filteredTextureG: fG });
        if (fB) this.setState({ filteredTextureB: fB });
      } else if (!isRGB && this.state.texture) {
        const fTex = runFilter(this.state.texture, filterHalo?.bands?.data);
        if (fTex) this.setState({ filteredTexture: fTex });
      }
    }

    // Upload mask texture when dataMask changes
    const { dataMask } = props;
    if (dataMask && (dataMask !== oldProps.dataMask || width !== oldProps.width || height !== oldProps.height)) {
      const texMask = this._createR32FTexture(dataMask, width, height, true);
      if (texMask) {
        if (this.state.textureMask) this._deleteTexture(this.state.textureMask);
        this.setState({ textureMask: texMask });
      }
    }

    // Upload the class-map palette texture (256×1 RGBA) when classPalette changes.
    // classPalette is a Uint8Array of length 256*3 (packed RGB per class index),
    // built from the GeoTIFF's embedded ColorMap. Rebuilt only on identity change.
    const { classPalette } = props;
    if (classPalette && classPalette !== oldProps.classPalette) {
      const texPal = this._createPaletteTexture(classPalette);
      if (texPal) {
        if (this.state.texturePalette) this._deleteTexture(this.state.texturePalette);
        this.setState({ texturePalette: texPal });
      }
    } else if (!classPalette && oldProps.classPalette && this.state.texturePalette) {
      this._deleteTexture(this.state.texturePalette);
      this.setState({ texturePalette: null });
    }

    // Upload coherence texture when dataCoherence changes
    const { dataCoherence, coherenceWidth, coherenceHeight } = props;
    const cohW = coherenceWidth || width;
    const cohH = coherenceHeight || height;
    if (dataCoherence && (dataCoherence !== oldProps.dataCoherence || cohW !== (oldProps.coherenceWidth || oldProps.width) || cohH !== (oldProps.coherenceHeight || oldProps.height))) {
      const texCoh = this._createR32FTexture(dataCoherence, cohW, cohH);
      if (texCoh) {
        if (this.state.textureCoherence) this._deleteTexture(this.state.textureCoherence);
        this.setState({ textureCoherence: texCoh });
      }
    }

    // Upload incidence angle texture (for vertical displacement correction)
    const { dataIncidence, incidenceWidth, incidenceHeight } = props;
    const incW = incidenceWidth || width;
    const incH = incidenceHeight || height;
    if (dataIncidence && (dataIncidence !== oldProps.dataIncidence || incW !== (oldProps.incidenceWidth || oldProps.width) || incH !== (oldProps.incidenceHeight || oldProps.height))) {
      const texInc = this._createR32FTexture(dataIncidence, incW, incH);
      if (texInc) {
        if (this.state.textureIncidence) this._deleteTexture(this.state.textureIncidence);
        this.setState({ textureIncidence: texInc });
      }
    }

    // Upload individual phase correction textures (each at its own native resolution)
    const corSlots = [
      { prop: 'dataCorIono', state: 'texCorIono', wProp: 'corIonoWidth', hProp: 'corIonoHeight' },
      { prop: 'dataCorTropo', state: 'texCorTropo', wProp: 'corTropoWidth', hProp: 'corTropoHeight' },
      { prop: 'dataCorSET', state: 'texCorSET', wProp: 'corSETWidth', hProp: 'corSETHeight' },
      { prop: 'dataCorRamp', state: 'texCorRamp', wProp: 'corRampWidth', hProp: 'corRampHeight' },
    ];
    for (const slot of corSlots) {
      const data = props[slot.prop];
      const oldData = oldProps[slot.prop];
      const w = props[slot.wProp] || width;
      const h = props[slot.hProp] || height;
      if (data && (data !== oldData || w !== (oldProps[slot.wProp] || oldProps.width) || h !== (oldProps[slot.hProp] || oldProps.height))) {
        const tex = this._createR32FTexture(data, w, h);
        if (tex) {
          if (this.state[slot.state]) this._deleteTexture(this.state[slot.state]);
          this.setState({ [slot.state]: tex });
        }
      }
      // Clear when removed
      if (!data && oldData && this.state[slot.state]) {
        this._deleteTexture(this.state[slot.state]);
        this.setState({ [slot.state]: null });
      }
    }

    // pixelMode / classMode toggle: re-set min/mag filters on existing amplitude
    // textures without re-uploading. Mask stays NEAREST always; class mode forces
    // NEAREST so integer labels aren't interpolated.
    if (props.pixelMode !== oldProps.pixelMode || props.classMode !== oldProps.classMode) {
      const filter = (props.pixelMode || props.classMode) ? gl.NEAREST : gl.LINEAR;
      const ampTextures = [
        this.state.texture, this.state.textureG, this.state.textureB,
        this.state.filteredTexture, this.state.filteredTextureG, this.state.filteredTextureB,
      ];
      for (const tex of ampTextures) {
        if (!tex) continue;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    // Upload 6 off-diagonal covariance textures for H/Alpha/Entropy GPU mode
    // These reuse texture units 3–8 (normally mask/coherence/incidence/corrections)
    if (isHAlpha || isDualPolHAlpha) {
      const covSlots = [
        { prop: 'dataCov12Re', state: 'texCov12Re' },
        { prop: 'dataCov12Im', state: 'texCov12Im' },
        { prop: 'dataCov13Re', state: 'texCov13Re' },
        { prop: 'dataCov13Im', state: 'texCov13Im' },
        { prop: 'dataCov23Re', state: 'texCov23Re' },
        { prop: 'dataCov23Im', state: 'texCov23Im' },
      ];
      for (const slot of covSlots) {
        const covData = props[slot.prop];
        const oldCovData = oldProps[slot.prop];
        if (covData && (covData !== oldCovData || width !== oldProps.width || height !== oldProps.height)) {
          const tex = this._createR32FTexture(covData, width, height);
          if (tex) {
            if (this.state[slot.state]) this._deleteTexture(this.state[slot.state]);
            this.setState({ [slot.state]: tex });
          }
        }
      }
    }
  }

  _createR32FTexture(data, width, height, nearest = false) {
    const { gl } = this.context;

    try {
      const expected = width * height;
      let texData = data;

      // Pad undersized data (edge tiles may have fewer pixels than width×height)
      if (data.length < expected) {
        texData = new Float32Array(expected);
        texData.set(data);
      }

      // NaN → finite sentinel (see isNodata in the fragment shader). Copies
      // only when a NaN is present, so clean tiles upload without a pass.
      texData = sanitizeNaN(texData);

      // Create R32F texture using raw WebGL2 API
      // luma.gl Texture2D wrapper doesn't support R32F well in v8.5
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);

      // Upload float data as R32F
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,              // mipmap level
        gl.R32F,        // internal format
        width,
        height,
        0,              // border (must be 0)
        gl.RED,         // format
        gl.FLOAT,       // type
        texData         // Float32Array
      );

      // Set texture filtering parameters.
      // pixelMode=true forces NEAREST on amplitude textures (medical-imaging look:
      // crisp pixels, no bilinear haze). nearest=true is the always-NEAREST path
      // for categorical data (mask). Class-map mode also requires NEAREST so
      // integer labels aren't bilinearly blended into nonexistent classes.
      const useNearest = nearest || this.props.pixelMode || this.props.classMode;
      const filter = useNearest ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);

      // Check for GL errors (VRAM exhaustion won't throw, it sets an error flag)
      const glErr = gl.getError();
      if (glErr !== gl.NO_ERROR) {
        console.error(`[SARGPULayer] GL error 0x${glErr.toString(16)} after texImage2D (${width}x${height})`);
        this._deleteTexture(texture);
        return null;
      }

      // Return the raw WebGL texture; _wrap() lends it to luma.gl for binding
      return texture;
    } catch (err) {
      console.error('[SARGPULayer] Texture creation failed:', err);
      return null;
    }
  }

  /**
   * Create a 256×1 RGBA8 palette texture from a packed RGB Uint8Array
   * (length 256*3). NEAREST-filtered so class-index lookups are exact.
   * @param {Uint8Array} rgb - 256*3 packed RGB
   * @returns {WebGLTexture|null}
   */
  _createPaletteTexture(rgb) {
    const { gl } = this.context;
    try {
      const rgba = new Uint8Array(256 * 4);
      for (let i = 0; i < 256; i++) {
        rgba[i * 4 + 0] = rgb[i * 3 + 0] || 0;
        rgba[i * 4 + 1] = rgb[i * 3 + 1] || 0;
        rgba[i * 4 + 2] = rgb[i * 3 + 2] || 0;
        rgba[i * 4 + 3] = 255;
      }
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      const glErr = gl.getError();
      if (glErr !== gl.NO_ERROR) {
        console.error(`[SARGPULayer] GL error 0x${glErr.toString(16)} creating palette texture`);
        this._deleteTexture(texture);
        return null;
      }
      return texture;
    } catch (err) {
      console.error('[SARGPULayer] Palette texture creation failed:', err);
      return null;
    }
  }

  draw({ renderPass }) {
    const { model, texture, textureG, textureB, textureMask, textureCoherence,
            textureIncidence, texCorIono, texCorTropo, texCorSET, texCorRamp,
            texturePalette,
            filteredTexture, filteredTextureG, filteredTextureB,
            texCov12Re, texCov12Im, texCov13Re, texCov13Im, texCov23Re, texCov23Im } = this.state;

    if (!model || !texture) return;

    // Use filtered textures when available (GPU FBO filter output)
    const displayTex = filteredTexture || texture;
    const displayTexG = filteredTextureG || textureG;
    const displayTexB = filteredTextureB || textureB;

    const {
      contrastLimits = [-25, 0],
      useDecibels = true,
      colormap = 'grayscale',
      reverseColormap = false,
      colormapBand = null,
      gamma = 1.0,
      stretchMode = 'linear',
      rgbSaturation = 1.0,
      colorblindMode = 'off',
      mode = 'single',
      classMode = false,
      classPaletteEntries = 0,
      maskInvalid = false,
      maskLayoverShadow = false,
      useCoherenceMask = false,
      coherenceThreshold = 0.3,
      coherenceThresholdMax = 1.0,
      coherenceMaskMode = 0,
      verticalDisplacement = false,
      valueScale = 1.0,
      corIono = false,
      corTropo = false,
      corSET = false,
      corRamp = false,
      bounds = [-180, -90, 180, 90],
      imageBounds = null,
    } = this.props;

    const isRGB = mode === 'rgb';
    const isHAlpha = mode === 'h-alpha';
    const band = normalizeColormapBand(colormapBand);
    const isDualPolHAlpha = mode === 'dual-pol-h-alpha';

    try {
      // Resolve per-channel contrast limits
      // contrastLimits can be [min, max] (uniform) or {R: [min,max], G: [min,max], B: [min,max]}
      let uMin, uMax, uMinR, uMaxR, uMinG, uMaxG, uMinB, uMaxB;

      if ((isRGB || isHAlpha || isDualPolHAlpha) && contrastLimits && !Array.isArray(contrastLimits)) {
        // Per-channel object: {R: [min,max], G: [min,max], B: [min,max]}
        const rLim = contrastLimits.R || [-25, 0];
        const gLim = contrastLimits.G || [-25, 0];
        const bLim = contrastLimits.B || [-25, 0];
        uMinR = rLim[0]; uMaxR = rLim[1];
        uMinG = gLim[0]; uMaxG = gLim[1];
        uMinB = bLim[0]; uMaxB = bLim[1];
        // Set single-band min/max to R channel as fallback
        uMin = uMinR; uMax = uMaxR;
      } else {
        // Uniform array: [min, max]
        const lim = Array.isArray(contrastLimits) ? contrastLimits : [-25, 0];
        uMin = lim[0]; uMax = lim[1];
        uMinR = uMin; uMaxR = uMax;
        uMinG = uMin; uMaxG = uMax;
        uMinB = uMin; uMaxB = uMax;
      }

      // Scalar uniforms → the `sar` uniform block (SAR_UNIFORMS order).
      model.shaderInputs.setProps({
        sar: {
          uImageBounds: imageBounds || bounds,
          uTileBounds: bounds,
          uMin, uMax,
          uMinR, uMaxR,
          uMinG, uMaxG,
          uMinB, uMaxB,
          uSaturation: rgbSaturation,
          uColorblindMode: COLORBLIND_MODE_IDS[colorblindMode] || 0,
          uUseDecibels: (useDecibels && !isHAlpha && !isDualPolHAlpha) ? 1.0 : 0.0,
          uColormap: getColormapId(colormap),
          uReverseColormap: reverseColormap ? 1.0 : 0.0,
          uBandEnabled: (!isRGB && !isHAlpha && band) ? 1.0 : 0.0,
          uBandMin: band ? band.min : 0.0,
          uBandMax: band ? band.max : 1.0,
          uBandColormap: getColormapId(band ? band.colormap : 'grayscale'),
          uBandReverse: band?.reverse ? 1.0 : 0.0,
          uGamma: gamma,
          uStretchMode: getStretchModeId(stretchMode),
          uMode: isDualPolHAlpha ? 3.0 : (isHAlpha ? 2.0 : (isRGB ? 1.0 : 0.0)),
          // Class-map mode: integer label → palette texture. Only active in
          // single-band mode with a palette texture bound.
          uClassMode: (!isRGB && !isHAlpha && classMode && texturePalette) ? 1.0 : 0.0,
          uClassPaletteEntries: classPaletteEntries,
          uOpacity: (typeof this.props.opacity === 'number') ? this.props.opacity : 1.0,
          uMaskInvalid: (maskInvalid && textureMask && !isHAlpha) ? 1.0 : 0.0,
          uMaskLayoverShadow: (maskLayoverShadow && textureMask && !isHAlpha) ? 1.0 : 0.0,
          uUseCoherenceMask: (useCoherenceMask && textureCoherence && !isHAlpha) ? 1.0 : 0.0,
          uCoherenceThreshold: coherenceThreshold,
          uCoherenceThresholdMax: coherenceThresholdMax,
          uCoherenceMaskMode: coherenceMaskMode,
          uVerticalDisplacement: (verticalDisplacement && textureIncidence && !isHAlpha) ? 1.0 : 0.0,
          uValueScale: Number.isFinite(valueScale) && valueScale !== 0 ? valueScale : 1.0,
          uCorIono: (corIono && texCorIono && !isHAlpha) ? 1.0 : 0.0,
          uCorTropo: (corTropo && texCorTropo && !isHAlpha) ? 1.0 : 0.0,
          uCorSET: (corSET && texCorSET && !isHAlpha) ? 1.0 : 0.0,
          uCorRamp: (corRamp && texCorRamp) ? 1.0 : 0.0,
        },
      });

      // Sampler bindings. Every sampler2D in the shader gets a texture — the
      // optional ones fall back to the display texture so no unit is left
      // unbound (their enable flags above are 0 when the real texture is
      // absent, so the fallback is never sampled).
      // In H/Alpha mode, covariance textures reuse the mask/coherence/incidence/correction slots.
      const bind = (tex) => this._wrap(tex || displayTex);
      if (isHAlpha) {
        model.setBindings({
          uTexture: bind(displayTex),
          uTextureG: bind(displayTexG),
          uTextureB: bind(displayTexB),
          uTextureMask: bind(texCov12Re),
          uTextureCoherence: bind(texCov12Im),
          uTextureIncidence: bind(texCov13Re),
          uTexCorIono: bind(texCov13Im),
          uTexCorTropo: bind(texCov23Re),
          uTexCorSET: bind(texCov23Im),
          uTexCorRamp: bind(null),
          uClassPalette: bind(null),
        });
      } else if (isDualPolHAlpha) {
        model.setBindings({
          uTexture: bind(displayTex),
          uTextureG: bind(displayTexG),
          uTextureB: bind(displayTexB),
          uTextureMask: bind(texCov12Re),
          uTextureCoherence: bind(texCov12Im),
          uTextureIncidence: bind(null),
          uTexCorIono: bind(null),
          uTexCorTropo: bind(null),
          uTexCorSET: bind(null),
          uTexCorRamp: bind(null),
          uClassPalette: bind(null),
        });
      } else {
        model.setBindings({
          uTexture: bind(displayTex),
          uTextureG: bind(isRGB ? displayTexG : null),
          uTextureB: bind(isRGB ? displayTexB : null),
          uTextureMask: bind(textureMask),
          uTextureCoherence: bind(textureCoherence),
          uTextureIncidence: bind(textureIncidence),
          uTexCorIono: bind(texCorIono),
          uTexCorTropo: bind(texCorTropo),
          uTexCorSET: bind(texCorSET),
          uTexCorRamp: bind(texCorRamp),
          uClassPalette: bind(texturePalette),
        });
      }

      model.draw(renderPass);
    } catch (err) {
      console.error('[SARGPULayer] Draw error:', err);
    }
  }

  /**
   * Borrowed luma.gl Texture over a raw WebGLTexture, for model.setBindings.
   * The textures themselves stay raw WebGL2 (R32F upload, FBO speckle pass,
   * pixelMode filter toggles all work on the handle); luma only binds them.
   * Width/height/format are placeholders — a borrowed handle is binding-only.
   */
  _wrap(glTex) {
    if (!glTex) return null;
    const { wrappers } = this.state;
    let w = wrappers.get(glTex);
    if (!w) {
      w = this.context.device.createTexture({
        handle: glTex,
        _isHandleBorrowed: true,
        width: 1,
        height: 1,
        format: 'r32float',
        mipLevels: 1,
      });
      wrappers.set(glTex, w);
    }
    return w;
  }

  /** Delete a raw WebGLTexture and drop its borrowed wrapper. */
  _deleteTexture(glTex) {
    if (!glTex) return;
    const w = this.state.wrappers?.get(glTex);
    if (w) {
      w.destroy();
      this.state.wrappers.delete(glTex);
    }
    this.context.gl?.deleteTexture(glTex);
  }

  finalizeState() {
    super.finalizeState();

    // Remove WebGL context loss/restore event listeners
    const { gl } = this.context;
    if (gl && gl.canvas) {
      if (this.handleContextLost) {
        gl.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
      }
      if (this.handleContextRestored) {
        gl.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
      }
    }

    // Clean up resources
    if (this.state.model) this.state.model.destroy();
    if (gl) {
      if (this.state.texture) this._deleteTexture(this.state.texture);
      if (this.state.textureG) this._deleteTexture(this.state.textureG);
      if (this.state.textureB) this._deleteTexture(this.state.textureB);
      if (this.state.textureMask) this._deleteTexture(this.state.textureMask);
      if (this.state.textureCoherence) this._deleteTexture(this.state.textureCoherence);
      if (this.state.textureIncidence) this._deleteTexture(this.state.textureIncidence);
      if (this.state.texCorIono) this._deleteTexture(this.state.texCorIono);
      if (this.state.texCorTropo) this._deleteTexture(this.state.texCorTropo);
      if (this.state.texCorSET) this._deleteTexture(this.state.texCorSET);
      if (this.state.texCorRamp) this._deleteTexture(this.state.texCorRamp);
      if (this.state.texturePalette) this._deleteTexture(this.state.texturePalette);
      // Clean up FBO-filtered textures
      if (this.state.filteredTexture) this._deleteTexture(this.state.filteredTexture);
      if (this.state.filteredTextureG) this._deleteTexture(this.state.filteredTextureG);
      if (this.state.filteredTextureB) this._deleteTexture(this.state.filteredTextureB);
      // Clean up H/Alpha covariance textures
      if (this.state.texCov12Re) this._deleteTexture(this.state.texCov12Re);
      if (this.state.texCov12Im) this._deleteTexture(this.state.texCov12Im);
      if (this.state.texCov13Re) this._deleteTexture(this.state.texCov13Re);
      if (this.state.texCov13Im) this._deleteTexture(this.state.texCov13Im);
      if (this.state.texCov23Re) this._deleteTexture(this.state.texCov23Re);
      if (this.state.texCov23Im) this._deleteTexture(this.state.texCov23Im);
    }
  }
}

SARGPULayer.layerName = 'SARGPULayer';
SARGPULayer.defaultProps = {
  // Single-band mode (use {length:0} not null — deck.gl's count() requires an object)
  data: { type: 'object', value: {length: 0}, compare: false },
  // RGB mode (3 separate Float32Arrays)
  dataR: { type: 'object', value: null, compare: false },
  dataG: { type: 'object', value: null, compare: false },
  dataB: { type: 'object', value: null, compare: false },
  // Mask data (Float32Array, uint8 values: 0=invalid, 1-5=valid, 255=fill)
  dataMask: { type: 'object', value: null, compare: false },
  maskInvalid: { type: 'boolean', value: false, compare: true },
  maskLayoverShadow: { type: 'boolean', value: false, compare: true },
  // Coherence mask (GUNW: Float32Array of coherence values 0–1)
  dataCoherence: { type: 'object', value: null, compare: false },
  coherenceWidth: { type: 'number', value: 0, min: 0 },
  coherenceHeight: { type: 'number', value: 0, min: 0 },
  useCoherenceMask: { type: 'boolean', value: false, compare: true },
  coherenceThreshold: { type: 'number', value: 0.3, min: 0, max: 90.0, compare: true },
  coherenceThresholdMax: { type: 'number', value: 1.0, min: 0, max: 90.0, compare: true },
  coherenceMaskMode: { type: 'number', value: 0, min: 0, max: 1, compare: true },
  // Incidence angle texture for vertical displacement correction
  dataIncidence: { type: 'object', value: null, compare: false },
  incidenceWidth: { type: 'number', value: 0, min: 0 },
  incidenceHeight: { type: 'number', value: 0, min: 0 },
  verticalDisplacement: { type: 'boolean', value: false, compare: true },
  // Individual phase correction textures (each at native resolution)
  dataCorIono: { type: 'object', value: null, compare: false },
  corIonoWidth: { type: 'number', value: 0, min: 0 },
  corIonoHeight: { type: 'number', value: 0, min: 0 },
  corIono: { type: 'boolean', value: false, compare: true },
  dataCorTropo: { type: 'object', value: null, compare: false },
  corTropoWidth: { type: 'number', value: 0, min: 0 },
  corTropoHeight: { type: 'number', value: 0, min: 0 },
  corTropo: { type: 'boolean', value: false, compare: true },
  dataCorSET: { type: 'object', value: null, compare: false },
  corSETWidth: { type: 'number', value: 0, min: 0 },
  corSETHeight: { type: 'number', value: 0, min: 0 },
  corSET: { type: 'boolean', value: false, compare: true },
  dataCorRamp: { type: 'object', value: null, compare: false },
  corRampWidth: { type: 'number', value: 0, min: 0 },
  corRampHeight: { type: 'number', value: 0, min: 0 },
  corRamp: { type: 'boolean', value: false, compare: true },
  mode: { type: 'string', value: 'single', compare: true },  // 'single' or 'rgb'
  // Class-map mode: render integer labels via an embedded palette (see shaders.js).
  classMode: { type: 'boolean', value: false, compare: true },
  classPalette: { type: 'object', value: null, compare: false },  // Uint8Array(256*3) | null
  classPaletteEntries: { type: 'number', value: 0, min: 0, compare: true },
  width: { type: 'number', value: 256, min: 1 },
  height: { type: 'number', value: 256, min: 1 },
  bounds: { type: 'array', value: [-180, -90, 180, 90], compare: true },
  imageBounds: { type: 'array', value: null, compare: true },
  // Optional warped geometry {positions, texCoords, indices} replacing the
  // bounds quad (reprojected display, W033).
  mesh: { type: 'object', value: null, compare: false },
  // type: 'object' to accept both [min,max] and {R:[],G:[],B:[]} formats
  contrastLimits: { type: 'object', value: [-25, 0], compare: true },
  useDecibels: { type: 'boolean', value: true, compare: true },
  colormap: { type: 'string', value: 'grayscale', compare: true },
  reverseColormap: { type: 'boolean', value: false, compare: true },
  // {min, max, colormap, reverse} | null — second colormap over a value range
  colormapBand: { type: 'object', value: null, compare: true },
  gamma: { type: 'number', value: 1.0, min: 0.1, max: 10.0, compare: true },
  stretchMode: { type: 'string', value: 'linear', compare: true },
  rgbSaturation: { type: 'number', value: 1.0, min: 0.0, max: 5.0, compare: true },
  colorblindMode: { type: 'string', value: 'off', compare: true },
  // Speckle filter (WebGL2 FBO pass — WebGPU compute retained for export pipeline)
  speckleFilterType: { type: 'string', value: 'none', compare: true },
  // {pad: [x,y], step: [x,y], width, height, bands: {data}|{R,G,B}} from SARTileLayer; compared by identity.
  filterHalo: { type: 'object', value: null, compare: false },
  speckleKernelSize: { type: 'number', value: 3, min: 3, max: 15, compare: true },
  speckleENL: { type: 'number', value: 4, min: 1, compare: true },
  speckleDamping: { type: 'number', value: 1.0, min: 0, compare: true },
  // pixelMode: when true, amplitude textures use NEAREST filter (no bilinear blur).
  // Medical-imaging / ENVI look — every screen pixel reflects exactly one data pixel.
  pixelMode: { type: 'boolean', value: false, compare: true },
  // Note: coordinateSystem is NOT defined here - it will inherit from parent layer
};
