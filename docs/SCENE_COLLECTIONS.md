# Scene collections

A scene collection is a tagged group of scenes you can open, filter and compare
together — e.g. "the passes nearest each flood peak". It is one GeoJSON file.

## Make one from a list

Write the paths down the way you would in notes. Headings start a group; `#tags`
on a heading apply to the whole group, on a path line to that scene. Prose and
code fences are ignored, so a notes file works as-is.

```markdown
## Uruguaiana (crest about 17 Oct 2026)  #flood
/mnt/archive/.../NISAR_L2_PR_GCOV_031_010_D_103_..._20260918T215847_....h5  #pre
/mnt/archive/.../NISAR_L2_PR_GCOV_033_010_D_103_..._20261012T215847_....h5  #peak
```

```bash
npm run catalog -- scenes.md --out ~/collections/flood-peaks --title "Flood peaks"
node server/launch.cjs --data-dir ~/collections/flood-peaks
# → http://localhost:8050/?catalog=/data/catalog.geojson
```

The output folder holds `catalog.geojson` plus `scenes/<group>/<file>` symlinks
to the real files, so one `--data-dir` serves scenes that live on different
mounts. Re-running the command updates it in place. Footprints are read from
each NISAR file (`identification/boundingPolygon`, about 1 MB per file).

## Use it

**Data → Data Source → Scene Collection**, or a `?catalog=<url>` link.

- **Tag chips** filter the list and the overview-map footprints; several chips
  combine with AND. Counts show what a click would leave.
- **`key:value` tags** (`event:limpopo`, `phase:peak`, `slide:04`) become one dropdown
  per key under *Filters* instead of a chip each, so a large vocabulary stays a few rows.
  Counts show what a pick would leave; tags that cannot narrow the list are not shown.
- **Click a scene** (in the list or on the overview map) to open it.
- **Tick up to 4** GCOV/GeoTIFF scenes and press *Compare* for synced panels.
  GUNW scenes open on their own.
- **Tick 2 or 3** scenes on the same grid and press *RGB from ticked* to put
  each one in a colour channel — oldest in red by default, so ground that
  changed between dates shows in colour and unchanged ground stays grey/yellow.
  Click a row's R/G/B badge to swap channels. GCOV scenes must share a track
  and frame (frequency B, HHHH unless another polarisation is selected);
  GeoTIFFs must have identical dimensions.

## Format

A GeoJSON FeatureCollection of [STAC](https://stacspec.org) 1.1 Items, so it
also loads in QGIS, STAC Browser and pystac, and its items can be inserted
into the DuckDB catalog (`docs/STAC_CATALOG.md`) unchanged.

| Where | What |
|:--|:--|
| `geometry`, `bbox` | Footprint (WGS84); `null` when unknown |
| `assets.data.href` | The file. Relative hrefs resolve against the collection's URL |
| `properties.keywords` | Your tags (STAC common metadata) |
| `properties["sardine:group"]`, `["sardine:note"]` | Site/event and its note |
| `properties.datetime` | Acquisition time; pairs use `start_datetime`/`end_datetime` with `datetime: null` |
| `sar:product_type`, `sar:polarizations`, `sat:orbit_state`, `sat:relative_orbit`, `nisar:frame`, `nisar:cycle`, `nisar:track_frame` | Derived from the filename — not something to tag by hand |

Older flat catalogs (`properties.url`, `filename`, `track`, `frame`, optional
`tags`) still load.

Rule of thumb for tags: tag what only you know (`peak`, `pre`, `talk`, `cloudy`,
`validated`), never what the file already says (product, orbit, date).
