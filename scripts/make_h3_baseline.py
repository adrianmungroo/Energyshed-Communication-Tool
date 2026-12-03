"""Build public/datasets/baseline-<year>.json for the baseline hexagon map.

Reads the AGEM export's cells.csv (annual MWh per H3 res-6 cell) and writes one
compact JSON with each cell's hexagon outline, annual values and the map areas it
falls in. Only cells.csv is used; the hourly parquet files are not needed.

    pip install h3 shapely
    python scripts/make_h3_baseline.py            # 2025
    python scripts/make_h3_baseline.py --year 2022

A cell belongs to an area when its centre lies inside it: ARC 11 = the 11 ARC
county outlines, Georgia Power / Southern Company = the HIFLD outlines in
scripts/input/. Cells are not split at boundaries.
"""

import argparse
import csv
import json
from pathlib import Path

import h3
from shapely.geometry import Point, shape
from shapely.ops import unary_union
from shapely.prepared import prep

ROOT = Path(__file__).resolve().parent.parent
EXPORTS = ROOT / "scripts" / "input" / "exports" / "h3_hourly"
FIELDS = ["res_elec_mwh", "com_elec_mwh", "ind_elec_mwh", "res_gas_mwh", "com_gas_mwh"]


def outline(path: Path):
    g = json.loads(path.read_text(encoding="utf-8"))
    return prep(unary_union([shape(f["geometry"]).buffer(0) for f in g["features"]]))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=2025)
    year = ap.parse_args().year
    src = EXPORTS / f"observed_{year}"
    manifest = json.loads((src / "manifest.json").read_text(encoding="utf-8"))

    regions = json.loads((ROOT / "public" / "datasets" / "regions.json").read_text(encoding="utf-8"))["regions"]
    arc_fips = set(next(r for r in regions if r["id"] == "arc")["counties"])
    counties = json.loads((ROOT / "public" / "datasets" / "counties.geojson").read_text(encoding="utf-8"))
    areas = {
        "arc": prep(unary_union([shape(f["geometry"]).buffer(0) for f in counties["features"]
                                 if f["properties"]["fips"] in arc_fips])),
        "gpc": outline(ROOT / "scripts" / "input" / "georgia-power.geojson"),
        "soco": outline(ROOT / "scripts" / "input" / "soco.geojson"),
    }
    bits = {"arc": 1, "gpc": 2, "soco": 4}

    out = {"id": [], "ring": [], "area": [], "peak": [], **{f: [] for f in FIELDS}}
    with open(src / "cells.csv", newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            cid = row["h3_id"]
            lat, lon = h3.cell_to_latlng(cid)
            pt = Point(lon, lat)
            ring = []
            for la, lo in h3.cell_to_boundary(cid):
                ring += [round(lo, 3), round(la, 3)]
            out["id"].append(cid)
            out["ring"].append(ring)
            out["area"].append(sum(b for k, b in bits.items() if areas[k].contains(pt)))
            out["peak"].append(round(float(row["elec_peak_mw"]), 2))
            for f in FIELDS:
                out[f].append(round(float(row[f])))

    # Check the cell totals against the balancing-authority totals in the manifest.
    for f in FIELDS:
        want = manifest["ba_totals_mwh"][f.replace("_mwh", "_mw")]
        got = sum(out[f])
        if abs(got / want - 1) > 1e-4:
            raise SystemExit(f"{f}: cells sum to {got:,.0f} MWh, manifest says {want:,.0f}")

    counts = {k: sum(1 for a in out["area"] if a & b) for k, b in bits.items()}
    data = {
        "meta": {
            "year": year,
            "product": manifest.get("product"),
            "scenario": manifest.get("scenario_id"),
            "resolution": 6,
            "cells": len(out["id"]),
            "units": "Annual MWh. Gas is site fuel input. Peak is each cell's own highest hour (MW).",
            "notIncluded": manifest.get("not_included"),
            "areaCells": counts,
        },
        "cells": out,
    }
    dest = ROOT / "public" / "datasets" / f"baseline-{year}.json"
    dest.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {dest.relative_to(ROOT)}: {len(out['id'])} cells, by area {counts}")


if __name__ == "__main__":
    main()
