// Builds the map geography:
//   public/datasets/counties.geojson    counties each map area can show
//   public/datasets/regions.json        which counties belong to each map area
//   public/datasets/tracts-arc.geojson  census tracts for the ARC 11 map
//
//   npm run regions
//
// County shapes come from scripts/input/all_us_counties.geojson and tract shapes
// from scripts/input/georgia_census_tracts.geojson (Census TIGER, NAD83).
// Georgia Power and Southern Company membership uses the HIFLD outlines in
//   scripts/input/georgia-power.geojson
//   scripts/input/soco.geojson
// A county is included when its centre falls inside an outline.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { geoArea, geoCentroid, geoContains } from 'd3-geo';

const here = (p) => new URL(p, import.meta.url);

// States the outlines can reach (GA, AL, MS, FL). Counties outside every area are dropped.
const STATES = { '13': 'GA', '01': 'AL', '28': 'MS', '12': 'FL' };
// Keep bends the map can actually show once zoomed in (~40 m). Tracts are drawn
// faint, so their extra river wiggles are smoothed a little harder (~120 m).
const COUNTY_TOL = 0.0004;
const TRACT_TOL = 0.0012;

const ARC = ['13057', '13063', '13067', '13089', '13097', '13113', '13117', '13121', '13135', '13151', '13247'];

function loadCounties() {
  const path = here('./input/all_us_counties.geojson');
  if (!existsSync(path)) throw new Error('Missing scripts/input/all_us_counties.geojson');
  const all = JSON.parse(readFileSync(path, 'utf8'));
  return all.features
    .filter((f) => STATES[f.properties?.STATEFP])
    .map((f) => ({ ...f, id: String(f.properties.GEOID).padStart(5, '0') }));
}

/** Distance from point p to the segment a–b, in degrees. */
function segDist(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Douglas–Peucker. Keeps the ring closed and drops rings that collapse. */
function simplifyRing(ring, tol) {
  const closed = ring.length > 3 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1];
  const open = closed ? ring.slice(0, -1) : ring.slice();
  if (open.length <= 3) return null;
  const keep = new Uint8Array(open.length);
  keep[0] = 1;
  keep[open.length - 1] = 1;
  const stack = [[0, open.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let max = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = segDist(open[i], open[s], open[e]);
      if (d > max) {
        max = d;
        idx = i;
      }
    }
    if (idx >= 0 && max > tol) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < open.length; i++) if (keep[i]) out.push([+open[i][0].toFixed(4), +open[i][1].toFixed(4)]);
  if (out.length < 3) return null;
  out.push(out[0]);
  return out;
}

function simplifyGeometry(g, tol) {
  const rings = (list) => list.map((r) => simplifyRing(r, tol)).filter(Boolean);
  if (g.type === 'Polygon') {
    const coordinates = rings(g.coordinates);
    return coordinates.length ? { type: 'Polygon', coordinates } : null;
  }
  if (g.type === 'MultiPolygon') {
    const coordinates = g.coordinates.map((poly) => rings(poly)).filter((poly) => poly.length);
    return coordinates.length ? { type: 'MultiPolygon', coordinates } : null;
  }
  return null;
}

/**
 * Split an outline into single polygons with the ring order d3 expects.
 * GeoJSON files differ in winding order; d3 reads a polygon wound the "wrong" way
 * as everything on Earth except that shape, so any polygon covering more than
 * half the globe gets its rings reversed.
 */
function polygons(feature) {
  const g = feature.geometry;
  const list = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return list.map((rings) => {
    const poly = { type: 'Polygon', coordinates: rings };
    return geoArea(poly) > 2 * Math.PI ? { type: 'Polygon', coordinates: rings.map((r) => [...r].reverse()) } : poly;
  });
}

/** Counties whose centre lies inside an outline file, or null if there is no file. */
function fromOutline(file, counties) {
  const path = here(`./input/${file}`);
  if (!existsSync(path)) return null;
  const outline = JSON.parse(readFileSync(path, 'utf8'));
  if (!outline.features?.length) throw new Error(`${file} has no features.`);
  const polys = outline.features.flatMap(polygons);
  const inside = counties.filter((c) => {
    const pt = geoCentroid(c);
    return polys.some((p) => geoContains(p, pt));
  });
  console.log(`${file}: ${inside.length} counties inside the outline`);
  return inside.map((c) => c.id);
}

const counties = loadCounties();
const inState = (...codes) => counties.filter((c) => codes.includes(c.id.slice(0, 2))).map((c) => c.id);

const gpcExact = fromOutline('georgia-power.geojson', counties);
const socoExact = fromOutline('soco.geojson', counties);

const regions = [
  {
    id: 'arc',
    label: 'Atlanta region',
    short: 'ARC 11',
    description: 'The 11 counties of the Atlanta Regional Commission.',
    approximate: false,
    counties: ARC,
  },
  {
    id: 'gpc',
    label: 'Georgia Power service area',
    short: 'Georgia Power',
    description: gpcExact
      ? "Counties whose centre lies inside Georgia Power's retail service territory (HIFLD). Georgia Power shares many of them with EMCs and city utilities."
      : 'Shown as all 159 Georgia counties until the official outline is added. In reality Georgia Power shares many counties with EMCs and city utilities.',
    approximate: !gpcExact,
    counties: gpcExact ?? inState('13'),
  },
  {
    id: 'soco',
    label: 'Southern Company balancing area',
    short: 'Southern Company',
    description: socoExact
      ? 'Counties whose centre lies inside the Southern Company (SOCO) balancing authority area (HIFLD): most of Georgia and Alabama plus parts of Mississippi and the Florida panhandle.'
      : 'Shown as Georgia and Alabama until the official outline is added. The real area also covers part of Mississippi and leaves out TVA-served parts of north Alabama and north Georgia.',
    approximate: !socoExact,
    counties: socoExact ?? inState('13', '01'),
  },
];

// Keep only counties used by at least one area; small properties only.
const used = new Set(regions.flatMap((r) => r.counties));
const features = counties
  .filter((c) => used.has(c.id))
  .map((c) => ({
    type: 'Feature',
    id: c.id,
    properties: { fips: c.id, name: c.properties.NAME, state: STATES[c.properties.STATEFP] },
    geometry: simplifyGeometry(c.geometry, COUNTY_TOL),
  }))
  .filter((f) => f.geometry);

const arcSet = new Set(ARC);
const tractPath = here('./input/georgia_census_tracts.geojson');
const tractFeatures = existsSync(tractPath)
  ? JSON.parse(readFileSync(tractPath, 'utf8')).features
      .filter((f) => arcSet.has(`${f.properties.STATEFP}${f.properties.COUNTYFP}`))
      .map((f) => ({
        type: 'Feature',
        properties: { geoid: f.properties.GEOID },
        geometry: simplifyGeometry(f.geometry, TRACT_TOL),
      }))
      .filter((f) => f.geometry)
  : [];

writeFileSync(here('../public/datasets/counties.geojson'), JSON.stringify({ type: 'FeatureCollection', features }));
writeFileSync(here('../public/datasets/regions.json'), JSON.stringify({ regions }, null, 2) + '\n');
writeFileSync(here('../public/datasets/tracts-arc.geojson'), JSON.stringify({ type: 'FeatureCollection', features: tractFeatures }));
for (const r of regions) console.log(`${r.short}: ${r.counties.length} counties${r.approximate ? ' (approximate)' : ''}`);
console.log(`Wrote ${features.length} counties to public/datasets/counties.geojson`);
console.log(`Wrote ${tractFeatures.length} census tracts to public/datasets/tracts-arc.geojson`);
