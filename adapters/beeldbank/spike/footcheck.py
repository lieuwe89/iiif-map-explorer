"""Check recovered annotations against the old warped footprints.

Usage: uv run --with numpy --with opencv-python-headless python adapters/beeldbank/spike/footcheck.py <annotations-dir>
"""
# For every new annotation: fit its own GCPs (its order), push the new mask through it, and
# compare with the old (warped) footprint: mean distance of new mask vertices to the old
# footprint outline, relative to the old footprint's diagonal.
import json, math, sys
from pathlib import Path
import numpy as np
NEW = Path(sys.argv[1])  # dir with the new annotations
OLD = Path("/Users/lieuwejongsma/projects/GroningenMaps/explorer/public/annotations")
sys.path.insert(0, "/Users/lieuwejongsma/projects/GroningenMaps/adapters/beeldbank/spike")
from gcp_match import poly_terms, mask_poly
def seg_dist(p, a, b):
    ab = b - a; t = np.clip(((p - a) @ ab) / (ab @ ab + 1e-12), 0, 1); return np.linalg.norm(p - (a + t * ab))
out = {}
for f in NEW.glob("*.json"):
    n = json.load(open(f)); o = json.load(open(OLD / f.name))
    lat0 = o["body"]["features"][0]["geometry"]["coordinates"][1]
    k = np.array([111320 * math.cos(math.radians(lat0)), 110570])
    rc = np.float64([g["properties"]["resourceCoords"] for g in n["body"]["features"]])
    geo = np.float64([g["geometry"]["coordinates"] for g in n["body"]["features"]]) * k
    order = n["body"]["transformation"]["options"]["order"]
    coef, *_ = np.linalg.lstsq(poly_terms(rc, order), geo, rcond=None)
    res = np.linalg.norm(poly_terms(rc, order) @ coef - geo, axis=1)
    m = poly_terms(np.float64(mask_poly(n)), order) @ coef
    # old footprint: old mask through old (affine) GCPs
    orc = np.float64([g["properties"]["resourceCoords"] for g in o["body"]["features"]])
    ogeo = np.float64([g["geometry"]["coordinates"] for g in o["body"]["features"]]) * k
    oc, *_ = np.linalg.lstsq(poly_terms(orc, 1), ogeo, rcond=None)
    fp = poly_terms(np.float64(mask_poly(o)), 1) @ oc
    diag = np.linalg.norm(fp.max(0) - fp.min(0))
    d = [min(seg_dist(p, fp[i], fp[(i + 1) % len(fp)]) for i in range(len(fp))) for p in m]
    out[f.stem] = {"rel": float(np.mean(d) / diag), "gcp_res_m": float(res.max()), "n": len(rc), "diag_m": float(diag)}
json.dump(out, open(NEW.parent / "footcheck.json", "w"))
rel = np.array([v["rel"] for v in out.values()])
print(len(out), "rel mask deviation pct  p50 %.2f p90 %.2f p99 %.2f max %.1f" % tuple(np.percentile(rel, [50, 90, 99, 100]) * 100))
for t in (0.02, 0.05, 0.1): print(f">{t:.0%}:", int((rel > t).sum()))
print("n<6 gcps:", sum(v["n"] < 6 for v in out.values()))
