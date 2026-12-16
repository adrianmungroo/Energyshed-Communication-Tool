"""Rebuild public/datasets/tracts-arc.geojson with shared borders kept together.

make-regions.mjs simplifies each tract on its own, so two neighbours simplify the
same border differently. That leaves thin gaps and overlaps that show when you zoom in.
This script simplifies all ARC 11 tracts as one coverage, so a shared border is
simplified once and stays shared. Feature order is kept, because
tracts-arc-<year>.json is indexed by it.

    pip install shapely        # 2.1 or newer
    python scripts/make_tracts_arc.py
"""

import json
from pathlib import Path

import shapely
from shapely.geometry import mapping, shape

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "public" / "datasets"
SRC = ROOT / "scripts" / "input" / "georgia_census_tracts.geojson"
TOL = 0.0003  # degrees, about 30 m


def main() -> None:
    order = [str(f["properties"]["geoid"]) for f in json.loads((DATA / "tracts-arc.geojson").read_text(encoding="utf-8"))["features"]]
    src = {str(f["properties"]["GEOID"]): f for f in json.loads(SRC.read_text(encoding="utf-8"))["features"]}
    geoms = [shape(src[g]["geometry"]) for g in order]
    simple = shapely.coverage_simplify(geoms, TOL)

    def rnd(c):
        return [rnd(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], 5), round(c[1], 5)]

    feats = []
    for g, geom in zip(order, simple):
        m = mapping(geom)
        feats.append({"type": "Feature", "properties": {"geoid": g}, "geometry": {"type": m["type"], "coordinates": rnd(m["coordinates"])}})
    out = DATA / "tracts-arc.geojson"
    out.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")), encoding="utf-8")
    verts = sum(len(json.dumps(f["geometry"]["coordinates"]).split("],")) for f in feats)
    print(f"{len(feats)} tracts -> {out.name} ({out.stat().st_size/1e3:.0f} kB)")


if __name__ == "__main__":
    main()
