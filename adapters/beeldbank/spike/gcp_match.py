"""Spike: recover GCPs on the ORIGINAL scan by matching it against the warped GeoTIFF.

For each sampled Map:
  1. look up the Record's non-geotiff asset(s) (the original scan) via the Memorix media API;
  2. fetch warped + original via IIIF at a fixed width;
  3. SIFT + ratio test + RANSAC homography (original px -> warped px);
  4. measure how well homography / 2nd / 3rd-order polynomial explain the inliers (k-fold CV),
     which tells us what kind of warp the archive applied;
  5. map warped px -> lon/lat with the 4 corner GCPs we already harvested, pick a spread of GCPs,
     map the mask back onto the original, and write a Georeference Annotation for the original;
  6. write a check image: original warped onto the warped canvas, checkerboarded with the warped.

Run:  uv run --with opencv-python-headless --with numpy python adapters/beeldbank/spike/gcp_match.py [N]
"""
import json, random, sys, urllib.request, math
from pathlib import Path

import cv2
import numpy as np

ROOT = Path("/Users/lieuwejongsma/projects/GroningenMaps")
PUB = ROOT / "explorer/public"
OUT = ROOT / "adapters/beeldbank/out/spike"
CACHE = OUT / "img"
KEY = "fd45b590-346a-11e5-a2cb-0800200c9a66"
IIIF = "https://images.memorix.nl/gra/iiif"
W = 2400  # working width for both images
MIN_INLIERS = 25


def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "iiif-map-explorer-spike"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    return data if binary else json.loads(data)


def image(uuid, width=W):
    p = CACHE / f"{uuid}_{width}.jpg"
    if not p.exists():
        p.write_bytes(get(f"{IIIF}/{uuid}/full/{width},/0/default.jpg", binary=True))
    return cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)


def info(uuid):
    d = get(f"{IIIF}/{uuid}/info.json")
    return d["width"], d["height"]


def poly_terms(p, order):
    x, y = p[:, 0], p[:, 1]
    cols = [np.ones_like(x)]
    for o in range(1, order + 1):
        for i in range(o + 1):
            cols.append(x ** (o - i) * y ** i)
    return np.stack(cols, 1)


def cv_rmse(src, dst, kind, k=5):
    """k-fold cross-validated RMSE (in dst pixels) of a model src->dst."""
    n = len(src)
    idx = np.random.default_rng(0).permutation(n)
    errs = []
    for f in range(k):
        test = idx[f::k]
        train = np.setdiff1d(idx, test)
        if kind == "homography":
            H, _ = cv2.findHomography(src[train], dst[train], 0)
            pred = cv2.perspectiveTransform(src[test][None], H)[0]
        else:
            A = poly_terms(src[train], kind)
            coef, *_ = np.linalg.lstsq(A, dst[train], rcond=None)
            pred = poly_terms(src[test], kind) @ coef
        errs.append(np.linalg.norm(pred - dst[test], axis=1))
    e = np.concatenate(errs)
    return float(np.sqrt((e ** 2).mean()))


def spread(points, n=24):
    """Pick up to n points spread over a grid (one per cell, nearest to cell centre)."""
    g = int(math.ceil(math.sqrt(n)))
    lo, hi = points.min(0), points.max(0)
    cell = (hi - lo) / g + 1e-9
    best = {}
    for i, p in enumerate(points):
        c = tuple(((p - lo) // cell).astype(int).clip(0, g - 1))
        centre = lo + (np.array(c) + 0.5) * cell
        d = np.linalg.norm(p - centre)
        if c not in best or d < best[c][0]:
            best[c] = (d, i)
    return [i for _, i in best.values()]


def match(orig, warp):
    sift = cv2.SIFT_create(nfeatures=20000)
    k1, d1 = sift.detectAndCompute(orig, None)
    k2, d2 = sift.detectAndCompute(warp, None)
    if d1 is None or d2 is None or len(k1) < 10 or len(k2) < 10:
        return None
    m = cv2.FlannBasedMatcher({"algorithm": 1, "trees": 5}, {"checks": 64}).knnMatch(d1, d2, k=2)
    good = [a for a, b in (x for x in m if len(x) == 2) if a.distance < 0.75 * b.distance]
    if len(good) < 12:
        return None
    src = np.float32([k1[g.queryIdx].pt for g in good])
    dst = np.float32([k2[g.trainIdx].pt for g in good])
    # The archive's warp turns out to be affine (CV residuals ~1 px), so fit that: a homography
    # lets a handful of false matches pass as a degenerate, near-singular "solution".
    A, mask = cv2.estimateAffine2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=4.0, maxIters=5000)
    if A is None:
        return None
    inl = mask.ravel().astype(bool)
    if inl.sum() < MIN_INLIERS or np.linalg.det(A[:, :2]) <= 0:  # too few, or mirrored = false match
        return None
    H = np.vstack([A, [0, 0, 1]])
    return H, src[inl], dst[inl]


def main(n):
    CACHE.mkdir(parents=True, exist_ok=True)
    feats = json.load(open(PUB / "footprints.geojson"))["features"]
    random.seed(42)
    sample = random.sample(feats, n)
    rows = []
    for f in sample:
        pr = f["properties"]
        mid, rid = pr["id"], pr["recordId"]
        row = {"id": mid, "title": pr["title"][:60], "year": pr.get("dateStart"), "km2": pr.get("sizeKm2")}
        try:
            ann = json.load(open(PUB / pr["annotationUrl"]))
            src = ann["target"]["source"]
            ww, wh = src["width"], src["height"]
            media = get(f"https://webservices.memorix.nl/mediabank/media/{rid}?apiKey={KEY}")
            assets = media["media"][0]["asset"]
            cands = [a["uuid"] for a in assets if not a.get("isgeotiff")]
            row["n_orig"] = len(cands)
            if not cands:
                row["status"] = "no original asset"
                rows.append(row)
                continue
            warp = image(mid)
            sw = W / ww  # warped full-res -> working scale
            best = None
            for c in cands:
                r = match(image(c), warp)
                if r and (best is None or len(r[1]) > len(best[1][1])):
                    best = (c, r)
            if not best:
                # Fallback for strongly sheared warps (SIFT is not affine-invariant): pre-warp the
                # original with a rough affine that sends its sheet corners onto the warped mask
                # corners (try all 4 rotations), match again, and compose.
                poly = [list(map(int, p.split(","))) for p in
                        ann["target"]["selector"]["value"].split('points="')[1].split('"')[0].split()]
                if len(poly) == 4:
                    Q = np.float32(poly) * sw
                    for c in cands:
                        o = image(c)
                        h0, w0 = o.shape
                        P = np.float32([[0, 0], [w0, 0], [w0, h0], [0, h0]])
                        for k in range(4):
                            T = cv2.getAffineTransform(P[:3], np.roll(Q, -k, 0)[:3])
                            o2 = cv2.warpAffine(o, T, (warp.shape[1], warp.shape[0]))
                            r = match(o2, warp)
                            if r and (best is None or len(r[1]) > len(best[1][1])):
                                T3 = np.vstack([T, [0, 0, 1]])
                                src0 = cv2.transform(r[1][None], cv2.invertAffineTransform(T))[0]
                                best = (c, (r[0] @ T3, src0, r[2]))
                    row["prewarp"] = best is not None
            if not best:
                row["status"] = "no match"
                rows.append(row)
                continue
            ouuid, (H, s, d) = best
            ow, oh = info(ouuid)
            so = W / ow
            row["orig"] = ouuid
            row["inliers"] = int(len(s))

            # warped full-res px -> lon/lat: exact projective fit through the 4 harvested corners
            gcps = ann["body"]["features"]
            wpx = np.float32([g["properties"]["resourceCoords"] for g in gcps])
            geo = np.float64([g["geometry"]["coordinates"] for g in gcps])
            # warped canvas is north-up affine: least-squares affine through all harvested corners
            Ag, *_ = np.linalg.lstsq(np.c_[wpx, np.ones(len(wpx))], geo, rcond=None)
            to_geo = lambda q: np.c_[q, np.ones(len(q))] @ Ag
            lin = Ag[:2] * np.array([111320 * math.cos(math.radians(geo[0, 1])), 110570])
            m_per_wpx = math.sqrt(abs(np.linalg.det(lin)))
            m_per_work = m_per_wpx / sw
            row["m_per_px"] = round(m_per_work, 2)
            if len(s) >= 30:
                for kind, name in (("homography", "H"), (1, "aff"), (2, "p2"), (3, "p3")):
                    row[f"rmse_{name}_m"] = round(cv_rmse(s, d, kind) * m_per_work, 1)

            # GCPs on the original (full-res px) -> lon/lat
            pick = spread(s, 24)
            gc = []
            for i in pick:
                o_full = s[i] / so
                w_full = d[i] / sw
                lonlat = to_geo(w_full[None].astype(np.float64))[0]
                gc.append({"resource": [int(round(o_full[0])), int(round(o_full[1]))],
                           "geo": [float(lonlat[0]), float(lonlat[1])]})
            # mask: warped mask polygon -> original via inverse homography (working scale)
            poly = [list(map(int, p.split(","))) for p in
                    ann["target"]["selector"]["value"].split('points="')[1].split('"')[0].split()]
            Hinv = np.linalg.inv(H)
            mo = cv2.perspectiveTransform(np.float32(poly).reshape(-1, 1, 2) * sw, Hinv).reshape(-1, 2) / so
            mo = np.clip(mo, 0, [ow - 1, oh - 1]).round().astype(int).tolist()
            out_ann = {
                "type": "Annotation",
                "@context": ["http://iiif.io/api/extension/georef/1/context.json",
                             "http://iiif.io/api/presentation/3/context.json"],
                "motivation": "georeferencing",
                "target": {"type": "SpecificResource",
                           "source": {"id": f"{IIIF}/{ouuid}", "type": "ImageService2", "width": ow, "height": oh},
                           "selector": {"type": "SvgSelector",
                                        "value": f'<svg width="{ow}" height="{oh}"><polygon points="'
                                                 + " ".join(f"{x},{y}" for x, y in mo) + '" /></svg>'}},
                "body": {"type": "FeatureCollection", "transformation": {"type": "polynomial", "options": {"order": 1}},
                         "features": [{"type": "Feature", "properties": {"resourceCoords": g["resource"]},
                                       "geometry": {"type": "Point", "coordinates": g["geo"]}} for g in gc]},
            }
            (OUT / "annotations").mkdir(exist_ok=True)
            (OUT / "annotations" / f"{mid}.json").write_text(json.dumps(out_ann))

            # check image: original warped onto the warped canvas, checkerboard with the warped
            o = image(ouuid)
            ow2 = cv2.warpPerspective(o, H, (warp.shape[1], warp.shape[0]))
            yy, xx = np.indices(warp.shape)
            board = ((yy // 150 + xx // 150) % 2).astype(bool)
            chk = np.where(board, ow2, warp)
            (OUT / "check").mkdir(exist_ok=True)
            cv2.imwrite(str(OUT / "check" / f"{mid}.jpg"), chk, [cv2.IMWRITE_JPEG_QUALITY, 80])
            row["status"] = "ok"
        except Exception as e:  # spike: record and move on
            row["status"] = f"error: {e}"
        rows.append(row)
        print(json.dumps(row), flush=True)
    (OUT / "results.json").write_text(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main(int(sys.argv[1]) if len(sys.argv) > 1 else 20)
