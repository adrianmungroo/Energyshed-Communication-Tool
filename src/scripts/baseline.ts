import { geoIdentity, geoPath, type GeoPermissibleObjects } from 'd3-geo';

/* Baseline hexagon map. Data: public/datasets/baseline-<year>.json, built by
   scripts/make_h3_baseline.py from the AGEM export's cells.csv. */

interface BaselineData {
  meta: { year: number; resolution: number; cells: number; notIncluded?: string };
  cells: {
    id: string[];
    ring: number[][]; // [lon, lat, lon, lat, ...]
    area: number[]; // bit 1 = ARC 11, 2 = Georgia Power, 4 = Southern Company outline
    peak: number[];
    res_elec_mwh: number[];
    com_elec_mwh: number[];
    ind_elec_mwh: number[];
    res_gas_mwh: number[];
    com_gas_mwh: number[];
  };
}
interface TractData {
  geoid: string[];
  area_km2: number[];
  res_elec_mwh: number[];
  com_elec_mwh: number[];
  ind_elec_mwh: number[];
  res_gas_mwh: number[];
  com_gas_mwh: number[];
}
interface Region { id: string; label: string; short: string; description: string; counties: string[] }

type Energy = 'elec' | 'gas';
type Sector = 'all' | 'res' | 'com' | 'ind';
type View = 'hex' | 'county';
interface State { region: string; energy: Energy; sector: Sector; view: View; cell: number | null; county: string | null; tract: number | null }

const AREA_BIT: Record<string, number> = { arc: 1, gpc: 2 }; // Southern Company view shows every cell
const CONTEXT_REGION = 'arc';
const REGION_ORDER = ['soco', 'gpc', 'arc']; // Southern Company is the default view
const CLASSES = 7;
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAP_W = 560;

const SECTOR_LABEL: Record<Sector, string> = {
  all: 'All sectors',
  res: 'Residential',
  com: 'Commercial',
  ind: 'Industrial',
};
const ENERGY_LABEL: Record<Energy, string> = { elec: 'Electricity', gas: 'Natural gas' };

/* ---------- Helpers ---------- */
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, cls?: string) => {
  const n = document.createElementNS(SVG_NS, tag);
  if (cls) n.setAttribute('class', cls);
  return n;
};

/** MWh with a sensible unit: 640 MWh, 57 GWh, 1.5 TWh. */
export function fmtEnergy(mwh: number): string {
  const sig = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: v < 10 ? 1 : 0 });
  if (mwh >= 1e6) return `${sig(mwh / 1e6)} TWh`;
  if (mwh >= 1e3) return `${sig(mwh / 1e3)} GWh`;
  return `${sig(mwh)} MWh`;
}

function readHash(): Partial<State> {
  const p = new URLSearchParams(location.hash.slice(1));
  return {
    region: p.get('r') ?? undefined,
    energy: (p.get('e') as Energy) ?? undefined,
    sector: (p.get('s') as Sector) ?? undefined,
    view: (p.get('v') as View) ?? undefined,
  };
}
function writeHash(s: State) {
  history.replaceState(null, '', `#${new URLSearchParams({ r: s.region, e: s.energy, s: s.sector, v: s.view })}`);
}

/* ---------- Pan and zoom ---------- */
const MIN_ZOOM = 1;
const MAX_ZOOM = 32;

interface MapView {
  zoomBy(factor: number): void;
  reset(): void;
}

/** Wheel, pinch, drag, double-click, and keyboard navigation for one map SVG.
    The drawn geography lives in `layer`; zooming transforms that group. */
function attachMapView(
  svg: SVGSVGElement,
  layer: SVGGElement,
  width: number,
  height: number,
  onChange: (k: number) => void,
  onTap: (target: EventTarget | null) => void,
): MapView {
  let k = 1;
  let tx = 0;
  let ty = 0;

  const apply = () => {
    layer.setAttribute('transform', `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${k.toFixed(4)})`);
    onChange(k);
  };
  const clamp = () => {
    k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
    tx = Math.min(0, Math.max(width * (1 - k), tx));
    ty = Math.min(0, Math.max(height * (1 - k), ty));
  };
  const clientToSvg = (clientX: number, clientY: number) => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: width / 2, y: height / 2 };
    const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  };
  const zoomAt = (svgX: number, svgY: number, next: number) => {
    const cx = (svgX - tx) / k;
    const cy = (svgY - ty) / k;
    k = next;
    tx = svgX - k * cx;
    ty = svgY - k * cy;
    clamp();
    apply();
  };

  svg.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const { x, y } = clientToSvg(e.clientX, e.clientY);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
      const gain = e.ctrlKey ? 0.01 : 0.0016;
      zoomAt(x, y, k * Math.exp(-e.deltaY * unit * gain));
    },
    { passive: false },
  );

  let tapTimer = 0;
  const pointers = new Map<number, { x: number; y: number }>();
  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean; target: EventTarget | null } | null = null;
  let pinch: { dist: number; k: number } | null = null;

  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    svg.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, k };
      drag = null;
      return;
    }
    drag = { x: e.clientX, y: e.clientY, tx, ty, moved: false, target: e.target };
  });
  svg.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = clientToSvg((a.x + b.x) / 2, (a.y + b.y) / 2);
      zoomAt(mid.x, mid.y, pinch.k * (dist / pinch.dist));
      svg.classList.add('is-panning');
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    svg.classList.add('is-panning');
    const ctm = svg.getScreenCTM();
    const sx = ctm ? Math.hypot(ctm.a, ctm.b) || 1 : 1;
    const sy = ctm ? Math.hypot(ctm.c, ctm.d) || 1 : 1;
    tx = drag.tx + dx / sx;
    ty = drag.ty + dy / sy;
    clamp();
    apply();
  });
  const endPointer = (e: PointerEvent) => {
    const started = drag;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size > 0) return;
    drag = null;
    svg.classList.remove('is-panning');
    // A drag that the bounds clamp back to the start (the fitted view can't pan)
    // is still a tap. Pointer capture retargets click, so the pressed element is used.
    const panned = !!started?.moved && (Math.abs(tx - started.tx) > 0.5 || Math.abs(ty - started.ty) > 0.5);
    if (panned || !started) return;
    window.clearTimeout(tapTimer);
    const target = started.target;
    tapTimer = window.setTimeout(() => onTap(target), 220);
  };
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('pointerleave', (e) => {
    if (pointers.has(e.pointerId) && !svg.hasPointerCapture(e.pointerId)) endPointer(e);
  });

  svg.addEventListener('dblclick', (e) => {
    e.preventDefault();
    window.clearTimeout(tapTimer);
    const { x, y } = clientToSvg(e.clientX, e.clientY);
    zoomAt(x, y, k * 2);
  });

  svg.addEventListener('keydown', (e) => {
    const pan = width * 0.12;
    if (e.key === '+' || e.key === '=') zoomAt(width / 2, height / 2, k * 1.5);
    else if (e.key === '-' || e.key === '_') zoomAt(width / 2, height / 2, k / 1.5);
    else if (e.key === '0' || e.key === 'Home') {
      k = 1;
      tx = 0;
      ty = 0;
      apply();
    } else if (e.key === 'ArrowLeft') {
      tx += pan;
      clamp();
      apply();
    } else if (e.key === 'ArrowRight') {
      tx -= pan;
      clamp();
      apply();
    } else if (e.key === 'ArrowUp') {
      ty += pan;
      clamp();
      apply();
    } else if (e.key === 'ArrowDown') {
      ty -= pan;
      clamp();
      apply();
    } else return;
    e.preventDefault();
  });

  return {
    zoomBy(factor) {
      zoomAt(width / 2, height / 2, k * factor);
    },
    reset() {
      k = 1;
      tx = 0;
      ty = 0;
      apply();
    },
  };
}

/* ---------- Mount ---------- */
export async function mountBaseline(root: HTMLElement) {
  const base = root.dataset.base ?? '/';
  const year = root.dataset.year ?? '2025';
  const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;

  let data: BaselineData;
  let geo: GeoJSON.FeatureCollection;
  let regions: Region[];
  let tracts: GeoJSON.Feature[] = [];
  let tractData: TractData | null = null;
  let hex7: { ring: number[][] } | null = null;
  try {
    const get = (f: string) => fetch(`${base}datasets/${f}`).then((r) => {
      if (!r.ok) throw new Error(f);
      return r.json();
    });
    const tractReq = fetch(`${base}datasets/tracts-arc.geojson`).then((r) => (r.ok ? r.json() : null));
    const tractDataReq = fetch(`${base}datasets/tracts-arc-${year}.json`).then((r) => (r.ok ? r.json() : null));
    const hex7Req = fetch(`${base}datasets/hex7-arc.json`).then((r) => (r.ok ? r.json() : null));
    [data, geo, { regions }, tracts, tractData, hex7] = await Promise.all([
      get(`baseline-${year}.json`),
      get('counties.geojson'),
      get('regions.json'),
      tractReq.then((t) => t?.features ?? []),
      tractDataReq,
      hex7Req,
    ]);
  } catch {
    q('[data-map-title]').textContent = "Couldn't load the map data. Reload the page to try again.";
    return;
  }

  regions = [...regions].sort((a, b) => REGION_ORDER.indexOf(a.id) - REGION_ORDER.indexOf(b.id));
  const c = data.cells;
  const n = c.id.length;
  const regionById = new Map(regions.map((r) => [r.id, r]));

  // Squash longitudes so a planar projection keeps shapes right at Georgia's latitude.
  const k = Math.cos((33 * Math.PI) / 180);
  const scaleLon = (g: GeoJSON.Geometry) => {
    const walk = (a: any): void => {
      if (typeof a[0] === 'number') a[0] *= k;
      else a.forEach(walk);
    };
    if ('coordinates' in g) walk(g.coordinates);
  };
  for (const f of geo.features) scaleLon(f.geometry);
  for (const f of tracts) scaleLon(f.geometry);
  for (const ring of c.ring) for (let i = 0; i < ring.length; i += 2) ring[i] *= k;
  if (hex7) for (const ring of hex7.ring) for (let i = 0; i < ring.length; i += 2) ring[i] *= k;
  let showGrid = true;
  const featureById = new Map(geo.features.map((f) => [String(f.properties?.fips ?? f.id), f]));

  const h = readHash();
  const state: State = {
    region: regionById.has(h.region ?? '') ? h.region! : REGION_ORDER[0],
    energy: h.energy === 'gas' ? 'gas' : 'elec',
    sector: h.sector && h.sector in SECTOR_LABEL ? h.sector : 'all',
    view: h.view === 'county' ? 'county' : 'hex',
    cell: null,
    county: null,
    tract: null,
  };
  // ARC 11 is drawn natively by census tract; the other areas use hexagons or counties.
  const tractMode = () => state.region === CONTEXT_REGION && tractData != null && tracts.length === tractData.geoid.length;
  const countyMode = () => state.view === 'county' && state.region !== CONTEXT_REGION;
  if (state.energy === 'gas' && state.sector === 'ind') state.sector = 'all';

  const inRegion = (i: number, region = state.region) => {
    const bit = AREA_BIT[region];
    return bit == null || (c.area[i] & bit) !== 0;
  };
  const elecTotal = (i: number) => c.res_elec_mwh[i] + c.com_elec_mwh[i] + c.ind_elec_mwh[i];
  const gasTotal = (i: number) => c.res_gas_mwh[i] + c.com_gas_mwh[i];
  const pick = (re: number, ce: number, ie: number, rg: number, cg: number): number => {
    const { energy: e, sector: sec } = state;
    if (e === 'elec') {
      if (sec === 'res') return re;
      if (sec === 'com') return ce;
      if (sec === 'ind') return ie;
      return re + ce + ie;
    }
    if (sec === 'res') return rg;
    if (sec === 'com') return cg;
    return rg + cg;
  };
  const measure = (i: number): number =>
    pick(c.res_elec_mwh[i], c.com_elec_mwh[i], c.ind_elec_mwh[i], c.res_gas_mwh[i], c.com_gas_mwh[i]);

  /* ---------- Counties: which county holds each hexagon centre ---------- */
  type Poly = { rings: number[][][]; box: [number, number, number, number] };
  const countyPolys = new Map<string, Poly[]>();
  for (const f of geo.features) {
    const g = f.geometry as GeoJSON.Polygon | GeoJSON.MultiPolygon;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    countyPolys.set(
      String(f.properties?.fips ?? f.id),
      polys.map((rings) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of rings[0]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
        return { rings, box: [x0, y0, x1, y1] as [number, number, number, number] };
      }),
    );
  }
  const inRing = (x: number, y: number, ring: number[][]) => {
    let inside = false;
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
      const [xi, yi] = ring[a];
      const [xj, yj] = ring[b];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  let cellCounty: (string | null)[] | null = null;
  const ensureCellCounty = () => {
    if (cellCounty) return cellCounty;
    cellCounty = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      const ring = c.ring[i];
      let x = 0;
      let y = 0;
      const m = ring.length / 2;
      for (let j = 0; j < ring.length; j += 2) {
        x += ring[j];
        y += ring[j + 1];
      }
      x /= m;
      y /= m;
      search: for (const [fips, polys] of countyPolys) {
        for (const { rings, box } of polys) {
          if (x < box[0] || x > box[2] || y < box[1] || y > box[3]) continue;
          if (inRing(x, y, rings[0]) && !rings.slice(1).some((h) => inRing(x, y, h))) {
            cellCounty[i] = fips;
            break search;
          }
        }
      }
    }
    return cellCounty;
  };
  interface CountyAgg { re: number; ce: number; ie: number; rg: number; cg: number; peak: number; n: number }
  let countyAgg = new Map<string, CountyAgg>();
  const buildCountyAgg = () => {
    const cc = ensureCellCounty();
    countyAgg = new Map();
    for (let i = 0; i < n; i++) {
      const f = cc[i];
      if (!f || !inRegion(i)) continue;
      const a = countyAgg.get(f) ?? { re: 0, ce: 0, ie: 0, rg: 0, cg: 0, peak: 0, n: 0 };
      a.re += c.res_elec_mwh[i];
      a.ce += c.com_elec_mwh[i];
      a.ie += c.ind_elec_mwh[i];
      a.rg += c.res_gas_mwh[i];
      a.cg += c.com_gas_mwh[i];
      a.peak += c.peak[i]; // sum of hexagon peaks, not the county's own peak hour
      a.n++;
      countyAgg.set(f, a);
    }
  };
  const countyValue = (f: string) => {
    const a = countyAgg.get(f);
    return a ? pick(a.re, a.ce, a.ie, a.rg, a.cg) : 0;
  };
  /** Energy per km2 for one tract: big tracts would otherwise look high just for being big. */
  const tractValue = (t: number) => {
    const d = tractData!;
    return pick(d.res_elec_mwh[t], d.com_elec_mwh[t], d.ind_elec_mwh[t], d.res_gas_mwh[t], d.com_gas_mwh[t]) / (d.area_km2[t] || 1);
  };
  const fmtV = (v: number) => (tractMode() ? `${fmtEnergy(v)}/km²` : fmtEnergy(v));
  const countyName = (f: string) => {
    const p = featureById.get(f)?.properties;
    return p ? `${p.name} County, ${p.state}` : f;
  };

  /* ---------- Segmented controls ---------- */
  function segmented<T extends string>(sel: string, options: [T, string][], pick: (v: T) => void) {
    const wrap = q(sel);
    const buttons = new Map<T, HTMLButtonElement>();
    for (const [v, label] of options) {
      const b = el('button', 'seg__btn', label);
      b.type = 'button';
      b.addEventListener('click', () => pick(v));
      wrap.append(b);
      buttons.set(v, b);
    }
    return buttons;
  }
  const regionButtons = segmented('[data-regions]', regions.map((r) => [r.id, r.short]), (v) => {
    if (v !== state.region) update({ region: v, cell: null, county: null, tract: null }, true);
  });
  const viewButtons = segmented<View>('[data-view]', [['hex', 'Hexagons'], ['county', 'Counties']], (v) => {
    if (v !== state.view) update({ view: v, cell: null, county: null, tract: null }, true);
  });
  const energyButtons = segmented<Energy>('[data-energy]', [['elec', 'Electricity'], ['gas', 'Natural gas']], (v) =>
    update({ energy: v, sector: v === 'gas' && state.sector === 'ind' ? 'all' : state.sector }),
  );
  const sectorButtons = segmented<Sector>(
    '[data-sector]',
    [['all', 'All'], ['res', 'Residential'], ['com', 'Commercial'], ['ind', 'Industrial']],
    (v) => update({ sector: v }),
  );

  /* ---------- Map ---------- */
  const mapWrap = q('[data-map]');
  const zoomLevel = q('[data-zoom-level]');
  const zoomButtons = {
    in: q<HTMLButtonElement>('[data-zoom="in"]'),
    out: q<HTMLButtonElement>('[data-zoom="out"]'),
    reset: q<HTMLButtonElement>('[data-zoom="reset"]'),
  };
  let hexPaths: { i: number; p: SVGPathElement; county?: string; tract?: number }[] = [];
  const unitValue = (u: { i: number; county?: string; tract?: number }) =>
    u.tract != null ? tractValue(u.tract) : u.county ? countyValue(u.county) : measure(u.i);
  let selectedOutline: SVGPathElement | null = null;
  let view: MapView | null = null;
  let tractGroup: SVGGElement | null = null;

  q<HTMLInputElement>('[data-grid]').addEventListener('change', (e) => {
    showGrid = (e.target as HTMLInputElement).checked;
    mapWrap.querySelector('svg')?.classList.toggle('no-grid', !showGrid);
  });
  zoomButtons.in.addEventListener('click', () => view?.zoomBy(1.5));
  zoomButtons.out.addEventListener('click', () => view?.zoomBy(1 / 1.5));
  zoomButtons.reset.addEventListener('click', () => view?.reset());

  function drawMap() {
    const r = regionById.get(state.region)!;
    const feats = r.counties.map((f) => featureById.get(f)!).filter(Boolean);
    const fc = { type: 'FeatureCollection', features: feats } as GeoPermissibleObjects;
    const projection = geoIdentity().reflectY(true).fitWidth(MAP_W - 16, fc);
    const path = geoPath(projection);
    const [[, y0], [, y1]] = path.bounds(fc);
    projection.translate([projection.translate()[0] + 8, projection.translate()[1] + 8 - y0]);
    const H = Math.ceil(y1 - y0) + 16;

    const svg = svgEl('svg', feats.length > 30 ? 'is-large' : tractMode() ? 'is-tract' : '');
    svg.setAttribute('viewBox', `0 0 ${MAP_W} ${H}`);
    svg.setAttribute('role', 'application');
    svg.setAttribute('tabindex', '0');
    svg.setAttribute(
      'aria-label',
      `${tractMode() ? 'Census tract' : countyMode() ? 'County' : 'Hexagon'} map of the ${r.label}. Scroll or pinch to zoom, drag to pan, click an area for its numbers. Arrow keys pan, plus and minus zoom.`,
    );

    const layer = svgEl('g', 'map-layer');
    const hexes = svgEl('g', 'hexes');
    hexPaths = [];
    if (tractMode()) {
      for (let t = 0; t < tracts.length; t++) {
        const p = svgEl('path', 'hex tract-unit');
        p.setAttribute('d', path(tracts[t]) ?? '');
        p.dataset.tract = String(t);
        hexes.append(p);
        hexPaths.push({ i: -1, p, tract: t });
      }
    } else if (countyMode()) {
      buildCountyAgg();
      for (const fips of r.counties) {
        const f = featureById.get(fips);
        if (!f) continue;
        const p = svgEl('path', 'hex county-unit');
        p.setAttribute('d', path(f) ?? '');
        p.dataset.county = fips;
        hexes.append(p);
        hexPaths.push({ i: -1, p, county: fips });
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (!inRegion(i)) continue;
        const ring = c.ring[i];
        let d = '';
        for (let j = 0; j < ring.length; j += 2) {
          const [x, y] = projection([ring[j], ring[j + 1]])!;
          d += `${j ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
        }
        const p = svgEl('path', 'hex');
        p.setAttribute('d', `${d}Z`);
        p.dataset.i = String(i);
        hexes.append(p);
        hexPaths.push({ i, p });
      }
    }
    layer.append(hexes);

    tractGroup = null;
    if (tractMode() && hex7) {
      // Finer (res 7, about 5 km2) hexagon grid: outlines only, no values at this resolution yet.
      let d = '';
      for (const ring of hex7.ring) {
        for (let j = 0; j < ring.length; j += 2) {
          const [x, y] = projection([ring[j], ring[j + 1]])!;
          d += `${j ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
        }
        d += 'Z';
      }
      const g = svgEl('g', 'hex7');
      const gp = svgEl('path');
      gp.setAttribute('d', d);
      g.append(gp);
      layer.append(g);
      if (!showGrid) svg.classList.add('no-grid');
    }
    if (!countyMode()) {
      const lines = svgEl('g', 'county-lines');
      for (const f of feats) {
        const p = svgEl('path');
        p.setAttribute('d', path(f) ?? '');
        lines.append(p);
      }
      layer.append(lines);
    }

    const context = regionById.get(CONTEXT_REGION);
    if (r.id !== CONTEXT_REGION && context) {
      const g = svgEl('g', 'context-outline');
      for (const fips of context.counties) {
        const f = featureById.get(fips);
        if (!f) continue;
        const p = svgEl('path');
        p.setAttribute('d', path(f) ?? '');
        g.append(p);
      }
      layer.append(g);
    }

    selectedOutline = svgEl('path', 'hex-selected');
    layer.append(selectedOutline);
    svg.append(layer);
    const cellAt = (t: EventTarget | null) => {
      const i = (t as SVGElement | null)?.dataset?.i;
      return i == null ? null : Number(i);
    };
    const countyAt = (t: EventTarget | null) => (t as SVGElement | null)?.dataset?.county ?? null;
    const tractAt = (t: EventTarget | null) => {
      const v = (t as SVGElement | null)?.dataset?.tract;
      return v == null ? null : Number(v);
    };
    view = attachMapView(svg, layer, MAP_W, H, syncZoom, (target) => {
      const tt = tractAt(target);
      if (tt != null) {
        update({ tract: state.tract === tt ? null : tt });
        return;
      }
      const f = countyAt(target);
      if (f) {
        update({ county: state.county === f ? null : f });
        return;
      }
      const i = cellAt(target);
      if (i != null) update({ cell: state.cell === i ? null : i });
    });

    let hovered: number | null = null;
    let hoveredCounty: string | null = null;
    let hoveredTract: number | null = null;
    hexes.addEventListener('mousemove', (e) => {
      if (svg.classList.contains('is-panning')) return;
      if (state.cell != null || state.county != null || state.tract != null) return;
      const tt = tractAt(e.target);
      if (tt != null) {
        if (tt !== hoveredTract) showTract((hoveredTract = tt));
        return;
      }
      const f = countyAt(e.target);
      if (f) {
        if (f !== hoveredCounty) showCounty((hoveredCounty = f));
        return;
      }
      const i = cellAt(e.target);
      if (i !== hovered) showInfo((hovered = i));
    });
    hexes.addEventListener('mouseleave', () => {
      hovered = null;
      hoveredCounty = null;
      hoveredTract = null;
      if (state.cell == null && state.county == null && state.tract == null) showInfo(null);
    });

    mapWrap.replaceChildren(svg);
    syncZoom(1);
  }

  function syncZoom(k: number) {
    zoomLevel.textContent = `${Math.round(k * 100)}%`;
    zoomButtons.in.disabled = k >= 31.9;
    zoomButtons.out.disabled = k <= 1.01;
    zoomButtons.reset.disabled = k <= 1.01;
    const opacity = Math.min(0.55, 0.16 + Math.log2(Math.max(k, 1)) * 0.13);
    tractGroup?.setAttribute('stroke-opacity', opacity.toFixed(2));
  }

  /* ---------- Colour classes (quantiles of the cells in view) ---------- */
  const legend = q('[data-legend]');
  const accent = () => (state.energy === 'gas' ? 'var(--fuel-peaker)' : 'var(--accent)');
  const shade = (cls: number) =>
    `color-mix(in oklab, ${accent()} ${Math.round(12 + (cls / (CLASSES - 1)) * 80)}%, var(--map-neutral))`;

  function paint() {
    const vals = hexPaths.map((u) => unitValue(u)).filter((v) => v > 0).sort((a, b) => a - b);
    const breaks: number[] = [];
    for (let j = 1; j < CLASSES; j++) breaks.push(vals[Math.floor((j / CLASSES) * (vals.length - 1))] ?? 0);
    const classOf = (v: number) => {
      let j = 0;
      while (j < breaks.length && v > breaks[j]) j++;
      return j;
    };
    for (const u of hexPaths) {
      const { p } = u;
      const v = unitValue(u);
      p.style.fill = v > 0 ? shade(classOf(v)) : 'var(--map-neutral)';
    }

    legend.replaceChildren();
    const lo = vals[0] ?? 0;
    const hi = vals[vals.length - 1] ?? 0;
    const edges = [lo, ...breaks, hi];
    for (let j = 0; j < CLASSES; j++) {
      const item = el('span', 'legend__item');
      const sw = el('span', 'legend__swatch');
      sw.style.background = shade(j);
      item.append(sw, el('span', '', j === CLASSES - 1 ? `over ${fmtV(edges[j])}` : `up to ${fmtV(edges[j + 1])}`));
      legend.append(item);
    }
    if (vals.length < hexPaths.length) {
      const item = el('span', 'legend__item');
      const sw = el('span', 'legend__swatch');
      sw.style.background = 'var(--map-neutral)';
      item.append(sw, el('span', '', 'none'));
      legend.append(item);
    }
  }

  /* ---------- Details panel: one hexagon, or the whole area ---------- */
  const info = q('[data-info]');
  function row(label: string, v: string, strong = false) {
    const r = el('div', `info__row${strong ? ' is-strong' : ''}`);
    r.append(el('span', 'info__label', label), el('span', 'info__value', v));
    return r;
  }
  function showInfo(i: number | null) {
    const region = regionById.get(state.region)!;
    const head = el('div', 'info__head');
    const rows = el('div', 'info__rows');
    if (i == null) {
      let e = [0, 0, 0];
      let g = [0, 0];
      let count = 0;
      if (tractMode()) {
        const d = tractData!;
        for (let t = 0; t < d.geoid.length; t++) {
          e = [e[0] + d.res_elec_mwh[t], e[1] + d.com_elec_mwh[t], e[2] + d.ind_elec_mwh[t]];
          g = [g[0] + d.res_gas_mwh[t], g[1] + d.com_gas_mwh[t]];
        }
        count = d.geoid.length;
      } else {
        for (let j = 0; j < n; j++) {
          if (!inRegion(j)) continue;
          e = [e[0] + c.res_elec_mwh[j], e[1] + c.com_elec_mwh[j], e[2] + c.ind_elec_mwh[j]];
          g = [g[0] + c.res_gas_mwh[j], g[1] + c.com_gas_mwh[j]];
          count++;
        }
      }
      head.append(el('p', 'card-label', 'Whole area'), el('h2', '', region.label));
      rows.append(
        row('Electricity', fmtEnergy(e[0] + e[1] + e[2]), true),
        row('Residential', fmtEnergy(e[0])),
        row('Commercial', fmtEnergy(e[1])),
        row('Industrial', fmtEnergy(e[2])),
        row('Natural gas (homes and businesses)', fmtEnergy(g[0] + g[1]), true),
        row('Residential', fmtEnergy(g[0])),
        row('Commercial', fmtEnergy(g[1])),
        row(tractMode() ? 'Census tracts' : countyMode() ? 'Counties' : 'Hexagons', (countyMode() ? hexPaths.length : count).toLocaleString('en-US')),
      );
      info.replaceChildren(head, rows, el('p', 'hint', `Point at a ${tractMode() ? 'census tract' : countyMode() ? 'county' : 'hexagon'} for its numbers; select one to keep it.`));
      selectedOutline?.setAttribute('d', '');
      return;
    }
    head.append(el('p', 'card-label', state.cell === i ? 'Selected hexagon' : 'Hexagon'), el('h2', '', c.id[i]));
    rows.append(
      row('Electricity', fmtEnergy(elecTotal(i)), true),
      row('Residential', fmtEnergy(c.res_elec_mwh[i])),
      row('Commercial', fmtEnergy(c.com_elec_mwh[i])),
      row('Industrial', fmtEnergy(c.ind_elec_mwh[i])),
      row('Highest hour', `${c.peak[i].toLocaleString('en-US', { maximumFractionDigits: 1 })} MW`),
      row('Natural gas (homes and businesses)', fmtEnergy(gasTotal(i)), true),
      row('Residential', fmtEnergy(c.res_gas_mwh[i])),
      row('Commercial', fmtEnergy(c.com_gas_mwh[i])),
    );
    const clear = el('button', 'link-button', 'Show whole area');
    clear.type = 'button';
    clear.addEventListener('click', () => update({ cell: null, county: null, tract: null }));
    info.replaceChildren(head, rows, ...(state.cell === i ? [clear] : []));
    const p = hexPaths.find((x) => x.i === i)?.p;
    selectedOutline?.setAttribute('d', state.cell === i && p ? p.getAttribute('d')! : '');
  }

  function showCounty(f: string | null) {
    if (f == null) return showInfo(null);
    const a = countyAgg.get(f) ?? { re: 0, ce: 0, ie: 0, rg: 0, cg: 0, peak: 0, n: 0 };
    const head = el('div', 'info__head');
    head.append(el('p', 'card-label', state.county === f ? 'Selected county' : 'County'), el('h2', '', countyName(f)));
    const rows = el('div', 'info__rows');
    rows.append(
      row('Electricity', fmtEnergy(a.re + a.ce + a.ie), true),
      row('Residential', fmtEnergy(a.re)),
      row('Commercial', fmtEnergy(a.ce)),
      row('Industrial', fmtEnergy(a.ie)),
      row('Natural gas (homes and businesses)', fmtEnergy(a.rg + a.cg), true),
      row('Residential', fmtEnergy(a.rg)),
      row('Commercial', fmtEnergy(a.cg)),
      row('Hexagons counted', a.n.toLocaleString('en-US')),
    );
    const clear = el('button', 'link-button', 'Show whole area');
    clear.type = 'button';
    clear.addEventListener('click', () => update({ cell: null, county: null, tract: null }));
    info.replaceChildren(head, rows, ...(state.county === f ? [clear] : []));
    const p = hexPaths.find((x) => x.county === f)?.p;
    selectedOutline?.setAttribute('d', state.county === f && p ? p.getAttribute('d')! : '');
  }
  function showTract(t: number | null) {
    if (t == null || !tractData) return showInfo(null);
    const d = tractData;
    const head = el('div', 'info__head');
    head.append(el('p', 'card-label', state.tract === t ? 'Selected census tract' : 'Census tract'), el('h2', '', `Tract ${d.geoid[t]}`));
    const elec = d.res_elec_mwh[t] + d.com_elec_mwh[t] + d.ind_elec_mwh[t];
    const gas = d.res_gas_mwh[t] + d.com_gas_mwh[t];
    const rows = el('div', 'info__rows');
    rows.append(
      row('Electricity', fmtEnergy(elec), true),
      row('Residential', fmtEnergy(d.res_elec_mwh[t])),
      row('Commercial', fmtEnergy(d.com_elec_mwh[t])),
      row('Industrial', fmtEnergy(d.ind_elec_mwh[t])),
      row('Natural gas (homes and businesses)', fmtEnergy(gas), true),
      row('Residential', fmtEnergy(d.res_gas_mwh[t])),
      row('Commercial', fmtEnergy(d.com_gas_mwh[t])),
      row('Area', `${d.area_km2[t].toLocaleString('en-US', { maximumFractionDigits: 1 })} km²`),
      row('Electricity per km²', `${fmtEnergy(elec / (d.area_km2[t] || 1))}/km²`),
    );
    const clear = el('button', 'link-button', 'Show whole area');
    clear.type = 'button';
    clear.addEventListener('click', () => update({ cell: null, county: null, tract: null }));
    info.replaceChildren(head, rows, ...(state.tract === t ? [clear] : []));
    const p = hexPaths.find((x) => x.tract === t)?.p;
    selectedOutline?.setAttribute('d', state.tract === t && p ? p.getAttribute('d')! : '');
  }
  const showSelected = () =>
    state.tract != null ? showTract(state.tract) : state.county ? showCounty(state.county) : showInfo(state.cell);

  /* ---------- Render ---------- */
  function render() {
    const r = regionById.get(state.region)!;
    for (const [id, b] of regionButtons) b.setAttribute('aria-pressed', String(id === r.id));
    for (const [id, b] of viewButtons) b.setAttribute('aria-pressed', String(id === state.view));
    q('[data-view]').hidden = r.id === CONTEXT_REGION;
    for (const [id, b] of energyButtons) b.setAttribute('aria-pressed', String(id === state.energy));
    for (const [id, b] of sectorButtons) {
      b.setAttribute('aria-pressed', String(id === state.sector));
      b.disabled = state.energy === 'gas' && id === 'ind';
      b.title = b.disabled ? 'Industrial natural gas is not in this dataset' : '';
    }
    q('[data-map-title]').textContent =
      `${ENERGY_LABEL[state.energy]} use, ${state.sector === 'all' ? 'all sectors' : SECTOR_LABEL[state.sector].toLowerCase()}`;
    q('[data-map-sub]').textContent = tractMode() ? `${data.meta.year} baseline, annual energy per km² in each census tract` : `${data.meta.year} baseline, annual total per ${countyMode() ? 'county' : 'hexagon'}`;
    q('[data-region-note]').textContent = tractMode()
      ? `${r.description} Tract values are shares of the hexagon model results, spread evenly within each hexagon, so they are smoother than the real pattern.`
      : r.description;
    q('[data-context-key]').hidden = r.id === CONTEXT_REGION;
    q('[data-tract-key]').hidden = !tractMode();
    q('[data-grid-key]').hidden = !(tractMode() && hex7);
    paint();
    showSelected();
  }

  function update(patch: Partial<State>, redraw = false) {
    Object.assign(state, patch);
    writeHash(state);
    if (redraw) drawMap();
    render();
  }

  drawMap();
  render();
}
