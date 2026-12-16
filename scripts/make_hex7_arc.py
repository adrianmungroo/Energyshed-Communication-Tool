"""Build public/datasets/hex7-arc.json: the H3 resolution-7 hexagons (about 5 km2) over ARC 11.

    pip install shapely
    python scripts/make_hex7_arc.py path/to/georgia_hex_7.geojson

Keeps each hexagon whose centre lies inside the 11 ARC county outlines. The file has
outlines only; there are no energy values at this resolution yet.
"""

import json
import sys
from pathlib import Path

from shapely.geometry import Point, shape
from shapely.ops import unary_union
from shapely.prepared import prep

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "public" / "datasets"


def main() -> None:
    src = Path(sys.argv[1])
    regions = json.loads((DATA / "regions.json").read_text(encoding="utf-8"))["regions"]
    arc = next(r for r in regions if r["id"] == "arc")["counties"]
    counties = json.loads((DATA / "counties.geojson").read_text(encoding="utf-8"))
    outline = prep(
        unary_union([shape(f["geometry"]).buffer(0) for f in counties["features"] if str(f["properties"]["fips"]) in arc])
    )

    hexes = json.loads(src.read_text(encoding="utf-8"))["features"]
    ids, rings = [], []
    for f in hexes:
        ring = f["geometry"]["coordinates"][0][:-1]  # drop the closing vertex
        cx = sum(p[0] for p in ring) / len(ring)
        cy = sum(p[1] for p in ring) / len(ring)
        if outline.contains(Point(cx, cy)):
            ids.append(f["properties"]["h3_index"])
            rings.append([round(v, 3) for p in ring for v in p])

    out = DATA / "hex7-arc.json"
    out.write_text(
        json.dumps(
            {"meta": {"resolution": 7, "cells": len(ids), "note": "Outlines only, cells whose centre is inside ARC 11."}, "id": ids, "ring": rings},
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    print(f"{len(ids)} of {len(hexes)} hexagons -> {out.name} ({out.stat().st_size/1e3:.0f} kB)")


if __name__ == "__main__":
    main()
