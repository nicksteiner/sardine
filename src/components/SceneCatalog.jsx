import React, { useState, useCallback, useMemo, useRef } from 'react';
import { GeoJsonLayer } from '@deck.gl/layers';
import { presignGeoJSON } from '../utils/s3-presign.js';
import { inferDataTypeFromUrl } from '../utils/deep-link.js';
import {
  sceneUrl, sceneName, sceneLabel, sceneDate, tagFacets, filterScenes, groupScenes,
} from '../utils/scene-collection.js';
import { Button } from './ui/index.js';

// Scenes that can go side by side in the compare grid.
const MAX_COMPARE = 4;

// The Data panel unmounts when another tab is opened; without this the loaded
// catalog and its tag filter would be gone on return.
let lastSession = null;

/**
 * SceneCatalog — Browse, select and load NISAR scenes from a GeoJSON catalog.
 *
 * Workflow:
 *   1. User loads a GeoJSON catalog (file drop, URL, or pasted JSON)
 *      - Features have scene footprint polygons
 *      - Properties contain: filename, s3_uri/s3_key, track, frame, etc.
 *   2. Footprints render on the deck.gl map as clickable polygons
 *   3. User can optionally enter AWS credentials to pre-sign URLs in-browser
 *   4. Click a scene → fires onSelectScene({url, name, ...properties})
 *      which the parent (main.jsx) routes to the existing remote loader
 *
 * The catalog is a GeoJSON FeatureCollection — either STAC Items (a "scene
 * collection", see utils/scene-collection.js and server/make-catalog.mjs) or
 * the older flat form with properties.url. Scenes are listed by group, and
 * filtered by tag chips built from each item's keywords + derived facets.
 *
 * Props:
 *   onSelectScene: (sceneInfo) => void   — called when user picks a scene to load
 *   onStatus: (type, message, details?) => void — status logging
 *   onLayersChange: (layers[]) => void   — passes deck.gl layers to parent for map overlay
 *   initialUrl: string                   — catalog to load on mount (?catalog= deep link)
 *   onFootprintsChange: (fps[]) => void  — filtered footprints for the overview map,
 *                                          [{geometry, selected, id, select()}]
 *   onCompare: ([{url, label}]) => void  — open the ticked scenes in the compare grid
 *   onRGB: ([{url, label, kind}]) => void — stack 2–3 ticked scenes into R/G/B (in that
 *                                          order); kind is 'nisar' | 'cog'
 */
export function SceneCatalog({ onSelectScene: onSelectSceneProp, onStatus: onStatusProp, onLayersChange, initialUrl, onFootprintsChange, onCompare, onRGB }) {
  // Parents pass inline callbacks. Everything here that feeds layers/footprints
  // back up depends on these, so they must be identity-stable or each parent
  // render would push new layers and re-render the parent again.
  const cbRef = useRef({});
  cbRef.current = { onSelectScene: onSelectSceneProp, onStatus: onStatusProp };
  const onSelectScene = useCallback((...a) => cbRef.current.onSelectScene?.(...a), []);
  const onStatus = useCallback((...a) => cbRef.current.onStatus?.(...a), []);

  // GeoJSON catalog state
  const [catalog, setCatalog] = useState(lastSession?.catalog || null);
  const [catalogUrl, setCatalogUrl] = useState(lastSession?.catalogUrl || initialUrl || '');
  // Absolute URL the catalog came from — relative asset hrefs resolve against it.
  const [catalogBase, setCatalogBase] = useState(lastSession?.catalogBase || null);
  const [catalogName, setCatalogName] = useState(lastSession?.catalogName || '');
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  // AWS credentials for pre-signing (kept in memory only, never persisted)
  const [showCredentials, setShowCredentials] = useState(false);
  const [credentials, setCredentials] = useState({
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    region: 'us-west-2',
  });
  const [signing, setSigning] = useState(false);
  const [signed, setSigned] = useState(false);

  // Scene selection
  const [selectedFeatureIdx, setSelectedFeatureIdx] = useState(lastSession?.selectedFeatureIdx ?? null);
  const [filterText, setFilterText] = useState('');
  const [activeTags, setActiveTags] = useState(lastSession?.activeTags || []);
  const [compareIdx, setCompareIdx] = useState(lastSession?.compareIdx || []);
  React.useEffect(() => {
    lastSession = catalog
      ? { catalog, catalogUrl, catalogBase, catalogName, selectedFeatureIdx, activeTags, compareIdx }
      : null;
  }, [catalog, catalogUrl, catalogBase, catalogName, selectedFeatureIdx, activeTags, compareIdx]);

  const fileInputRef = useRef(null);

  // ─── Load catalog from URL ────────────────────────────────────────────

  const loadCatalogFromUrl = useCallback(async () => {
    if (!catalogUrl.trim()) return;
    setLoadingCatalog(true);
    setSigned(false);
    try {
      const abs = new URL(catalogUrl.trim(), window.location.href).href;
      const resp = await fetch(abs);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const geojson = await resp.json();
      if (!geojson.features) throw new Error('Not a valid GeoJSON FeatureCollection');
      setCatalog(geojson);
      setCatalogBase(abs);
      setActiveTags([]);
      setCompareIdx([]);
      setSelectedFeatureIdx(null);
      setCatalogName(geojson.title || catalogUrl.split('/').pop() || 'catalog.geojson');
      onStatus?.('success', `Loaded ${geojson.features.length} scenes from catalog`);
    } catch (e) {
      onStatus?.('error', 'Failed to load catalog', e.message);
    } finally {
      setLoadingCatalog(false);
    }
  }, [catalogUrl, onStatus]);

  // ?catalog= deep link: load once on mount.
  const autoLoaded = useRef(!!lastSession);
  React.useEffect(() => {
    if (initialUrl && !autoLoaded.current) {
      autoLoaded.current = true;
      loadCatalogFromUrl();
    }
  }, [initialUrl, loadCatalogFromUrl]);

  // ─── Load catalog from file drop/pick ─────────────────────────────────

  const loadCatalogFromFile = useCallback(async (file) => {
    setLoadingCatalog(true);
    setSigned(false);
    try {
      const text = await file.text();
      const geojson = JSON.parse(text);
      if (!geojson.features) throw new Error('Not a valid GeoJSON FeatureCollection');
      setCatalog(geojson);
      setCatalogBase(null);
      setActiveTags([]);
      setCompareIdx([]);
      setSelectedFeatureIdx(null);
      setCatalogName(geojson.title || file.name);
      onStatus?.('success', `Loaded ${geojson.features.length} scenes from ${file.name}`);
    } catch (e) {
      onStatus?.('error', 'Failed to parse GeoJSON', e.message);
    } finally {
      setLoadingCatalog(false);
    }
  }, [onStatus]);

  // ─── Pre-sign all URLs in catalog ─────────────────────────────────────

  const handlePresign = useCallback(async () => {
    if (!catalog || !credentials.accessKeyId || !credentials.secretAccessKey) {
      onStatus?.('warning', 'Enter AWS credentials before signing');
      return;
    }
    setSigning(true);
    try {
      const presigned = await presignGeoJSON(catalog, credentials, 3600);
      setCatalog(presigned);
      setSigned(true);
      const count = presigned.features.filter(f => f.properties?.presigned_url).length;
      onStatus?.('success', `Pre-signed ${count} scene URLs (valid 1 hour)`);
    } catch (e) {
      onStatus?.('error', 'Pre-signing failed', e.message);
    } finally {
      setSigning(false);
    }
  }, [catalog, credentials, onStatus]);

  // ─── Scene selection → parent ─────────────────────────────────────────

  const handleSelectScene = useCallback((feature, idx) => {
    setSelectedFeatureIdx(idx);
    const props = feature.properties || {};
    const url = sceneUrl(feature, catalogBase);
    const name = sceneName(feature, idx);

    if (!url) {
      onStatus?.('warning', `No URL for ${name} — add credentials and pre-sign, or ensure features have a "url" property or a data asset`);
      return;
    }

    onSelectScene?.({
      size: props.size || 0,
      ...props,
      // After the spread: the feature's own properties must not override these.
      url,
      name,
      type: inferDataTypeFromUrl(url) || 'nisar',
    });
    onStatus?.('info', `Selected: ${name}`);
  }, [onSelectScene, onStatus, catalogBase]);

  // ─── Filtered feature list ────────────────────────────────────────────

  const filteredFeatures = useMemo(
    () => filterScenes(catalog?.features, { tags: activeTags, text: filterText }),
    [catalog, filterText, activeTags]);

  // key:value tags → one dropdown per key; plain tags → chips. Counts are what
  // a pick would leave you with; active choices always stay visible.
  const { facets, chips: tagChips } = useMemo(
    () => tagFacets(catalog?.features, { tags: activeTags, text: filterText }),
    [catalog, filterText, activeTags]);
  const groups = useMemo(() => groupScenes(filteredFeatures), [filteredFeatures]);

  const toggleTag = useCallback((t) => {
    setActiveTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));
  }, []);

  const [facetsOpen, setFacetsOpen] = useState(true);
  const setFacet = useCallback((key, tag) => {
    setActiveTags((cur) => [...cur.filter((t) => !t.startsWith(`${key}:`)), ...(tag ? [tag] : [])]);
  }, []);

  const toggleCompare = useCallback((idx) => {
    setCompareIdx((cur) => {
      if (cur.includes(idx)) return cur.filter((x) => x !== idx);
      if (cur.length >= MAX_COMPARE) {
        onStatus?.('warning', `The compare grid holds ${MAX_COMPARE} scenes — untick one first`);
        return cur;
      }
      return [...cur, idx];
    });
  }, [onStatus]);

  const handleCompare = useCallback(() => {
    const picks = compareIdx
      .map((idx) => {
        const f = catalog?.features[idx];
        const url = f && sceneUrl(f, catalogBase);
        return url ? { url, label: sceneLabel(f, idx) } : null;
      })
      .filter(Boolean);
    if (picks.length >= 2) onCompare?.(picks);
  }, [compareIdx, catalog, catalogBase, onCompare]);

  // ─── R/G/B from ticked scenes ─────────────────────────────────────────
  // Two or three ticked scenes on one grid become the channels of a
  // multi-date composite: oldest → R by default, so change shows as colour
  // and unchanged ground stays grey. rgbOrder holds a manual reordering.
  const [rgbOrder, setRgbOrder] = useState(null);
  const rgb = useMemo(() => {
    const none = { order: [], reason: '' };
    if (!onRGB || !catalog || compareIdx.length < 2) return none;
    if (compareIdx.length > 3) return { order: [], reason: 'RGB takes 2 or 3 scenes' };
    const feats = compareIdx.map((i) => catalog.features[i]);
    const kinds = feats.map((f) => inferDataTypeFromUrl(sceneUrl(f, catalogBase) || '') || 'nisar');
    if (new Set(kinds).size > 1) return { order: [], reason: 'RGB needs scenes of one file type' };
    if (kinds[0] !== 'nisar' && kinds[0] !== 'cog') return { order: [], reason: 'RGB works with GCOV or GeoTIFF scenes' };
    const tfs = new Set(feats.map((f) => f.properties?.['nisar:track_frame'] || ''));
    if (kinds[0] === 'nisar' && tfs.size > 1) return { order: [], reason: 'RGB needs scenes on the same track and frame' };
    const byDate = compareIdx.slice().sort((a, b) =>
      sceneDate(catalog.features[a]).localeCompare(sceneDate(catalog.features[b])) || a - b);
    const manual = rgbOrder && rgbOrder.length === byDate.length && rgbOrder.every((i) => byDate.includes(i));
    return { order: manual ? rgbOrder : byDate, kind: kinds[0], reason: '' };
  }, [onRGB, catalog, catalogBase, compareIdx, rgbOrder]);

  // Clicking a row's channel badge swaps it with the next channel (wraps).
  const cycleChannel = useCallback((idx) => {
    const o = rgb.order.slice();
    const at = o.indexOf(idx);
    if (at < 0 || o.length < 2) return;
    const next = (at + 1) % o.length;
    [o[at], o[next]] = [o[next], o[at]];
    setRgbOrder(o);
  }, [rgb.order]);

  const handleRGB = useCallback(() => {
    if (rgb.order.length < 2) return;
    onRGB?.(rgb.order.map((idx) => {
      const f = catalog.features[idx];
      return { url: sceneUrl(f, catalogBase), label: sceneLabel(f, idx), kind: rgb.kind };
    }));
  }, [rgb, catalog, catalogBase, onRGB]);

  // Footprints for the overview map follow the filter, so tags narrow the map too.
  React.useEffect(() => {
    if (!onFootprintsChange) return;
    onFootprintsChange(filteredFeatures.filter((f) => f.geometry).map((f) => {
      const idx = catalog.features.indexOf(f);
      return {
        geometry: f.geometry,
        id: sceneName(f, idx),
        selected: idx === selectedFeatureIdx,
        select: () => handleSelectScene(f, idx),
      };
    }));
  }, [filteredFeatures, selectedFeatureIdx, catalog, handleSelectScene, onFootprintsChange]);

  // ─── Deck.gl overlay layers ───────────────────────────────────────────

  const layers = useMemo(() => {
    if (!catalog?.features) return [];

    const allLayer = new GeoJsonLayer({
      id: 'scene-catalog-all',
      data: catalog,
      pickable: true,
      stroked: true,
      filled: true,
      lineWidthMinPixels: 1,
      getLineColor: [78, 201, 212, 200],  // sardine cyan
      getFillColor: [78, 201, 212, 30],
      getLineWidth: 1,
      opacity: 0.8,
      onClick: (info) => {
        if (info.object) {
          const idx = catalog.features.indexOf(info.object);
          handleSelectScene(info.object, idx);
        }
      },
    });

    const layers = [allLayer];

    // Highlight selected feature
    if (selectedFeatureIdx != null && catalog.features[selectedFeatureIdx]) {
      const selected = catalog.features[selectedFeatureIdx];
      layers.push(new GeoJsonLayer({
        id: 'scene-catalog-selected',
        data: { type: 'FeatureCollection', features: [selected] },
        pickable: false,
        stroked: true,
        filled: true,
        lineWidthMinPixels: 3,
        getLineColor: [255, 200, 0, 255],  // gold highlight
        getFillColor: [255, 200, 0, 50],
        getLineWidth: 3,
      }));
    }

    return layers;
  }, [catalog, selectedFeatureIdx, handleSelectScene]);

  // Push layers to parent whenever they change
  React.useEffect(() => {
    onLayersChange?.(layers);
  }, [layers, onLayersChange]);

  // ─── Render ───────────────────────────────────────────────────────────

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-sm)' }}>
      {/* Catalog input */}
      <div className="control-group">
        <label>GeoJSON Catalog</label>
        <div style={{ display: 'flex', gap: 'var(--space-xs)' }}>
          <input
            type="text"
            value={catalogUrl}
            onChange={e => setCatalogUrl(e.target.value)}
            placeholder="URL to scenes.geojson"
            style={{ flex: 1 }}
            onKeyDown={e => e.key === 'Enter' && loadCatalogFromUrl()}
          />
          <button
            onClick={loadCatalogFromUrl}
            disabled={loadingCatalog || !catalogUrl.trim()}
            style={{ whiteSpace: 'nowrap' }}
          >
            {loadingCatalog ? '...' : 'Load'}
          </button>
        </div>
      </div>

      {/* File picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".geojson,.json"
        style={{ display: 'none' }}
        onChange={e => {
          const f = e.target.files?.[0];
          if (f) loadCatalogFromFile(f);
          e.target.value = '';
        }}
      />
      <button
        className="btn-secondary"
        onClick={() => fileInputRef.current?.click()}
        style={{ width: '100%' }}
      >
        {catalog ? 'Change Catalog File...' : 'Choose Catalog File...'}
      </button>

      {/* Catalog info */}
      {catalog && (
        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
          {catalogName} — {catalog.features.length} scenes
          {signed && <span style={{ color: 'var(--status-success)', marginLeft: '6px' }}>signed</span>}
        </div>
      )}

      {/* AWS Credentials (collapsible) */}
      {catalog && (
        <div>
          <div
            onClick={() => setShowCredentials(s => !s)}
            style={{
              cursor: 'pointer',
              fontSize: 'var(--text-sm)',
              color: 'var(--sardine-cyan)',
              userSelect: 'none',
              marginBottom: showCredentials ? 'var(--space-xs)' : 0,
            }}
          >
            {showCredentials ? '\u25BC' : '\u25B6'} AWS Credentials (for pre-signing)
          </div>
          {showCredentials && (
            <div style={{
              display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)',
              padding: 'var(--space-sm)',
              background: 'var(--sardine-bg-raised)',
              border: '1px solid var(--sardine-border)',
              borderRadius: 'var(--radius-sm)',
            }}>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Credentials are stored in memory only and never persisted.
              </div>
              <input
                type="text"
                placeholder="Access Key ID"
                value={credentials.accessKeyId}
                onChange={e => setCredentials(c => ({ ...c, accessKeyId: e.target.value }))}
              />
              <input
                type="password"
                placeholder="Secret Access Key"
                value={credentials.secretAccessKey}
                onChange={e => setCredentials(c => ({ ...c, secretAccessKey: e.target.value }))}
              />
              <input
                type="text"
                placeholder="Session Token (optional)"
                value={credentials.sessionToken}
                onChange={e => setCredentials(c => ({ ...c, sessionToken: e.target.value }))}
              />
              <div style={{ display: 'flex', gap: 'var(--space-xs)' }}>
                <input
                  type="text"
                  placeholder="Region"
                  value={credentials.region}
                  onChange={e => setCredentials(c => ({ ...c, region: e.target.value }))}
                  style={{ flex: 1 }}
                />
                <button
                  onClick={handlePresign}
                  disabled={signing || !credentials.accessKeyId}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {signing ? 'Signing...' : signed ? 'Re-sign' : 'Pre-sign URLs'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Scene list */}
      {catalog && catalog.features.length > 0 && (
        <div>
          {facets.length > 0 && (
            <details className="scene-facets-wrap" open={facetsOpen} onToggle={(e) => setFacetsOpen(e.currentTarget.open)}>
            <summary>
              Filters{activeTags.length > 0 ? ` · ${activeTags.length} on` : ''}
            </summary>
            <div className="scene-facets" role="group" aria-label="Filter by tag">
              {facets.map(({ key, active, values }) => (
                <label key={key} className={`scene-facet${active ? ' is-active' : ''}`}>
                  <span className="scene-facet__key">{key}</span>
                  <select value={active} onChange={(e) => setFacet(key, e.target.value)}>
                    <option value="">any</option>
                    {values.map(([tag, n]) => (
                      <option key={tag} value={tag}>{tag.slice(key.length + 1)} ({n})</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            </details>
          )}
          {(tagChips.length > 0 || activeTags.length > 0) && (
            <div className="scene-tags" role="group" aria-label="Filter by tag">
              {tagChips.map(([tag, n]) => (
                <button
                  key={tag}
                  type="button"
                  className={`scene-tag${activeTags.includes(tag) ? ' is-active' : ''}`}
                  aria-pressed={activeTags.includes(tag)}
                  onClick={() => toggleTag(tag)}
                >
                  {tag}<span className="scene-tag__n">{n}</span>
                </button>
              ))}
              {activeTags.length > 0 && (
                <button type="button" className="scene-tag scene-tag--clear" onClick={() => setActiveTags([])}>
                  clear filters
                </button>
              )}
            </div>
          )}
          <div className="control-group">
            <label>Scenes ({filteredFeatures.length}{filteredFeatures.length !== catalog.features.length ? ` of ${catalog.features.length}` : ''})</label>
            <input
              type="text"
              value={filterText}
              onChange={e => setFilterText(e.target.value)}
              placeholder="Filter by name, site, track, frame..."
              style={{ fontSize: 'var(--text-sm)' }}
            />
          </div>
          <div className="scene-list">
            {groups.map(({ group, scenes }) => (
              <div key={group || '_'}>
                {group && (
                  <div className="scene-list__group" title={scenes[0]?.properties?.['sardine:note'] || group}>
                    <span>{group}</span>
                    <span className="scene-list__count">{scenes.length}</span>
                  </div>
                )}
                {scenes.map((f) => {
                  const actualIdx = catalog.features.indexOf(f);
                  const name = sceneName(f, actualIdx);
                  const isSelected = actualIdx === selectedFeatureIdx;
                  const hasUrl = !!sceneUrl(f, catalogBase);
                  const keywords = Array.isArray(f.properties?.keywords) ? f.properties.keywords : [];
                  // The compare grid shows backscatter panels; interferograms open on their own.
                  const comparable = hasUrl && f.properties?.['sar:product_type'] !== 'GUNW';
                  return (
                    <div
                      key={actualIdx}
                      className={`scene-list__row${isSelected ? ' is-selected' : ''}${hasUrl ? '' : ' is-missing'}`}
                      title={hasUrl ? name : `${name} — no URL`}
                    >
                      {onCompare && (
                        <input
                          type="checkbox"
                          checked={compareIdx.includes(actualIdx)}
                          disabled={!comparable}
                          onChange={() => toggleCompare(actualIdx)}
                          aria-label={`Compare ${sceneLabel(f, actualIdx)}`}
                          title={comparable ? 'Tick to compare side by side' : 'GUNW opens on its own, not in the compare grid'}
                        />
                      )}
                      <button
                        type="button"
                        className="scene-list__open"
                        onClick={() => handleSelectScene(f, actualIdx)}
                      >
                        {sceneLabel(f, actualIdx)}
                      </button>
                      {rgb.order.includes(actualIdx) && (
                        <button
                          type="button"
                          className={`scene-list__chan scene-list__chan--${'rgb'[rgb.order.indexOf(actualIdx)]}`}
                          onClick={() => cycleChannel(actualIdx)}
                          title="Channel in the RGB composite — click to swap with the next one"
                          aria-label={`${'RGB'[rgb.order.indexOf(actualIdx)]} channel: ${sceneLabel(f, actualIdx)}. Click to swap.`}
                        >
                          {'RGB'[rgb.order.indexOf(actualIdx)]}
                        </button>
                      )}
                      {/* Only keywords that tell this scene apart within its group,
                          as bare values (the key is in the tooltip and the filters),
                          minus what the label already says. Three at most: the row
                          is for picking a scene, the filters are for reading tags. */}
                      {(() => {
                        const label = sceneLabel(f, actualIdx).toLowerCase();
                        const value = (k) => k.slice(k.indexOf(':') + 1);
                        const kws = keywords
                          .filter((k) => scenes.some((o) => !(o.properties?.keywords || []).includes(k)))
                          .filter((k) => !label.includes(value(k).toLowerCase()));
                        return (
                          <>
                            {kws.slice(0, 3).map((k) => (
                              <span key={k} className="scene-list__kw" title={k}>{value(k)}</span>
                            ))}
                            {kws.length > 3 && (
                              <span className="scene-list__kw" title={kws.slice(3).join(', ')}>+{kws.length - 3}</span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {onCompare && compareIdx.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)', marginTop: 'var(--space-xs)' }}>
              <div style={{ display: 'flex', gap: 'var(--space-xs)' }}>
                <Button variant="primary" block disabled={compareIdx.length < 2} onClick={handleCompare}>
                  {compareIdx.length < 2 ? 'Tick one more' : `Compare ${compareIdx.length} side by side`}
                </Button>
                <Button variant="ghost" onClick={() => { setCompareIdx([]); setRgbOrder(null); }}>Clear</Button>
              </div>
              {onRGB && compareIdx.length >= 2 && (
                <Button block disabled={rgb.order.length < 2} onClick={handleRGB} title={rgb.reason || 'Each ticked scene becomes one colour channel'}>
                  {rgb.order.length >= 2 ? `RGB from ${rgb.order.length} ticked (${'RGB'.slice(0, rgb.order.length).split('').join(' / ')})` : rgb.reason}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default SceneCatalog;
