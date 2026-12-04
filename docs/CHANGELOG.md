# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-04 — Remove a stray symlink from the 1.1.0 tree

### Fixed
- `node_modules` was committed as a symlink in 1.1.0; removed, and `.gitignore` now
  ignores it as a file as well as a directory. No code changes from 1.1.0.

## [1.1.0] - 2026-12-04 — Models, scene collections, decompositions, speckle filter fixes

### Added
- **H/α/A (Cloude-Pottier) and dual-pol H/α/γ composites** (#19). H/α/A needs quad-pol
  GCOV with every off-diagonal covariance term (`HHHV`, `HHVV`, `HVVV`); the
  eigendecomposition runs in the fragment shader, with a CPU path for export and a WGSL
  batch path (`src/gpu/polsar-compute.js`). The dual-pol form needs `HHHH`, `HVHV`, `HHHV`.
  Both open with dB off and limits H [0, 1], α [0, 90]. An H/α classification plane
  (`HAlphaPlane.jsx`) plots the scene on the Cloude-Pottier zones.
- **Super-resolution ×2 model (`sar-sr-x2-l`)** in the Models panel: a 335k-parameter
  SAR-native net (1.3 MB ONNX, shipped with the app) trained self-supervised on NISAR
  GCOV multilook pairs. Runs on the active band of the ROI and shows input and output
  side by side on one stretch; click the pair to enlarge. On held-out rivers it beats
  bicubic by 4–8% RMSE in dB (1.80 vs 1.88 for 20 m→10 m, 1.26 vs 1.36 for 40 m→20 m):
  it sharpens structure a multilook blurred and cannot recover speckle-scale detail.
  Train/export with `tools/train_sar_sr.py`; `npm run test:model` checks it in-browser.
- **Enhance ×4 (`real-esrgan-x4`)**: Real-ESRGAN compact (BSD-3, 5 MB ONNX) wrapped for
  one band and treated as an image: the ROI is stretched 1–99% to [0, 1] in the domain
  the viewer shows (dB or raw, via the new `display` transform and `sardine:normalize`),
  enhanced, and mapped back to source units. Suits optical rasters; on SAR it invents
  texture and is not for reading backscatter. Export: `tools/export_realesrgan_onnx.py`.
- Model manifests gain `sardine:scale` (integer output upsampling, enhancement task
  only) and `sardine:nodata` (finite sentinel the ONNX backend substitutes for NaN and
  pads tiles with — NaN-testing ops are unreliable on the WebGPU provider) and
  `sardine:levelDb` (ROI median is shifted to this dB level for the run and back after,
  so DN-scaled rasters are not clipped); the tiled
  runner blends scaled tiles.
- **Polarimetric decompositions are back, computed from the full covariance.** Two
  entries in the RGB Composite menu on quad-pol GCOV with `isFullCovariance`:
  **Pauli** — |HH−VV|²/2, 2|HV|², |HH+VV|²/2 using Re⟨HH·VV*⟩ — and **Freeman-Durden**
  — the 1998 three-component fit (fv = 3⟨|HV|²⟩, α = −1 / β = 1 branch on the sign of
  the residual Re⟨HH·VV*⟩), R = double-bounce, G = volume, B = surface. Both conserve
  span. They replace the power-only Pauli and the mis-scaled Freeman-Durden hidden in
  the July 2026 radar audit (C5/D1). Deep links: `comp=pauli`, `comp=freeman-durden`

### Changed
- **Speckle filter ENL follows the zoom level.** The on-screen filter used a fixed ENL
  of 4. An overview has many more looks, so Lee, Enhanced Lee and Gamma-MAP read real
  texture as speckle there and smoothed like a boxcar. ENL is now estimated from the tiles
  on screen, one value per zoom level (`src/utils/enl-estimate.js`): the upper quartile of
  mean²/variance over 16×16 windows, the median across tiles, snapped to half-octave
  steps. Falls back to 4 when the data is not power. Export still uses ENL 4.
- **Speckle filter kernel defaults to 3×3** (was 7×7), in the app and in the layer and
  filter function defaults.
- **GCOV: the selected frequency takes over one zoom level sooner.** Overview tiles still
  come from the coarser frequency, but only while it is decimated at least 2×
  (`COARSE_MIN_DECIMATION` in `nisar-loader.js`); the level that showed frequency B at 1:1
  now reads frequency A, at up to 4× the chunk reads for that level.
- The Composite menu lists what the **selected frequency** can form (it used to pool
  both frequencies, offering HH/HV/VV on a dual-pol frequency B with an empty channel),
  and a decomposition only when the complex `HHVV` term is present
- **GCOV opens on frequency A, with frequency B as its overview.** The A/B selector is
  gone for GCOV (GUNW keeps it). Tiles no finer than B's grid are drawn from B, zoomed-in
  tiles, pixel values and exports from A — single-band and RGB, local file and URL.
  A full-extent RGB tile of a 31824×31680 scene went from 11.7k chunk reads (3.4 GB) to
  192 (52 MB). B is a different sub-band: mean backscatter differed by ≈0.1 dB on the scene
  measured. The status log names the overview source. `?freq=B` links still open B alone
- RGB/viewport histograms read at most 16 chunks per sample tile (`getRGBTile` `maxChunks`);
  at full extent they previously inflated the whole file per recompute
- Speckle filter dropdown restored in the display panel (hidden since March)
- **Publication figures follow journal artwork rules** (reviewed against the Nature final
  artwork guide and Elsevier/AGU sizing). One Helvetica/Arial face, regular weight, set in
  points at a chosen **final width** (new Publish control: 89 / 120 / 183 mm; body 7 pt,
  ticks 6 pt, credit 5 pt) instead of a fraction of the canvas short edge. Chrome moved
  off the image into margins: labelled axes in km (`x (km)`, `Easting (km)` for UTM;
  degrees with hemisphere letters for geographic and basemap views), colour bar with
  round ticks and a quantity title (`γ⁰ HH (dB)` for GCOV), RGB key and credit below.
  White page, grey no-data inside a 0.5 pt neatline, black cased scale bar, true minus
  signs, `−22 to −4 dB` ranges, no exponent notation, `HH` not `HHHH`. Corner coordinates
  removed; gridlines are now opt-in (default is ticks). A warning is logged when a PNG
  falls under 300 dpi at the chosen width. The dark (presentation) theme keeps its
  on-image layout and brand faces but shares the number formatting
- Scene Collection filters: `key:value` tags are grouped into one dropdown per key
  (collapsible *Filters* block) instead of a chip per value, tags that cannot narrow the
  list are dropped, scene rows show at most three bare-value tags, and the list is taller.
  A 25-chip tag wall had pushed the scene list out of the panel
- On-screen composite tiles average the complex cross term over the same sub-samples
  as the power bands (it was a single centre sample against multilooked powers)

### Fixed
- **On-screen speckle filter blanked the image.** The filter pass ran with deck.gl's
  alpha blending still enabled and wrote alpha 0, so nothing reached the filtered texture
  and the layer drew as all nodata. The pass now sets its own GL state (and restores it)
  and writes alpha 1. It also skips the NaN sentinel: averaging it into a kernel blanked
  every valid pixel within reach of a nodata pixel.
- **Speckle filter tile seams.** Each tile was filtered on its own texture, so kernels
  stopped at the tile edge and boundaries showed. Tiles now borrow a margin from their
  loaded same-zoom neighbours before filtering (`src/layers/tile-halo.js`), and map tiles
  clipped at the image edge are filtered with wider-spaced taps so the kernel covers the
  same ground as on their neighbours.
- **GPU speckle filter on export never ran.** The WebGPU filter shader used a constant
  NaN as its nodata marker, which WGSL rejects, so the shader failed to compile; WebGPU
  reports that asynchronously instead of throwing, and the filtered bands read back as
  all zeros with no CPU fallback. The shader now uses 0 for nodata (NaN is replaced
  before upload), and every WebGPU compute call checks error scopes so a GPU error
  reaches the CPU fallback.
- **WebGPU device loss**: filter pipelines are cached per device (a pipeline from a lost
  device was reused on its replacement), a replaced device's late loss callback no longer
  drops the new one, and concurrent first calls share one device. A null
  high-performance adapter now retries with the default adapter.
- GPU histogram adds each workgroup's bins straight into one 256-bin buffer: the
  scratch buffer four times the input size, its zero-fill upload and the third pass are
  gone.
- ONNX Runtime's WebGPU provider asks for the high-performance adapter.
- `npm run test:webgpu` runs the compute paths in headless Chrome against the CPU
  implementations (software adapter by default, `--hardware` for the real GPU).
- RGB composite on frequency B read frequency A's rasters onto B's grid (the loader took
  the largest 2-D shape in the file regardless of the requested frequency)
- dB toggle in global scope left the ratio channel (HH÷HV, VV÷VH) at linear contrast
  limits while R and G went to dB
- **Streaming reader dropped whole symbol-table nodes past the metadata window.** HDF5
  allocates a group's SNODs as the group grows, so one node of an early group can sit
  gigabytes into the file (NISAR GCOV `grids/frequencyA`: `mask`, `numberOfLooks`,
  `numberOfSubSwaths`, `projection` live in a node written after the rasters). The
  in-buffer B-tree walker skipped such nodes silently and returned a partial listing
  that looked complete. The group is now re-enumerated over range requests whenever any
  node is outside the buffer. Visible symptom: `projection` was never found, the loader
  fell back to EPSG:4326 over a UTM grid, `bbox=` links reported "region does not
  intersect", and Basemap mode crashed MapLibre with "Invalid LngLat latitude value"
- **Flood scenes loaded washed out (looked like nothing loaded).** Noise-subtracted GCOV
  clamps below-noise water pixels to ~1e-14 (−135 dB); on a flood scene those are several
  percent of the pixels, so the 2–98 % auto-stretch put its low end at −132 dB. Power below
  −60 dB is now left out of dB statistics (CPU and WebGPU histogram paths)
- Basemap view kept the previous source's tiles when the source changed (single band →
  RGB composite came up solid white); the tile layer is now re-keyed per source
- GUNW opened after another scene inherited that scene's contrast range and drew as one
  flat colour; a dB flip during a load no longer stretches to the outgoing image
- `bbox=` deep links in Basemap mode fitted the whole scene instead of the region
  (MapViewer ignores the file-CRS view centre); the map now fits the link's bbox once

### Added
- **Scene collections: a tagged group of scenes in one file.** `npm run catalog -- list.md
  --out <dir>` turns a plain list of paths (markdown headings = groups, `#tags`) into a STAC
  ItemCollection with footprints read from each file, plus a symlink folder one `--data-dir`
  can serve. The Scene Collection panel (now in the Data Source menu — it was unreachable)
  filters by tag chips, groups by site, draws the filtered footprints on the overview map,
  and opens up to four ticked scenes in the compare grid. `?catalog=<url>` links to one.
  Tick 2–3 scenes on one grid and *RGB from ticked* stacks them into R/G/B (oldest = red;
  click a badge to swap), for GCOV dates or GeoTIFFs. Clicking a scene loads it directly
  and the list stays open across GCOV / GUNW / GeoTIFF picks. See `docs/SCENE_COLLECTIONS.md`
- Compare grid streams NISAR GCOV from URLs (was GeoTIFF-only by URL) and now repaints
  NISAR panels as tiles refine instead of leaving the coarse first pass on screen
- **`?map=` / `?base=` deep-link parameters.** `map=0/1` turns the basemap off/on and
  `base=positron|bright|liberty|dark` picks the style. The viewer remembers each user's
  last basemap choice, so a link that needs the basemap must say `map=1`; Copy Link always
  emits it

## [1.0.2] - 2026-10-13 — Nodata on real GPUs; model links

### Fixed
- **Nodata rendered opaque black on hardware GPUs.** The demo COGs mark nodata as NaN
  and the fragment shader masked it with `isnan()`, which some GPU drivers compile out.
  On the basemap the whole bounding rectangle of the rotated scene was black; headless
  software rendering (the release check) honoured `isnan()` and hid the bug. NaN is now
  rewritten to a finite sentinel before texture upload and the shader tests that instead
- `bbox=` on a VRT link was ignored (the VRT loader skipped the deep-link region step),
  so the region fitted nothing and set no ROI

### Added
- **`?model=` deep-link parameter.** A link can name the input, the region and a
  registered model (`…&bbox=…&model=river-ice-unet-l`); the model runs on the region as
  soon as the scene loads and the overlay appears. Unknown ids are reported, never
  substituted. Copy Link emits `model=` when an overlay is active

## [1.0.1] - 2026-10-13 — Citation metadata, scientific README

### Added
- `CITATION.cff` and `.zenodo.json` so each GitHub release is archived on Zenodo with a DOI
  (the Zenodo webhook was enabled after v1.0.0 was published, so 1.0.1 is the first archived
  release)
- `docs/TUTORIALS.md`: the step-by-step workflows and control reference moved out of the README

### Changed
- README rewritten as a scientific software description: summary, statement of need,
  supported products, method definitions (dB, nodata, multilooking, stretches, composite
  formulas, indices, filters), outputs and provenance, validation, limitations, citation and
  references
- Badges: release and license badges are read from GitHub instead of being hard-coded; CI
  badge pinned to `main`

### Fixed
- **The demo opened zoomed out on the basemap.** The map view's initial zoom ignored the
  viewport size, so a scene appeared as a small tile in a country-scale view, and the demo
  link's pixel-space `c`/`z` only apply in native view. The map view now fits a newly
  loaded scene to the viewport; the demo link drops `c`/`z`. New README screenshot of the
  current UI
- CI: `SARDINE_VERSION` (export sidecars) was not bumped with `package.json` for 1.0.1, which
  failed the sidecar version test

## [1.0.0] - 2026-10-12 — First stable release

SARdine 1.0.0 is rc.9 plus the fixes below.

### Changed
- **License is now Apache 2.0.** The repo previously disagreed with itself (LICENSE
  GPLv3, README AGPL-3.0, app footer MIT); LICENSE, `package.json`, the README and the
  footer now all say Apache-2.0. The footer shows the real version instead of "v1.0"
- **River-ice U-Net weight is hosted.** The 31 MB ONNX is served from the Hugging Face
  dataset `nicksteiner/sardine-demo-data`, pinned to its upload commit, so the model
  works on the hosted build (it 404'd there before). Its breakup-front limitation is
  documented in `docs/RIVER_ICE_MODEL.md` and asserted in `npm run test:model`

### Fixed
- **Nodata and transparency in the native (no-basemap) view.** Since the deck.gl 9
  migration the view cleared to opaque near-black, so nodata, the area outside the
  frame and the gaps of a rotated scene rendered black, in the light theme too. A
  transparent view clear isn't possible in deck 9.4 (`clearColor[3] || 255`), so the
  view no longer clears and the theme background shows through

### Housekeeping
- Open PRs closed: #16 (W010) and #17 (W028) were already on main; #18 (W029
  accessibility) conflicts after the bloat audit and will be redone against 1.0

## [1.0.0-rc.9] - 2026-10-07 — Marks stay on the map plane under rotation; marks follow the image grid

### Fixed
- **Marks drifted with the view frame on a rotated or tilted map.** Deck's map
  controller rotates the map on Ctrl-drag / right-drag (bearing, pitch) and MapLibre
  follows, but the map frame assumed bearing 0 / pitch 0, so the ROI box, measured line
  and annotations stayed screen-aligned and slid off the imagery as the view turned. The
  frame now projects through `@math.gl/web-mercator`'s `WebMercatorViewport` — the same
  math deck's MapView uses — so marks are affixed to the map plane in every view. The
  exported figure skips the lon/lat graticule when the view is rotated or tilted (corner
  coordinate and scale bar remain)
- **Marks follow the image grid.** The ROI is a rectangle in image pixels; on a
  reprojected basemap that grid is rotated relative to the screen, and the box was drawn
  as a screen-axis rectangle between two projected corners. All four corners are now
  projected (drag preview too), the measured line is sampled along its image-space
  segment, and the rotation pivot sits at the image midpoint — on screen and in exported
  figures. Native view unchanged

### Added
- Streamed COG class maps: embedded color table, class names and GDAL_NODATA are honoured
  by `loadCOG` (as the local-GeoTIFF path already did), small integer rasters are sniffed
  as categorical, and class maps are resampled nearest-neighbour so boundaries don't blend
  into phantom classes
- Unit test for the map frame under bearing and pitch

## [1.0.0-rc.8] - 2026-10-07 — Marks track viewer resizes

### Fixed
- **ROI box, measured line, class map and coordinate grid no longer leave the image when
  the viewer resizes.** Collapsing the side panel, opening the bottom drawer (which the
  Line tool does), or resizing the window re-centres the imagery but did not change the
  view state, so the canvas overlays kept their stale bitmap and it was stretched to the
  new box — the marks visibly drifted off the scene until the next pan. A shared
  `useResizeTick` hook (`src/components/useResizeTick.js`) observes each overlay canvas
  and redraws on size change, in both the native and Basemap views

## [1.0.0-rc.7] - 2026-10-07 — Light mode and basemap by default; Mark & Measure; Publish

Shaped around what an emergency hydrologist does with a scene: open it on a map, mark
the water edge, measure the extent, and get a figure out.

### Changed
- **Light theme is the default** (`data-theme="light"` stamped in `index.html` so there is
  no dark flash before React mounts). Dark and SARdine-navy remain in Display → UI Theme;
  the choice persists. The pre-rc.7 implicit dark default was never a choice and migrates
  to light; dark is now stored explicitly
- **Basemap mode is the default** for any georeferenced scene (persisted in
  `sardine.mapMode`); scenes without `worldBounds` + `crs` fall back to the native grid
- Activity rail: **Analyze → Mark**, **Export → Publish**. The Mark panel opens with the
  Mark & Measure toolbar; Region of Interest, Models and ROI Profiles follow. Publish
  opens with Publish Figure, then Export Data (settings + the GeoTIFF button), RGB
  colorbar, Share Link
- Ctrl+S saves the figure with marks whenever a box or line is drawn

### Added
- **Mark & Measure toolbar** — Pan / Box / Line / Arrow / Text, one tool at a time. Box
  draws the ROI with a plain drag (single shot, Shift+drag still works everywhere); Line
  is the transect tool and opens its profile drawer. Readouts under the toolbar and on the
  overlay labels are in **ground units**: "50.2 km × 34.2 km · 1 713 km²", "59.9 km · 47°"
  (`src/utils/measure.js`: image px → lon/lat through proj4, haversine distance, so it is
  independent of the CRS's units). Pixels when the scene is not georeferenced
- **Marks on the basemap** — ROI box, measured line and arrow/text annotations are drawn
  and edited in Basemap mode through a shared view-frame contract
  (`src/utils/view-frame.js`: scene world ⇄ screen for the OrthographicView or Web
  Mercator through the image CRS). Marks persist in image pixels, so they round-trip
  between the two views, GeoJSON markup and export unchanged. MapLibre scale control on
  the map
- **Figure export from Basemap mode** — `MapViewer` exposes the same ref API as
  `SARViewer` (`getCanvas` composites basemap + data, `getFrame`); `exportFigure` /
  `exportFigureWithOverlays` take `frame` and draw a lon/lat graticule (longitude labels
  along the top edge, clear of the scale bar and credit), lon/lat corner coordinate,
  Mercator scale bar, and append the basemap credit ("© OpenStreetMap contributors ·
  OpenMapTiles · OpenFreeMap") to the attribution strip
- Exported figures draw the **measured line** and the **ground-unit readouts** of the box
  and line next to the marks (publication halo / dark pill)
- Transect profile drawer shows the line's ground length and writes `length_m` into the
  exported SVG metadata
- Unit tests: `view-frame.test.mjs` (Mercator round-trip, EPSG:4326 and UTM frames,
  device-pixel scaling), `measure.test.mjs`

### Fixed
- Histogram overlay and the figure's histogram inset follow the theme (light panel in the
  light UI and in publication figures) instead of a fixed dark panel; transect drawer
  palette follows the theme too
- Figure GeoTIFF is disabled with an explanation in Basemap mode (it reads the native grid)

## [1.0.0-rc.6] - 2026-10-06 — Basemap mode; production COG decode fix

### Added
- **Basemap mode** (W033) — a projected scene (UTM COG, streamed NISAR GCOV) is drawn on a
  Web Mercator MapLibre basemap through warped tile meshes: each lon/lat map tile projects
  a small vertex grid into the image CRS, reads the pixel window through the scene's own
  `getTile`, and hands `SARGPULayer` a `mesh` so the GPU does the warp and source pixels
  are never resampled on the CPU. Toggle in Display; styles Positron (default), Bright,
  Liberty, Dark via OpenFreeMap (keyless). Needs a scene with `worldBounds` + `crs` and a
  bbox-driven `getTile` (RGB composites, VRTs, NISAR); the single-band tiled COG path is
  not yet wired
- **Context layers in map mode** — Overture overlay moved to live 2026-09-23 tiles with
  viewport-driven fetching (`OvertureTileLayer`); a global Buildings theme from the VIDA
  Google+Microsoft+OSM PMTiles; GHS-POP 2021 population density as a raster overlay under
  the scene (`raster-overlay.js`)
- **Exposure core** (`src/utils/exposure.js`) — people (GHS-POP COG) and buildings
  (PMTiles footprints) under a polygon, computed client-side from the data files; the
  reproject demo page queries it on click. `MapViewer` gains `onClick`, `extraLayers`,
  `rasterOverlays`, `layerProps`, `tileVersion` props
- Compact header strip
- **Data opacity** slider in Basemap mode — the scene's opacity over the basemap, so
  roads, rivers and labels can show through the SAR layer

### Fixed
- Load panel no longer stays pinned at 100% after a local GeoTIFF drop, COG band switch,
  mosaic append, or NITF load/segment switch. Those paths marked 100% without resetting
  the progress surface the W030 panel keys on; progress now resets once a load has settled
- Basemap mode draws local GeoTIFFs that are not COGs (tiled or stripped, no overviews —
  e.g. a GCOV band exported from SARdine). The local loader read these whole for the
  native view but answered every `getTile` with null, so the warped map tiles came back
  empty. Tiles are now cut out of the in-memory raster (`resampleWindow`: box-average when
  shrinking, bilinear / nearest-for-class-maps when growing, NaN and nodata never blended)
- **Production builds could not decode COGs** — the README demo on GitHub Pages opened
  the scene and then showed nothing, with no error. `@developmentseed/geotiff` declares
  `sideEffects: false`, so rollup dropped the bare import in the decode-worker shim and
  emitted a 1-byte worker: eight workers with no code, every tile decode waiting forever.
  The dev server does no tree-shaking, which is why it never showed locally. A resolve
  plugin keeps that module's side effects, and `npm run build` now fails if any worker
  chunk is empty (`test/check-dist.mjs`) so a Pages deploy can't ship it again

## [1.0.0-rc.5] - 2026-10-06 — deck.gl 9.4 / luma.gl 9.4 migration

### Changed
- **deck.gl 9.4 / luma.gl 9.4** (W034) — the rendering stack moves off deck.gl 8.9 and
  luma.gl 8.5. Custom layers (`SARGPULayer`, `OpticalPeekLayer`) build their `Model` on
  the luma `Device`, carry scalar uniforms in std140 uniform blocks declared by shader
  modules (`sarUniforms`, `opticalPeekUniforms`; the GLSL block is generated from the
  same list as the JS types so they cannot drift), and bind textures through
  `model.setBindings`. Raw WebGL2 R32F textures are kept — the FBO speckle pass,
  pixel-mode filter toggles and the W033 mesh path all work on the handle — and are lent
  to luma.gl as borrowed-handle textures for binding only. Blend/depth parameters use
  luma's string form; the viewer's clear color is now a View prop; `glOptions` →
  `deviceProps.webgl`. `BitmapLayer.textureParameters` takes luma sampler props.
  `@deck.gl/mapbox` (interleaved MapLibre overlay) is installed for the W033 map frame.
  Rendering verified in-browser: single-band, RGB composite, colormap band, speckle FBO,
  Optical Peek, compare grid; console clean

### Fixed
- `vite.test.config.js` targets es2022 like the main config, so the test/demo pages start
  with the `@developmentseed/geotiff` LZW codec (top-level await) in the tree

## [1.0.0-rc.4] - 2026-10-06 — Colormap band; Copy scene for agent

### Added
- **Colormap band** — a second colormap stretched over its own value range. Pixels whose
  display value (dB when dB scaling is on, else linear) falls inside `[min, max]` take the
  band's colormap and contrast; everything else keeps the base colormap. Lets a narrow
  backscatter regime (river ice, open water) be pulled apart without washing out the rest
  of the scene. Runs in the SARGPULayer shader (single-band mode; RGB composites ignore
  it) with a matching CPU fallback. Deep link `band=min,max[,cmap[,r]]`; the export
  sidecar records the band when applied; figure export draws it as an inset on the
  colorbar. Settings persist while the band is toggled off
- **Copy scene for agent** (command palette) — the push half of the agent bridge: the
  current canvas and a Markdown grounding brief (product, polarization, CRS, bounds,
  pixel spacing, render state, open questions) go to the clipboard as one card for
  pasting into any chat. Source URLs are reduced to origin + path so presigned
  credentials and Earthdata tokens never leave, the same rule as deep links

### Fixed
- Scene grounding no longer reports the NISAR polarization picker's default (HHHH) for
  COGs and VRTs; the polarization comes from the product (VRT band description or source
  filename) or is left unknown

## [1.0.0-rc.3] - 2026-10-05 — COG streaming 3–4× faster: tile-aligned reads, worker decode

### Changed
- **COG streaming moved onto `@developmentseed/geotiff`** (W032) — the standalone reader
  under deck.gl-raster, used without its deck.gl 9 layers. URL COGs (the README hero link,
  `?cog=` composites, `?compare=` panels) now read whole internal tiles as coalesced range
  requests, decode them in a worker pool, and keep decoded tiles in a 256 MB LRU shared
  across viewport tiles, so neighbouring tiles no longer re-inflate the same data and the
  main thread stays free while panning. Overview selection and nearest/bilinear resampling
  reproduce the geotiff.js formulas, so rendered output is byte-identical (parity test on
  the demo COG). Measured on the Hugging Face hero pair, cold: first screen 4.1 s → 1.1 s,
  pan 5.7 s → 1.3 s, same bytes. geotiff.js remains for metadata, local drops, VRT sources
  and the single-COG `loadCOG` path (next phases)
- Raw GeoTIFF export of a URL COG reads only each stripe's window instead of the whole
  raster per stripe

### Build
- Vite targets `es2022` (top-level await in the reader's LZW codec) and emits workers as
  ES modules with inlined dynamic imports

## [1.0.0-rc.2] - 2026-09-23 — GDAL VRT support, Earthdata auth that works, OPERA RTC-S1, h5chunk fixes

### Added
- **GDAL Virtual Rasters (`.vrt`)** (W031) — open a VRT anywhere a COG opens: `?url=` /
  `?cog=` deep links, the pasted-URL box, the bucket browser, or a local drop. Streams
  lazily: each tile, export stripe or pixel probe reads only the overlapping source
  windows, from each source's own overview, and composites them with GDAL's semantics
  (later sources win, nodata is see-through). Supports `SimpleSource` / `ComplexSource` /
  `AveragedSource`, `SrcRect`/`DstRect` scaling, `NODATA`, `ScaleRatio`/`ScaleOffset`,
  and relative, `/vsicurl/`, `/vsis3/` and `/vsigs/` paths. Warped VRTs, pixel functions
  and driver subdatasets are rejected with a message naming what isn't supported.
  Tested pixel-for-pixel against GDAL's own rendering of GDAL-built fixtures
- **VRT band stacks as RGB composites** — a `gdalbuildvrt -separate hh.tif hv.tif` stack
  opens as dual-pol RGB. Band polarization comes from `<Description>` or the source
  filenames (`…_HH.tif`, `OPERA_…_VH.tif`), since `-separate` writes no descriptions
- **Local VRTs with absolute source paths** — a VRT built on the data machine references
  `/mnt/…/scene.tif`, which a browser can't open. The app now says how many sources are
  missing and where the VRT expects them, and takes the folder either by dragging it onto
  the page or via **Choose source folder…**. Files are looked up by name, never by
  listing the folder; the folder can be the sources' own or any ancestor, and it is
  remembered for the session so every other VRT from the archive loads directly
- **OPERA RTC-S1 in CMR search** — `OPERA_L2_RTC-S1_V1` and `-STATIC_V1`, COG-native and
  per-polarization, opened as COGs rather than via the metadata-only `.h5` sibling

### Changed
- VRT sources without overviews get **synthetic overviews**: decoded once and kept as
  block-averaged 8×/16×/… levels (nodata excluded, 256 MB cache), so zoomed-out views stop
  re-decoding whole files. Big local mosaics resolve sources on demand, read small files
  whole, and auto-contrast from a bounded sample — a 140-source, 941 MB mosaic on an
  NTFS/FUSE archive loads about as fast as GDAL renders it
- `powerBandStats` (`stats.js`) and `rgbContrastFromBandStats` (`sar-composites.js`) are
  shared by the COG-list and VRT composite paths instead of living inline in each
- The histogram no longer recomputes while a scene is still streaming — each recompute
  issued its own tile reads that competed with the load, and every result was superseded
- h5chunk keeps 8 read-ahead windows instead of one: 3.4× fewer requests, 45% less data
  and 36% faster metadata on a 156-dataset GCOV
- One full-load threshold (`SARDINE_FULL_LOAD_MAX`) replaces two duplicated 500 MB
  constants, ahead of dropping h5wasm

### Fixed
- **Earthdata tokens** — one token store for the whole app (panels no longer disagree);
  the token is read at load time, not when the scene was selected; catalog loads send it
  and say when it's missing; validation is local (the old endpoint rejected valid user
  tokens as "invalid_token"); a 401 reports which token the server rejected
- **EDL-protected COGs** (e.g. OPERA) vanished mid-load: geotiff.js can't send headers, so
  the token has to stay in the URL, and the COG branch was stripping it
- A cancelled NISAR load is reported as cancelled, not as a failure
- h5chunk: v2 group links are parsed by a validated probe instead of a guessed padding
  (string data had been read as a file offset); a local heap whose data lies beyond the
  metadata prefetch is fetched instead of reporting the group as empty
- The loading overlay no longer stays at 100% after a VRT load (other local-file loaders
  still end the same way — tracked in W031's findings)

### Notes
- Known, not fixed here: the scale bar reads pixel units as metres for pixel-space
  loaders (local TIFs, VRTs), and the fit-to-scene zoom assumes a 1000 px viewport, so a
  tall mosaic opens with its top cut off

## [1.0.0-rc.1] - 2026-09-11 — UI/UX wave A: enforced design tokens, UI primitives, honest load feedback

The chrome gets a design system that can't drift, a reusable component layer, and
a load path that tells you what it is doing. From a full UI/UX audit of the app at
`1bc6ae4` (see `docs-internal/plan/W027`–`W030`).

### Added
- **Design tokens v2** (W027) — a warm-neutral instrument ramp replaces the ad-hoc
  values, with the muted step pinned to the measured AA floor (4.53:1 on the worst
  surface; the previous `--text-muted` failed at 3.45–4.19 and was used ~65 times at
  9–12px). Adds the wholly missing type scale (6 sizes, 11px floor, all rem — there
  was no `--font-size-*` token at all, and 31 ad-hoc sizes), a spacing scale with the
  low end the dense UI actually uses (2/6/12px), and a z-scale
- **`test/unit/theme-mirror.test.mjs`** — asserts every `DARK`/`LIGHT` key in
  `theme-tokens.js` resolves to the same hex as the CSS, and that every `var()` the
  stylesheet references is defined. Drift now fails the build; its absence is why the
  JS/CSS "single source of truth" had silently diverged on all 10 surface/text values
- **`npm run lint:tokens`** — fails on bare hex in JSX style objects, px font sizes,
  and sub-AA ink used as text. Wired into `npm test`
- **UI primitives** (W028) — `src/components/ui/`: `Button`, `Field`, `Section`,
  `Panel`, `Toolbar`, `Dialog`, token-pure and test-enforced. `Field` generates an id
  and wires `htmlFor`↔control, so a caller cannot produce an unlabeled input
- **Real per-chunk load progress** (W030) — `loadNISARGCOV` takes `onProgress` and
  reports actual chunk counts and byte totals from the decode pool, replacing a binary
  spinner on the longest operation in the app
- **Honest cancellation** (W030) — a load-scoped `AbortController` that stops the
  transfer, not just the UI. Deliberately separate from the per-tile deck.gl signal,
  which must never be forwarded into `readChunksBatch` (see W003)
- **A real empty state** and a working mobile sheet drag — the handle advertised
  `cursor: grab` with no drag implemented

### Changed
- The global `button` rule is no longer a primary CTA. It was a solid accent fill that
  every non-CTA button had to fight inline — the direct cause of 232 inline style
  blocks in `main.jsx` and of one class needing `!important` twice to escape it.
  `Button` now defaults to the quiet `secondary` variant, so the UI has hierarchy
- Errors accumulate and stay dismissible instead of one `setError` string being
  overwritten by the next across a dozen concurrent async paths
- Fonts load via `preconnect` + `link` with real system fallbacks instead of a
  render-blocking CSS `@import` of 4 families × 5 weights
- MapLibre CSS now comes from the local package. It was pinned to 4.0.0 on a CDN while
  `package.json` resolved 4.7.1 — a version skew and a network dependency in a tool
  whose pitch is "no server required"

### Fixed
- **One theme file.** `app/theme/` and `src/theme/sardine-theme.css` were byte-identical
  and *both* live — the app imported one, the benchmarks and a structural test asserted
  the other, so a theme edit silently diverged them
- `var(--text)` and `var(--border)` were referenced 17 times and defined nowhere
- `var(--radius-sm, 6px)` / `var(--radius-md, 8px)` fallbacks contradicted the real
  2px/3px tokens, so any fallback path rendered 2–3× the intended roundness
- Removed dead `drawMetadata()` — ~90 lines rendering from the stale token palette.
  It had no callers; the metadata box was intentionally dropped from exports in favour
  of the `.tif.json` sidecar
- `test/unit/fixtures/synthetic-gcov.h5` is committed. `.gitignore`'s `*h5` had
  swallowed it, so the W030 tests failed with `ENOENT` anywhere but their branch

### Notes
- Accessibility (W029) is **not** in this release. Its branch was cut from `main`
  rather than from the primitives, so its fixes target components W028 had already
  rewritten. It is being redone against this release so the aria/focus work lands
  inside `Button`/`Field`/`Dialog` once, rather than per-component
- The W027 z-scale is aspirational: the shell really stacks at 900/1000/1001/1010,
  above the scale's 700 ceiling. The footer, status pull-tab and status window keep
  literal z-indexes until the scale is corrected

## [1.0.0-beta.10] - 2026-07-29 — Vector figure export, compare deep links, EDL whoami fix

### Added
- **Editable-vector SVG figure export** — figure export can now emit SVG
  alongside PNG. A canvas-command recorder (`svg-recorder.js`) captures the
  figure chrome (scale bar, coordinate grid, colorbar, labels) as real vector
  text and paths with the rendered raster embedded, so exported figures stay
  editable in Illustrator/Inkscape. Both formats share one draw path via a
  common render-target seam in `figure-export.js`
- **Figure style presets** (`figure-style.js`) — exported figures get a house
  style separate from the app's dark UI theme: `publication` (default — warm
  white ground, near-black ink, hairline open chrome, halo text casing) and
  `dark` (the legacy on-screen look for slides/projectors). Chrome now scales
  with figure size (`makeScale`) instead of devicePixelRatio
- **Multi-panel compare deep links** — `?compare=` takes up to 4 comma-separated
  COG URLs (each optionally `label~url`) and opens them as a synced compare
  grid. `cog-loader` now accepts URL sources directly (geotiff.js `fromUrl`,
  HTTP Range), and the class-map palette/label pipeline works for remote COGs,
  not just dropped files
- **Geographic co-registration in the compare grid** — panels re-frame their
  render quads into geographic bounds, so files with different resolutions or
  extents co-register under the shared view (same-CRS overlap; no reprojection).
  Scale bar and coordinate overlays become geographically correct in compare
  mode. Class panels seed their legend from embedded class names the instant
  they load, plus optical peek support in compare panels
- **W010 design gate** — `SESSION_SCHEMA.md` + JSON Schemas for
  SARScene/RenderConfig/SessionState with a no-dependency validator (the
  contract for the main-app store extraction)
- **W012a design doc** — `sardine-figure` STAC extension for self-describing
  class-map figure COGs with deep-link resolution
- **README hero is now a live deep link** — the front-page screenshot opens the
  equivalent view streamed from the ASF archive: CMR resolves a NISAR GCOV
  granule over the Amazon floodplain and streams the single-pol HH backscatter
  for the region (kept single-pol deliberately — the lightest first-click load)

### Fixed
- **EDL proxy `/whoami` rejected valid tokens** — Earthdata Login's user API
  now requires the username in the path (no `/api/users/user` alias) and a
  `client_id` query param; bare bearer requests get `invalid_token`. The Worker
  (v0.1.1) decodes the uid from the JWT payload and calls
  `/api/users/<uid>?client_id=…`, so the "Test token" button validates fresh
  tokens again. Requires a `wrangler deploy` of `sardine-edl-proxy`

## [1.0.0-beta.9] - 2026-07-13 — Classification maps in comparison panels

### Added
- **Class-map rendering in the compare grid** — comparison panels now render
  classification GeoTIFFs (integer land-cover/segmentation labels) with one
  exact color per class. A new GPU path in `SARGPULayer`/`shaders.js` adds a
  `classMode` uniform and a 256×1 RGBA palette texture: the fragment shader
  NEAREST-samples the label, floors to a class index, and looks up its color in
  the palette (bypassing dB/stretch/colormap; 0/NaN → transparent). The CPU
  `SARBitmapLayer` gains a matching `createClassTexture` path with NEAREST
  filtering for plain (non-COG) TIFs. Props thread through `SARViewer` →
  `SARTileLayer` → `SARGPULayer` (`classMode`/`classPalette`/
  `classPaletteEntries`)
- **Embedded palette + class-name extraction** — `cog-loader.js` reads a palette
  GeoTIFF's TIFF `ColorMap` (`extractColorTable`, 16-bit→8-bit) and class labels
  from `GDAL_METADATA` (`extractClassNames`: indexed `CATEGORY_NAMES_<n>`,
  `role="category"` sample items, and delimited `CLASS_NAMES` lists). Categorical
  rasters are auto-detected (`looksCategorical` / presence of a color table) and
  the compare panel enables class mode on load, with a **Classes** toggle to
  override. Files without an embedded table fall back to deterministic `label`
  colormap colors (`test/unit/class-map.test.mjs`)
- **Per-panel class legend** — each class-map panel shows a collapsible legend
  listing the classes present in the current view — color swatch + name (or
  "Class N") — recomputed on pan/zoom by sampling the visible tiles

### Fixed
- **Class-boundary color fringing** — categorical COGs read overviews with
  NEAREST resampling instead of bilinear, which was blending integer class
  indices across boundaries and painting phantom classes along every edge
- **Band description misread as a class name** — `extractClassNames` skips
  `role="description"` items (a per-band raster title, not a class-0 label)

## [1.0.0-beta.8] - 2026-07-13 — Optical peek detail atlas + ML NaN hardening

### Added
- **Optical peek detail atlas (W026)** — the optical overlay now tracks the
  viewport: a second, screen-density-matched atlas rebuilds on debounced
  pan/zoom up to the provider's max resolution (z19 ≈ 0.3 m/px), with parent-
  tile overzoom fill where coverage ends, an LRU tile cache, bounded fetch
  concurrency, and per-provider `maxZoom` (`src/layers/OpticalPeekLayer.js`,
  `src/utils/optical-peek-math.js`, `test/unit/optical-peek-math.test.mjs`)

### Fixed
- **Optical peek mis-registration near invalid warp nodes** — hardware LINEAR
  filtering blended the (-1,-1) invalid-node sentinel into wrong-but-positive
  atlas UVs (and RG32F LINEAR needs an optional extension); the shader now
  interpolates the warp manually via texelFetch and rejects cells touching an
  invalid node
- **Optical peek at polar latitudes / long-thin scenes** — grid nodes beyond
  Web Mercator's ±85.05° are masked instead of requesting nonexistent tiles;
  the atlas zoom now steps down to honor a per-axis tile cap so strip-shaped
  scenes can't exceed the browser's max canvas dimension
- **ML NaN-poisoned model guards (W025 hardening)** — training and inference now
  refuse non-finite parameters at every gate: `computeStandardizer` throws on a
  non-finite feature sample, `trainLogistic` throws on a diverged weight,
  `predictLogistic`/`buildHeadManifest` assert finiteness before use, and
  `validateManifest` rejects non-finite `weights`/`mean`/`std` (NaN serializes
  to `null` in JSON, so a bad artifact could otherwise register and predict a
  silent two-valued map) (`src/ml/trainer.js`, `src/ml/manifest.js`,
  `src/ml/registry.js`)

## [1.0.0-beta.7] - 2026-07-13 — Activity rail UI + EDL trust hardening + GPU track plan

### Added
- **Activity rail** — VS Code-style icon rail switches the control panel between
  groups (one visible at a time; re-click collapses); on mobile (≤768px) it becomes
  a bottom tab bar with the controls as a bottom sheet
  (`src/components/ActivityRail.jsx`)
- **Viewer context menu** — right-click/long-press menu on the viewer, driven by the
  command-palette action registry (viewport clamping, keyboard navigation)
  (`src/components/ContextMenu.jsx`)
- **GPU audit + horizon report** (internal notes: `docs-internal/GPU_AUDIT_AND_HORIZON_2026-07.md`) and the
  GPU-track work orders W018–W024 (capability probe, GPU export parity, subgroup
  histogram, compute pyramid, shader module chain, wrapped-phase toolkit, ML
  inference substrate); W012 gains a chunk-manifest interop component

### Changed
- **EDL token trust hardening** — self-host docs, in-UI disclosure, header transport
- README: NYC deep-link examples for the hosted build

## [1.0.0-beta.6] - 2026-07-10 — Wave 0/1 work-order batch + DAAC demo hardening

Executed as machine-verifiable work orders (internal work orders W001–W017) by parallel
worktree agents against acceptance criteria; strategy in the internal platform review.
Also merges the July WIP feature set. (The ATBD/SPA demo-apps line — D582/D106 —
is deferred to the next release; tracked internally as W014.)

### Added
- **Region-first deep links** (W017) — `?bbox=w,s,e,n` (or `wkt=`) with no granule
  resolves its own data: client-side CMR spatial search (VALIDATED → PROVISIONAL →
  BETA), footprint-coverage ranking (full-frame > partial, dual-pol, newest),
  auto-load of the winner; `t=start/end` date filter (`src/utils/granule-resolve.js`)
- **Spatial-subset deep links** (W016) — `bbox`/`wkt` params fit the view, apply the
  ROI, and scope chunk prefetch + refinement to the region (verified: 6 of 64 chunks
  for a small AOI); Copy Link emits the active ROI as `bbox=`
- **Deep-link auto-load** — links carrying a region skip the remote-NISAR
  click-to-load guard (bounded fetch); the region ROI survives scene load
- **NISAR demo runbook** (`docs/DEMO.md`) — verified end-to-end walkthrough against
  live ASF DAAC data (Chesapeake Bay dual-pol granule), FreqA caveats, CMR recipes
- **DAAC streaming hardening** — dev-proxy presigned-URL cache (OAuth chain resolved
  once per scene), keep-alive agents (removes per-Range TLS cost), EDL token attach
  for pasted URLs, overview mask-fetch deferral, latency-aware concurrency
- **Markup GeoJSON save/load** (W004) — annotations, ROI, transects, and classifier
  regions serialize as a GeoJSON FeatureCollection with a versioned properties schema
  (`sardine:kind`, observer/method/created/confidence, `sourceScene`, embedded ROI
  measurements); round-trip import incl. drag-drop; unknown properties preserved
  (`src/utils/annotation-io.js`)
- **Export provenance sidecar** (W005) — every GeoTIFF export writes `{output}.tif.json`
  with verbatim product identification, georeference, render state, and `derived_from`
  lineage (`src/utils/export-sidecar.js`)
- **Granule deep links** (W008) — `?url=<granule>` auto-load with render params
  (colormap/contrast/dB/stretch/pol/freq/composite/view); "Copy Link" reproduces the
  view; post-load guards keep deep-link contrast from being clobbered by auto-contrast
  (`src/utils/deep-link.js`, `docs/DEEP_LINKS.md`)
- **Decode worker pool** (W006) — HDF5 chunk inflate+shuffle in transferable-buffer
  Web Workers, lazy min(4, cores), bit-exact sync fallback
  (`src/loaders/decode-core.js`, `decode-worker.js`, `decode-pool.js`)
- **IndexedDB L2 chunk cache** (W009) — ~200 MB LRU persistent cache under the
  in-memory L1, probed by all five batch-fetch paths; repeat sessions on the same
  remote scene avoid refetching (`src/loaders/chunk-cache-idb.js`)
- **Behavioral unit-test suite** (W001) — `npm run test:unit`: GeoTIFF write/read
  round-trip (bit-exact Float32), stats, WKT/ROI, synthetic HDF5 fixtures; auto-
  discovering runner (`test/unit/`)
- Compare-grid NISAR panels (per-panel freq/pol), transect line + profile panels,
  ROI profile sidebar, annotation size presets, RVI SAR index (July WIP)

### Changed
- **GPU histogram wired into the UI** (W007) — all seven stats call sites route
  through WebGPU compute with CPU fallback; viewport debounce 800 ms → 100 ms when
  WebGPU is active; one-time "histogram: WebGPU/CPU" status log
- Adaptive concurrency ignores aborted batches (`Promise.allSettled`) so AbortErrors
  no longer decay throughput (W003)
- `MERGE_GAP` hoisted to an exported, test-guarded 2 MB constant (W009)

### Fixed
- Deep-link region ROI was wiped by the scene-change cleanup effect the moment the
  raster committed (orange box flashed and vanished); ROI rectangles are now
  bounds-only (interior fill removed on screen and in figure exports)
- `cmr-client.js` no longer appends `T00:00:00Z` to full ISO datetimes (W017)
- **Single-tile RGBA GeoTIFF corruption** — `writeIFD` wrote a placeholder 0 for
  inline TileOffsets on images ≤512×512 (W001)
- **Signal-abort cascade** — tile aborts no longer cancel chunk reads (cache always
  warms); tile-level abort check re-plumbed through SARViewer (W003)
- **Silent all-zero chunk decode** when `Worker` is unavailable; lost
  deflate→shuffle+deflate retry on the worker path (W006)
- **h5chunk superblock v0/v1 misparse** — default-settings h5py files opened with
  zero datasets (root symbol-table entry's `linkNameOffset` read as the root group
  address); v0 fixture + 6 regression tests (W013)
- Latent `computeHistogramGPU` out-of-bounds: WGSL is compiled at 256 bins, so
  caller `numBins` is honored only on the CPU fallback (W007, guard)

### Removed
- Dead modules (W002, −1,429 lines): `SARGPUBitmapLayer.js`, `hdf5-chunked.js`,
  `ChunkedDatasetReader`, `writeLegacyRGBGeoTIFF` (+ the deprecated public
  `writeRGBGeoTIFF` export), `jest.config.cjs`; interim Cache-API chunk cache
  (`src/utils/chunk-cache.js`, superseded by W009)
- Stale `docs/API.md`/`docs/CONTRIBUTING.md` (v0.1 TypeScript API) rewritten

## [1.0.0-beta.4] - 2026-03-18

### Added
- Color deficiency support for RGB composites (deuteranopia/protanopia, tritanopia remapping via CVD color matrices in GLSL shader and CPU path)
- PNG save state — export and restore full viewer state as an embedded PNG

### Changed
- Renamed "Colorblind mode" UI label to "Color deficiency" (terminology update)

### Fixed
- Histogram clamping and rendering fixes

### Housekeeping
- Removed stale `src/SARTileLayer.js` duplicate
- Moved AWS config templates to `config/aws/`
- Added `.claude/` and `test/benchmarks/results/` to `.gitignore`
- Bumped version to `1.0.0-beta.4`; corrected license field from `MIT` to `GPL-3.0`

## [1.0.0-beta.3] - 2026-03-01

### Added
- Expanded test suite (100+ checks across loaders, composites, export, GPU layer)
- Time-series composite support
- Side-by-side figure export

### Fixed
- B-tree parsing for GUNW coherence datasets
- Histogram overlay coherence with main histogram panel
- Histogram skip logic
- Concurrency errors in tile loading
- `frequencyA` RGB composite mode

## [1.0.0-beta.2] - 2026-02-18

### Changed
- Rewrote README for beta release with step-by-step usage instructions
- Added clear workflows for local HDF5 files, presigned S3 URLs, and COG URLs
- Added Node.js/npm install instructions for macOS, Windows, and Linux
- Added CORS setup guide for S3, GCS, and Azure
- Added controls reference, export documentation, and keyboard shortcuts
- Bumped version to 1.0.0-beta.2

## [1.0.0-beta.1] - 2026-02-01

### Added
- NISAR GCOV HDF5 local and remote streaming via h5chunk
- Cloud Optimized GeoTIFF loading
- GPU-accelerated dB scaling, colormaps, stretch modes (WebGL2 GLSL)
- RGB polarimetric composites (Pauli, dual-pol, quad-pol)
- Freeman-Durden decomposition
- Per-channel histogram with auto-contrast
- GeoTIFF export (raw Float32 + rendered RGBA + RGB composite)
- Figure export (PNG with scale bar, coordinates, colorbar)
- Overture Maps vector overlay (buildings, roads, places)
- MapLibre basemap integration
- State-as-markdown editing
- STAC catalog search
- Scene catalog (GeoJSON) browsing
- Multi-band and temporal COG stacking
- JupyterHub server mode (launch.cjs)

## [0.1.0] - 2026-01-31

### Added
- Initial release of SARdine
- Core `SARdine` viewer class for SAR imagery visualization
- Custom `SARImageLayer` based on deck.gl's BitmapLayer
- GeoTIFF loading and parsing utilities
- Support for ArrayBuffer and URL-based GeoTIFF loading
- Data normalization and color mapping utilities
- Viewport control methods (pan, zoom, fit bounds)
- Layer management (add, remove, update, clear)
- TypeScript type definitions
- Comprehensive documentation and examples
- Build system using Rollup
- Test infrastructure with Jest

### Features
- Lightweight architecture (no Viv dependency)
- deck.gl-powered WebGL rendering
- Native GeoTIFF support via geotiff.js
- Customizable opacity and color mapping
- Interactive viewport controls
- Multiple layer support

[0.1.0]: https://github.com/nicksteiner/sardine/releases/tag/v0.1.0
