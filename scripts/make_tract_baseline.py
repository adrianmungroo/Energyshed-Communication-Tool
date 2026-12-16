"""Build public/datasets/tracts-arc-<year>.json: baseline energy per ARC census tract.

The AGEM export is on H3 res-6 hexagons (about 36 km2). A tract gets the share of
each hexagon that it overlaps, assuming energy is spread evenly inside a hexagon
(area-weighted interpolation). Tracts are therefore smoother than the true
distribution; finer data would replace this step, not the map.

    pip install shapely
    python scripts/make_tract_baseline.py            # 2025

Inputs : public/datasets/baseline-<year>.json, public/datasets/tracts-arc.geojson
Output : public/datasets/tracts-arc-<year>.json, rows in the same order as the
         features in tracts-arc.geojson.
"""

import argparse
import json
import math
from pathlib import Path

from shapely.geometry import Polygon, shape
from shapely.strtree import STRtree

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "public" / "datasets"
FIELDS = ["res_elec_mwh", "com_elec_mwh", "ind_elec_mwh", "res_gas_mwh", "com_gas_mwh"]
KM_PER_DEG = 111.195


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=2025)
    year = ap.parse_args().year

    base = json.loads((DATA / f"baseline-{year}.json").read_text(encoding="utf-8"))
    tr = json.loads((DATA / "tracts-arc.geojson").read_text(encoding="utf-8"))
    tracts = [shape(f["geometry"]).buffer(0) for f in tr["features"]]
    geoids = [str(f["properties"]["geoid"]) for f in tr["features"]]
    tree = STRtree(tracts)

    c = base["cells"]
    out = {f: [0.0] * len(tracts) for f in FIELDS}
    for i, ring in enumerate(c["ring"]):
        hexa = Polygon(list(zip(ring[0::2], ring[1::2]))).buffer(0)
        hits = tree.query(hexa)
        if len(hits) == 0:
            continue
        for j in hits:
            share = hexa.intersection(tracts[j]).area / hexa.area
            if share <= 0:
                continue
            for f in FIELDS:
                out[f][j] += c[f][i] * share

    area_km2 = []
    for g in tracts:
        lat = g.centroid.y
        area_km2.append(g.area * KM_PER_DEG**2 * math.cos(math.radians(lat)))

    result = {
        "meta": {
            "year": year,
            "method": "Area-weighted share of each H3 resolution-6 hexagon; energy assumed even inside a hexagon.",
            "units": "Annual MWh per tract; area in km2.",
        },
        "geoid": geoids,
        "area_km2": [round(a, 3) for a in area_km2],
        **{f: [round(v, 1) for v in out[f]] for f in FIELDS},
    }
    path = DATA / f"tracts-arc-{year}.json"
    path.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")

    arc_cells = [i for i, a in enumerate(c["area"]) if a & 1]
    print(f"{len(tracts)} tracts -> {path.name} ({path.stat().st_size/1e3:.0f} kB)")
    for f in FIELDS[:1] + FIELDS[3:4]:
        print(f"{f}: tracts {sum(out[f])/1e6:.2f} TWh vs ARC-centre hexagons {sum(c[f][i] for i in arc_cells)/1e6:.2f} TWh")
    print(f"total tract area {sum(area_km2):.0f} km2; zero-energy tracts: {sum(1 for v in out['res_elec_mwh'] if v == 0)}")


if __name__ == "__main__":
    main()
