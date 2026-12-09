"""Recover GCPs on the ORIGINAL scan by matching it against the warped GeoTIFF.

For each Map:
  1. look up the Record's non-geotiff asset(s) (the original scan) via the Memorix media API;
  2. fetch warped + original via IIIF at a fixed width;
  3. SIFT + ratio test + RANSAC affine (original px -> warped px); for strongly sheared warps,
     pre-warp the original with the mask corners first (SIFT is not affine-invariant);
  4. if a 2nd-order polynomial explains the matches clearly better (k-fold CV), re-select the
     inliers with that model and mark the annotation order 2 — the archive's warp is affine for
     ~90% of maps;
  5. fit the model on all inliers, sample GCPs from it on a grid inside the mask, map them to
     lon/lat with the corner GCPs we already harvested, map the mask back with the inverse model,
     and write a Georeference Annotation for the original.

Modes:
  sample N [--check]   the N-map spike sample (seed 42), optional checkerboard images
  all [--workers K]    every Map; resumable: appends to results.jsonl and skips Maps already
                       settled (ok / no match / no original); errors are retried on the next run.
                       Ends by writing summary.json.

Paths come from GM_ROOT (default: the laptop checkout), so the same file runs on the homelab.
Run:  uv run --with opencv-python-headless --with numpy python adapters/beeldbank/spike/gcp_match.py sample 20
"""
import json, math, os, random, sys, time, urllib.request
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(os.environ.get("GM_ROOT", "/Users/lieuwejongsma/projects/GroningenMaps"))
PUB = ROOT / "explorer/public"
OUT = Path(os.environ.get("GM_OUT", ROOT / "adapters/beeldbank/out/spike"))
KEY = "fd45b590-346a-11e5-a2cb-0800200c9a66"
IIIF = "https://images.memorix.nl/gra/iiif"
W = 2400  # working width for both images
MIN_INLIERS = 25
GRID = 5       # GCPs sampled from the fitted model on a GRID x GRID raster inside the mask
COV_P2 = 0.05  # min share of the sheet the matches must cover to allow order 2
COV_MIN = 0.02  # matches covering less of the sheet are a clump (stamp, repeated pattern): reject
SETTLED = ("ok", "no match", "no original asset")


def get(url, binary=False, tries=4):
    for t in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "iiif-map-explorer-gcp-recovery"})
            with urllib.request.urlopen(req, timeout=90) as r:
                data = r.read()
            return data if binary else json.loads(data)
        except Exception:
            if t == tries - 1:
                raise
            time.sleep(2 * 3 ** t)


def image(uuid, width=W):
    buf = np.frombuffer(get(f"{IIIF}/{uuid}/full/{width},/0/default.jpg", binary=True), np.uint8)
    im = cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)
    if im is None:
        raise ValueError(f"undecodable image {uuid}")
    return im


def info(uuid):
    d = get(f"{IIIF}/{uuid}/info.json")
    return d["width"], d["height"]


def poly_terms(p, order):
    x, y = p[:, 0].astype(np.float64), p[:, 1].astype(np.float64)
    cols = [np.ones_like(x)]
    for o in range(1, order + 1):
        for i in range(o + 1):
            cols.append(x ** (o - i) * y ** i)
    return np.stack(cols, 1)


def poly_fit(src, dst, order):
    coef, *_ = np.linalg.lstsq(poly_terms(src, order), dst, rcond=None)
    return coef


def cv_rmse(src, dst, order, k=5):
    """k-fold cross-validated RMSE (in dst pixels) of a polynomial model src->dst."""
    idx = np.random.default_rng(0).permutation(len(src))
    errs = []
    for f in range(k):
        test = idx[f::k]
        train = np.setdiff1d(idx, test)
        pred = poly_terms(src[test], order) @ poly_fit(src[train], dst[train], order)
        errs.append(np.linalg.norm(pred - dst[test], axis=1))
    e = np.concatenate(errs)
    return float(np.sqrt((e ** 2).mean()))


_sift = None


def match(orig, warp, thresh=4.0):
    """-> (H 3x3 affine, inlier src, inlier dst, all src, all dst) or None."""
    global _sift
    _sift = _sift or cv2.SIFT_create(nfeatures=20000)
    k1, d1 = _sift.detectAndCompute(orig, None)
    k2, d2 = _sift.detectAndCompute(warp, None)
    if d1 is None or d2 is None or len(k1) < 10 or len(k2) < 10:
        return None
    m = cv2.BFMatcher(cv2.NORM_L2).knnMatch(d1, d2, k=2)  # exact + deterministic (FLANN is randomized)
    good = [a for a, b in (x for x in m if len(x) == 2) if a.distance < 0.75 * b.distance]
    if len(good) < 12:
        return None
    src = np.float32([k1[g.queryIdx].pt for g in good])
    dst = np.float32([k2[g.trainIdx].pt for g in good])
    # Affine, not a homography: with few matches a homography lets a near-singular false
    # "solution" through. Mirrored (det <= 0) means a false match too.
    cv2.setRNGSeed(0)
    A, mask = cv2.estimateAffine2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=thresh, maxIters=5000)
    if A is None:
        return None
    inl = mask.ravel().astype(bool)
    if inl.sum() < MIN_INLIERS or np.linalg.det(A[:, :2]) <= 0:
        return None
    return np.vstack([A, [0, 0, 1]]), src[inl], dst[inl], src, dst


def crop_fallback(mid, poly, origs, sw):
    """Last resort for maps that fill only part of the warped canvas or are strongly bent: fetch
    the warped image cropped to the mask at full working width, pre-warp the original onto the
    mask's minimum-area rectangle (all 4 rotations; works for any mask shape), and match with a
    looser RANSAC threshold so the order-2 re-selection can pick up the bends.
    Returns the same shape as the main path, in warped *working* coordinates."""
    P_ = np.float32(poly)
    x0, y0 = P_.min(0).astype(int)
    x1, y1 = P_.max(0).astype(int)
    cw, ch = int(x1 - x0), int(y1 - y0)
    if cw < 50 or ch < 50:
        return None
    buf = get(f"{IIIF}/{mid}/{x0},{y0},{cw},{ch}/{W},/0/default.jpg", binary=True)
    warpc = cv2.imdecode(np.frombuffer(buf, np.uint8), cv2.IMREAD_GRAYSCALE)
    sc = warpc.shape[1] / cw  # warped full-res -> crop px
    Q = (cv2.boxPoints(cv2.minAreaRect(P_)) - [x0, y0]) * sc
    Q = np.float32(Q)
    S = np.array([[sw / sc, 0, sw * x0], [0, sw / sc, sw * y0], [0, 0, 1]])  # crop px -> working px
    to_work = lambda p: (p / sc + [x0, y0]).astype(np.float32) * sw
    best = None
    for c, o in origs.items():
        h0, w0 = o.shape
        P = np.float32([[0, 0], [w0, 0], [w0, h0], [0, h0]])
        tries = [(None, o)] + [(T, cv2.warpAffine(o, T, (warpc.shape[1], warpc.shape[0])))
                               for T in (cv2.getAffineTransform(P[:3], np.roll(Q, -k, 0)[:3]) for k in range(4))]
        for T, oi in tries:
            r = match(oi, warpc, thresh=12.0)
            if r and (best is None or len(r[1]) > len(best[1][1])):
                if T is None:
                    back, T3 = (lambda p: p), np.eye(3)
                else:
                    Ti = cv2.invertAffineTransform(T)
                    back, T3 = (lambda p, Ti=Ti: cv2.transform(p[None], Ti)[0]), np.vstack([T, [0, 0, 1]])
                best = (c, (S @ r[0] @ T3, back(r[1]), to_work(r[2]), back(r[3]), to_work(r[4])))
    return best


def coverage(H, s, poly, sw):
    """Share of the sheet (mask mapped onto the original) spanned by the inliers' convex hull."""
    m = cv2.perspectiveTransform(np.float32(poly).reshape(-1, 1, 2) * sw, np.linalg.inv(H)).reshape(-1, 2)
    return cv2.contourArea(cv2.convexHull(np.float32(s))) / max(cv2.contourArea(m), 1.0)


def mask_poly(ann):
    v = ann["target"]["selector"]["value"]
    return [list(map(int, p.split(","))) for p in v.split('points="')[1].split('"')[0].split()]


def process(props, check=False):
    mid, rid = props["id"], props["recordId"]
    row = {"id": mid, "title": props["title"][:60], "year": props.get("dateStart"), "km2": props.get("sizeKm2")}
    try:
        ann = json.load(open(PUB / props["annotationUrl"]))
        ww = ann["target"]["source"]["width"]
        media = get(f"https://webservices.memorix.nl/mediabank/media/{rid}?apiKey={KEY}")
        cands = [a["uuid"] for a in media["media"][0]["asset"] if not a.get("isgeotiff")]
        row["n_orig"] = len(cands)
        if not cands:
            row["status"] = "no original asset"
            return row
        warp = image(mid)
        sw = W / ww  # warped full-res -> working scale
        origs = {c: image(c) for c in cands}
        poly = mask_poly(ann)
        best = None
        for c, o in origs.items():
            r = match(o, warp)
            if r and coverage(r[0], r[1], poly, sw) >= COV_MIN and (best is None or len(r[1]) > len(best[1][1])):
                best = (c, r)
        if not best and len(poly) == 4:
            # Strongly sheared warp: pre-warp with a rough affine sending the sheet corners onto
            # the warped mask corners (all 4 rotations), match again, and compose.
            Q = np.float32(poly) * sw
            for c, o in origs.items():
                h0, w0 = o.shape
                P = np.float32([[0, 0], [w0, 0], [w0, h0], [0, h0]])
                for k in range(4):
                    T = cv2.getAffineTransform(P[:3], np.roll(Q, -k, 0)[:3])
                    r = match(cv2.warpAffine(o, T, (warp.shape[1], warp.shape[0])), warp)
                    if not r:
                        continue
                    Ti = cv2.invertAffineTransform(T)
                    back = lambda p: cv2.transform(p[None], Ti)[0]
                    cand = (r[0] @ np.vstack([T, [0, 0, 1]]), back(r[1]), r[2], back(r[3]), r[4])
                    if coverage(cand[0], cand[1], poly, sw) >= COV_MIN and (best is None or len(cand[1]) > len(best[1][1])):
                        best = (c, cand)
            row["prewarp"] = best is not None
        if not best:
            best = crop_fallback(mid, poly, origs, sw)
            if best and coverage(best[1][0], best[1][1], poly, sw) < COV_MIN:
                best = None
            row["crop"] = best is not None
        if not best:
            row["status"] = "no match"
            return row
        ouuid, (H, s, d, s_all, d_all) = best
        ow, oh = info(ouuid)
        so = W / ow
        row["orig"] = ouuid

        # Order: does a 2nd-order polynomial clearly beat affine? Re-select inliers with p2 from
        # all ratio-test matches (affine RANSAC drops the bent parts), then compare by CV.
        order = 1
        if len(s) >= 30:
            s2, d2 = s, d
            for _ in range(2):
                res = np.linalg.norm(poly_terms(s_all, 2) @ poly_fit(s2, d2, 2) - d_all, axis=1)
                keep = res < 3.0
                if keep.sum() < 30:
                    break
                s2, d2 = s_all[keep], d_all[keep]
            r1, r2 = cv_rmse(s2, d2, 1), cv_rmse(s2, d2, 2)
            row["cv_px"] = {"aff": round(r1, 2), "p2": round(r2, 2)}
            if r2 < 0.75 * r1 and len(s2) >= len(s):
                order, s, d = 2, s2, d2

        # How much of the sheet do the matches cover? A p2 fitted on a small cluster explodes
        # outside it, so it needs real coverage; affine extrapolates sanely.
        cov = coverage(H, s, poly, sw)
        row["coverage"] = round(float(cov), 3)
        if order == 2 and cov < COV_P2:
            order, s, d = 1, best[1][1], best[1][2]
            row["p2_dropped"] = True
        row["order"] = order
        row["inliers"] = int(len(s))

        # warped full-res px -> lon/lat: the warped canvas is north-up affine
        gcps = ann["body"]["features"]
        wpx = np.float64([g["properties"]["resourceCoords"] for g in gcps])
        geo = np.float64([g["geometry"]["coordinates"] for g in gcps])
        Ag, *_ = np.linalg.lstsq(np.c_[wpx, np.ones(len(wpx))], geo, rcond=None)
        lin = Ag[:2] * np.array([111320 * math.cos(math.radians(geo[0, 1])), 110570])
        row["m_per_px"] = round(math.sqrt(abs(np.linalg.det(lin))) / sw, 2)

        # Fit the model on ALL inliers (orig working px -> warped working px) and its inverse, then
        # sample the GCPs from it on a grid inside the mask. Taking GCPs straight from the matches
        # left clustered maps with 4-6 GCPs: too few for order 2 and poor extrapolation for affine.
        fwd = poly_fit(s, d, order)
        inv = poly_fit(d, s, order)
        mo_w = poly_terms(np.float64(poly) * sw, order) @ inv  # mask on the original, working px
        lo, hi = mo_w.min(0), mo_w.max(0)
        g = np.stack(np.meshgrid(np.linspace(0.04, 0.96, GRID), np.linspace(0.04, 0.96, GRID)), -1).reshape(-1, 2)
        pts = lo + g * (hi - lo)
        cnt = mo_w.astype(np.float32).reshape(-1, 1, 2)
        inside = np.array([cv2.pointPolygonTest(cnt, (float(x), float(y)), False) >= 0 for x, y in pts])
        if inside.sum() >= 9:
            pts = pts[inside]
        lonlat = np.c_[poly_terms(pts, order) @ fwd / sw, np.ones(len(pts))] @ Ag
        gc = [([int(round(x / so)), int(round(y / so))], [float(a), float(b)])
              for (x, y), (a, b) in zip(pts, lonlat)]
        row["gcps"] = len(gc)
        mo = np.clip(mo_w / so, 0, [ow - 1, oh - 1]).round().astype(int).tolist()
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
            "body": {"type": "FeatureCollection",
                     "transformation": {"type": "polynomial", "options": {"order": order}},
                     "features": [{"type": "Feature", "properties": {"resourceCoords": rc},
                                   "geometry": {"type": "Point", "coordinates": g}} for rc, g in gc]},
        }
        (OUT / "annotations" / f"{mid}.json").write_text(json.dumps(out_ann))

        if check:
            ow2 = cv2.warpPerspective(origs[ouuid], H, (warp.shape[1], warp.shape[0]))
            yy, xx = np.indices(warp.shape)
            chk = np.where(((yy // 150 + xx // 150) % 2).astype(bool), ow2, warp)
            cv2.imwrite(str(OUT / "check" / f"{mid}.jpg"), chk, [cv2.IMWRITE_JPEG_QUALITY, 80])
        row["status"] = "ok"
    except Exception as e:  # record and move on; retried on the next run
        row["status"] = f"error: {type(e).__name__}: {e}"[:300]
    return row


def summarize(rows):
    from collections import Counter
    ok = [r for r in rows if r["status"] == "ok"]
    s = {
        "maps": len(rows),
        "status": dict(Counter(r["status"] if not r["status"].startswith("error") else "error" for r in rows)),
        "order": dict(Counter(str(r.get("order")) for r in ok)),
        "prewarp": sum(1 for r in ok if r.get("prewarp")),
        "inliers_min": min((r["inliers"] for r in ok), default=None),
        "cv_aff_px_median": float(np.median([r["cv_px"]["aff"] for r in ok if "cv_px" in r])) if ok else None,
        "low_inliers_lt40": [r["id"] for r in ok if r["inliers"] < 40],
    }
    (OUT / "summary.json").write_text(json.dumps(s, indent=1))
    print(json.dumps({k: v for k, v in s.items() if k != "low_inliers_lt40"}), flush=True)


def load_results(path):
    last = {}
    if path.exists():
        for line in path.read_text().splitlines():
            if line.strip():
                r = json.loads(line)
                last[r["id"]] = r
    return last


def main():
    (OUT / "annotations").mkdir(parents=True, exist_ok=True)
    feats = [f["properties"] for f in json.load(open(PUB / "footprints.geojson"))["features"]]
    args = sys.argv[1:] or ["sample", "20"]
    if args[0] == "sample":
        random.seed(42)
        check = "--check" in args
        if check:
            (OUT / "check").mkdir(exist_ok=True)
        rows = [process(p, check) for p in random.sample(feats, int(args[1]))]
        for r in rows:
            print(json.dumps(r), flush=True)
        (OUT / "results.json").write_text(json.dumps(rows, indent=1))
        summarize(rows)
        return

    workers = int(args[args.index("--workers") + 1]) if "--workers" in args else 12
    path = OUT / "results.jsonl"
    done = {i for i, r in load_results(path).items() if r["status"] in SETTLED}
    todo = [p for p in feats if p["id"] not in done]
    print(f"{len(feats)} maps, {len(done)} settled, {len(todo)} to do, {workers} workers", flush=True)
    t0, n = time.time(), 0
    with open(path, "a") as out, ProcessPoolExecutor(workers) as pool:
        for fut in as_completed([pool.submit(process, p) for p in todo]):
            r = fut.result()
            out.write(json.dumps(r) + "\n")
            out.flush()
            n += 1
            if n % 100 == 0 or n == len(todo):
                rate = n / (time.time() - t0)
                print(f"{n}/{len(todo)}  {rate:.2f} maps/s  eta {(len(todo) - n) / rate / 60:.0f} min", flush=True)
    summarize(list(load_results(path).values()))


if __name__ == "__main__":
    main()
