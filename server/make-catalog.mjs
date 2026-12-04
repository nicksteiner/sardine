#!/usr/bin/env node
/**
 * make-catalog — turn a list of scene paths into a tagged scene collection.
 *
 *   node server/make-catalog.mjs notes.md --out ~/sardine-collections/flood-peaks
 *   cat paths.txt | node server/make-catalog.mjs - --out <dir> --tag flood
 *
 * Input is a plain list (see parseSceneList): markdown headings start a group,
 * `#tags` on a heading or path line become keywords, prose is ignored.
 *
 * Output folder (self-contained; serve it with `sardine-launch --data-dir`):
 *   <out>/catalog.geojson             STAC ItemCollection, relative hrefs
 *   <out>/scenes/<group>/<file>       symlinks to the real files (any mount)
 *
 * Footprints are read from each NISAR file's identification/boundingPolygon
 * (a ~1 MB metadata read per file); files without one are listed with a null
 * geometry — still loadable, just not drawn on the map.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseSceneList, buildSceneItem, buildSceneCollection, slugify, basename,
} from '../src/utils/scene-collection.js';

function usage(code = 0) {
  console.log([
    'Usage: node server/make-catalog.mjs <list-file | -> --out <dir> [options]',
    '',
    '  --out, -o <dir>     Collection folder to create/update (required)',
    '  --title <text>      Collection title',
    '  --tag <tag>         Tag applied to every scene (repeatable)',
    '  --no-footprints     Skip reading footprints from the HDF5 files',
    '  --port <n>          Port shown in the printed open-link (default 8050)',
  ].join('\n'));
  process.exit(code);
}

const args = process.argv.slice(2);
const opts = { input: null, out: null, title: '', tags: [], footprints: true, port: 8050 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--out' || a === '-o') opts.out = args[++i];
  else if (a === '--title') opts.title = args[++i];
  else if (a === '--tag') opts.tags.push(args[++i]);
  else if (a === '--no-footprints') opts.footprints = false;
  else if (a === '--port') opts.port = Number(args[++i]);
  else if (a === '--help' || a === '-h') usage(0);
  else if (!opts.input) opts.input = a;
  else { console.error(`Unexpected argument: ${a}`); usage(1); }
}
if (!opts.input || !opts.out) usage(1);

const expand = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const outDir = path.resolve(expand(opts.out));
const text = fs.readFileSync(opts.input === '-' ? 0 : expand(opts.input), 'utf8');
const entries = parseSceneList(text);
if (!entries.length) {
  console.error('No scene paths found in the input.');
  process.exit(1);
}

/** fd-backed stand-in for a browser File, so h5chunk reads only what it needs. */
class FdFile {
  constructor(p) {
    this.fd = fs.openSync(p, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.name = path.basename(p);
  }
  slice(start, end = this.size) {
    const len = Math.max(0, Math.min(end, this.size) - start);
    const fd = this.fd;
    return {
      arrayBuffer: async () => {
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + len);
      },
    };
  }
  close() { fs.closeSync(this.fd); }
}

let h5mods = null;
async function readFootprint(p) {
  if (!/\.(h5|hdf5|he5)$/i.test(p)) return null;
  h5mods ||= {
    ...(await import('../src/loaders/h5chunk.js')),
    ...(await import('../src/utils/wkt.js')),
  };
  const file = new FdFile(p);
  try {
    const reader = await h5mods.openH5ChunkFile(file);
    for (const band of ['LSAR', 'SSAR']) {
      const id = reader.findDatasetByPath(`/science/${band}/identification/boundingPolygon`);
      if (id == null) continue;
      const res = await reader.readSmallDataset(id);
      let v = res?.data ?? res;
      if (Array.isArray(v)) v = v[0];
      const wkt = String(v || '').replace(/\0+$/, '').trim();
      if (!wkt) continue;
      const geom = h5mods.wktToGeoJSON(wkt);
      const g = geom?.geometry || geom;
      if (g?.coordinates) return roundGeometry(g);
    }
  } finally {
    file.close();
  }
  return null;
}

/** Drop Z and trim to ~1 m precision: footprints are for picking, not measuring. */
function roundGeometry(g) {
  const walk = (c) => (typeof c[0] === 'number'
    ? [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5]
    : c.map(walk));
  return { type: g.type, coordinates: walk(g.coordinates) };
}

const items = [];
const seen = new Set();
let missing = 0;
let noFootprint = 0;

for (const e of entries) {
  const group = e.group || 'Scenes';
  const tags = [...opts.tags, ...e.tags];
  const isUrl = /^(https?|s3):\/\//.test(e.path);
  const file = basename(e.path);
  let href = e.path;
  let geometry = null;

  if (!isUrl) {
    const src = path.resolve(expand(e.path));
    if (!fs.existsSync(src)) {
      console.warn(`  missing, skipped: ${src}`);
      missing++;
      continue;
    }
    const rel = path.join('scenes', slugify(group), file);
    if (seen.has(rel)) continue;   // same file listed twice in a group
    seen.add(rel);
    const link = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    let current = null;
    try { current = fs.readlinkSync(link); } catch { /* not there yet */ }
    if (current !== src) {
      if (current != null) fs.unlinkSync(link);
      else if (fs.existsSync(link)) {
        console.warn(`  not a symlink, left alone: ${link}`);
        continue;
      }
      fs.symlinkSync(src, link);
    }
    href = rel.split(path.sep).map(encodeURIComponent).join('/');
    if (opts.footprints) {
      try { geometry = await readFootprint(src); }
      catch (err) { console.warn(`  footprint read failed (${file}): ${err.message}`); }
      if (!geometry) noFootprint++;
    }
  }

  items.push(buildSceneItem({
    href, name: file, group, note: e.note, tags, geometry,
    source: isUrl ? undefined : path.resolve(expand(e.path)),
  }));
  console.log(`  ${group} · ${file}`);
}

if (!items.length) {
  console.error('Nothing to write: no listed file exists.');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const catalogPath = path.join(outDir, 'catalog.geojson');
fs.writeFileSync(catalogPath, JSON.stringify(
  buildSceneCollection(items, { title: opts.title || path.basename(outDir) }), null, 1));

const groups = new Set(items.map((i) => i.properties['sardine:group']));
console.log(`\nWrote ${catalogPath}`);
console.log(`  ${items.length} scenes in ${groups.size} groups`
  + (missing ? `, ${missing} missing` : '')
  + (opts.footprints && noFootprint ? `, ${noFootprint} without a footprint` : ''));
console.log('\nOpen it:');
console.log(`  node server/launch.cjs --data-dir ${outDir} --port ${opts.port}`);
console.log(`  http://localhost:${opts.port}/?catalog=/data/catalog.geojson`);
// h5chunk's decode pool keeps worker threads alive; we're done.
process.exit(0);
