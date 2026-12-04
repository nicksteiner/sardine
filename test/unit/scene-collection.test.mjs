/**
 * scene-collection.test.mjs — tagged scene collections (STAC ItemCollection):
 * filename parsing, scene-list parsing, item building, tag facets and filters.
 *
 * Run: node test/unit/scene-collection.test.mjs
 */

import { suite } from './harness.mjs';
import {
  tagFacets,
  parseNisarFilename, parseSceneList, buildSceneItem, buildSceneCollection,
  sceneUrl, sceneLabel, sceneTags, tagCounts, filterScenes, groupScenes, slugify,
} from '../../src/utils/scene-collection.js';
import { parseShareLink } from '../../src/utils/deep-link.js';

const { test, assert, run } = suite('scene-collection');

const GCOV = 'NISAR_L2_PR_GCOV_033_010_D_103_2005_DHDH_A_20261012T215847_20261012T215922_P05023_N_F_J_001.h5';
const GUNW = 'NISAR_L2_PR_GUNW_032_010_D_103_033_2000_SH_20260930T215847_20260930T215922_20261012T215847_20261012T215922_P05023_N_F_J_001.h5';

test('parseNisarFilename: GCOV', () => {
  const n = parseNisarFilename(`/mnt/x/${GCOV}`);
  assert.equal(n.product, 'GCOV');
  assert.equal(n.cycle, 33);
  assert.equal(n.track, 10);
  assert.equal(n.direction, 'descending');
  assert.equal(n.frame, 103);
  assert.equal(n.trackFrame, '010_D_103');
  assert.equal(n.polMode, 'DHDH');
  assert.deepEqual(n.polarizations, ['HH', 'HV']);
  assert.equal(n.start, '2026-10-12T21:58:47Z');
  assert.equal(n.secondaryStart, undefined);
});

test('parseNisarFilename: GUNW pair carries both dates', () => {
  const n = parseNisarFilename(GUNW);
  assert.equal(n.product, 'GUNW');
  assert.equal(n.cycle, 32);
  assert.equal(n.secondaryCycle, 33);
  assert.equal(n.polMode, 'SH');
  assert.equal(n.start, '2026-09-30T21:58:47Z');
  assert.equal(n.secondaryEnd, '2026-10-12T21:59:22Z');
});

test('parseNisarFilename: non-NISAR names return null', () => {
  assert.equal(parseNisarFilename('flood_vv.tif'), null);
  assert.equal(parseNisarFilename('NISAR_notes.h5'), null);
});

test('parseSceneList: headings group, #tags attach, prose and fences are ignored', () => {
  const list = parseSceneList([
    'These are the passes nearest the peak.',
    '',
    '## Uruguaiana (crest about 17 Oct 2026)  #flood',
    '```',
    `/mnt/a/${GCOV}  #peak #Talk`,
    `/mnt/a/${GUNW}`,
    '```',
    'The talk picture uses the 12 Oct file.',
    '## Not included',
    '- **Alaska breakup:** no HDF5 on disk.',
    '- https://example.com/chips/alaska.tif',
  ].join('\n'));
  assert.equal(list.length, 3);
  assert.equal(list[0].group, 'Uruguaiana');
  assert.equal(list[0].note, 'crest about 17 Oct 2026');
  assert.deepEqual(list[0].tags, ['flood', 'peak', 'talk']);
  assert.deepEqual(list[1].tags, ['flood']);
  assert.equal(list[2].group, 'Not included');
  assert.equal(list[2].path, 'https://example.com/chips/alaska.tif');
  assert.deepEqual(list[2].tags, []);
});

const square = { type: 'Polygon', coordinates: [[[-59, -30], [-57, -30], [-57, -28], [-59, -28], [-59, -30]]] };
const gcovItem = buildSceneItem({ href: `scenes/uruguaiana/${GCOV}`, group: 'Uruguaiana', tags: ['flood', '#Peak'], geometry: square });
const gunwItem = buildSceneItem({ href: `scenes/uruguaiana/${GUNW}`, group: 'Uruguaiana', tags: ['flood'] });
const tifItem = buildSceneItem({ href: 'https://example.com/a/flood_vv.tif', group: 'Alaska' });

test('buildSceneItem: STAC item shape', () => {
  assert.equal(gcovItem.type, 'Feature');
  assert.equal(gcovItem.stac_version, '1.1.0');
  assert.equal(gcovItem.id, GCOV.replace('.h5', ''));
  assert.deepEqual(gcovItem.bbox, [-59, -30, -57, -28]);
  assert.equal(gcovItem.properties.datetime, '2026-10-12T21:58:47Z');
  assert.deepEqual(gcovItem.properties.keywords, ['flood', 'peak']);
  assert.equal(gcovItem.properties['sat:orbit_state'], 'descending');
  assert.equal(gcovItem.properties['sardine:group'], 'Uruguaiana');
  assert.equal(gcovItem.assets.data.type, 'application/x-hdf5');
  assert.deepEqual(gcovItem.assets.data.roles, ['data']);
});

test('buildSceneItem: a pair has null datetime and a start/end range', () => {
  assert.equal(gunwItem.properties.datetime, null);
  assert.equal(gunwItem.properties.start_datetime, '2026-09-30T21:58:47Z');
  assert.equal(gunwItem.properties.end_datetime, '2026-10-12T21:59:22Z');
  assert.equal(gunwItem.geometry, null);
  assert.equal(gunwItem.bbox, undefined);
});

test('sceneUrl: relative hrefs resolve against the catalog URL; absolute pass through', () => {
  assert.equal(sceneUrl(gcovItem, 'http://localhost:8050/data/catalog.geojson'),
    `http://localhost:8050/data/scenes/uruguaiana/${GCOV}`);
  assert.equal(sceneUrl(tifItem, 'http://localhost:8050/data/catalog.geojson'), 'https://example.com/a/flood_vv.tif');
  // Older flat catalogs keep working, and a presigned URL wins.
  assert.equal(sceneUrl({ properties: { url: 'https://h/x.h5', presigned_url: 'https://h/x.h5?sig=1' } }), 'https://h/x.h5?sig=1');
  assert.equal(sceneUrl({ properties: {} }), null);
});

test('sceneTags: keywords plus derived facets', () => {
  assert.deepEqual(sceneTags(gcovItem), ['flood', 'peak', 'gcov', 'descending']);
  assert.deepEqual(sceneTags(tifItem), []);
});

test('tagCounts / filterScenes: AND across tags, text matches group', () => {
  const all = [gcovItem, gunwItem, tifItem];
  const counts = Object.fromEntries(tagCounts(all));
  assert.equal(counts.flood, 2);
  assert.equal(counts.peak, 1);
  assert.equal(counts.gunw, 1);
  assert.deepEqual(filterScenes(all, { tags: ['flood', 'GCOV'] }), [gcovItem]);
  assert.deepEqual(filterScenes(all, { tags: ['flood', 'nope'] }), []);
  assert.deepEqual(filterScenes(all, { text: 'alaska' }), [tifItem]);
  assert.deepEqual(filterScenes(all, { text: '010_d_103' }), [gcovItem, gunwItem]);
  assert.equal(filterScenes(all).length, 3);
});

test('groupScenes: first-seen group order, date-sorted within', () => {
  const g = groupScenes([gcovItem, tifItem, gunwItem]);
  assert.deepEqual(g.map((x) => x.group), ['Uruguaiana', 'Alaska']);
  assert.equal(g[0].scenes.length, 2);
  assert.equal(g[0].scenes[0], gcovItem);   // 12 Oct 21:58 sorts before the pair's end 21:59
});

test('sceneLabel: product · date · track-frame; pairs show both dates', () => {
  assert.equal(sceneLabel(gcovItem), 'GCOV · 12 Oct 2026 · 010_D_103');
  assert.equal(sceneLabel(gunwItem), 'GUNW · 30 Sep–12 Oct 2026 · 010_D_103');
  assert.equal(sceneLabel(tifItem), 'flood_vv.tif');
});

test('buildSceneCollection + slugify', () => {
  const fc = buildSceneCollection([gcovItem], { title: 'Flood peaks' });
  assert.equal(fc.type, 'FeatureCollection');
  assert.equal(fc.title, 'Flood peaks');
  assert.equal(fc.features.length, 1);
  assert.equal(slugify('Limpopo / Xai-Xai'), 'limpopo-xai-xai');
});

test('?catalog= parses alongside the data params', () => {
  assert.equal(parseShareLink('?catalog=/data/catalog.geojson').catalogUrl, '/data/catalog.geojson');
  assert.equal(parseShareLink('?url=https://h/x.tif').catalogUrl, null);
  const both = parseShareLink('?catalog=/data/c.geojson&url=https://h/x.tif');
  assert.equal(both.catalogUrl, '/data/c.geojson');
  assert.equal(both.dataUrl, 'https://h/x.tif');
});

test('tagFacets: key:value tags become facets, plain tags chips, dead filters dropped', () => {
  const mk = (...keywords) => ({ type: 'Feature', properties: { keywords } });
  const fs = [
    mk('talk:v7', 'event:limpopo', 'phase:pre', 'urban'),
    mk('talk:v7', 'event:limpopo', 'phase:peak', 'urban'),
    mk('talk:v7', 'event:indiana', 'phase:peak'),
  ];
  const all = tagFacets(fs);
  // talk:v7 is on every scene — it cannot narrow anything
  assert.deepEqual(all.facets.map((f) => f.key), ['event', 'phase']);
  assert.deepEqual(all.facets[0].values, [['event:limpopo', 2], ['event:indiana', 1]]);
  assert.deepEqual(all.chips, [['urban', 2]]);

  // A pick keeps its own facet's other values on offer (counted without it),
  // and narrows the others.
  const picked = tagFacets(fs, { tags: ['event:limpopo'] });
  const event = picked.facets.find((f) => f.key === 'event');
  assert.equal(event.active, 'event:limpopo');
  assert.deepEqual(event.values, [['event:limpopo', 2], ['event:indiana', 1]]);
  assert.deepEqual(picked.facets.find((f) => f.key === 'phase').values, [['phase:peak', 1], ['phase:pre', 1]]);
  assert.deepEqual(picked.chips, []);   // 'urban' is now on every remaining scene
  // …but an active chip stays so it can be switched off
  assert.deepEqual(tagFacets(fs, { tags: ['urban'] }).chips, [['urban', 2]]);
});

await run();
