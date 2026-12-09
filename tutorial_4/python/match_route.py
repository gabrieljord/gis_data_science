"""Match the video's visual-odometry trajectory onto the street centerlines.

    py python/match_route.py                      # uses/creates data/odometry.npz, learned scorer
    py python/match_route.py --mode gauss         # classical baseline instead
    py python/match_route.py --frames 6000        # only the first 6000 frames

Outputs (in data/): matched_route.geojson (WGS84 LineString + per-bin properties),
matched_route.csv (per-bin matched position, heading, street, distance) and matched_route.png.
"""
import argparse
import csv
import json
import time
from pathlib import Path

import cv2
import numpy as np

import centerlines as cl
import mapmatch as mm
import roadgraph as rg
from train_matcher import MODEL_PATH, VIDEO, build_graph

DATA = VIDEO.parent
ODO_CACHE = DATA / "odometry.npz"
SKIP_M = 25.0            # ignore the first metres: pulling out of the driveway is not on any centerline
STOP_STEP = 0.03         # m/frame below which the car counts as stopped


def compute_odometry(n_frames, path=ODO_CACHE):
    """Run the visual odometry (main.EgoMotion) over the video and cache yaw / step per frame."""
    import main                                   # local import: pulls in the whole GUI module
    vid = cv2.VideoCapture(str(VIDEO))
    fps = vid.get(cv2.CAP_PROP_FPS)
    ego = main.EgoMotion(fps)
    yaw, step = [], []
    t = time.time()
    for i in range(n_frames):
        ok, frame = vid.read()
        if not ok:
            break
        img = cv2.resize(frame, (main.W, main.H), interpolation=cv2.INTER_AREA)
        ego.update(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY))
        yaw.append(ego.yaw)
        step.append(ego.step)
        if i % 1000 == 0:
            print(f"  odometry frame {i}  ({time.time() - t:.0f}s)", flush=True)
    np.savez(path, yaw=yaw, step=step, fps=fps)
    return np.array(yaw), np.array(step), fps


def odometry_bins(yaw, step, fps, skip_m=SKIP_M, bin_m=mm.BIN_M):
    """Per-frame odometry -> per-bin (heading change, dwell seconds, speed) over odometric distance."""
    cum = np.cumsum(step)
    heading = np.cumsum(yaw)
    n_bins = int((cum[-1] - skip_m) / bin_m)
    edges = np.searchsorted(cum, skip_m + bin_m * np.arange(n_bins + 1))
    dH = np.diff(heading[np.minimum(edges, len(heading) - 1)])
    stopped = (step < STOP_STEP).astype(float)
    dwell = np.array([stopped[a:b].sum() / fps for a, b in zip(edges[:-1], edges[1:])])
    secs = np.maximum(np.diff(edges) / fps, 1e-3)
    speed = bin_m / secs
    return dH, dwell, speed, edges


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="hybrid", choices=["gauss", "learned", "hybrid"])
    ap.add_argument("--frames", type=int, default=0, help="limit to the first N frames (0 = all cached)")
    ap.add_argument("--recompute", action="store_true", help="rerun the visual odometry")
    ap.add_argument("--beam", type=int, default=1500)
    ap.add_argument("--out", default="matched_route")
    args = ap.parse_args()

    if ODO_CACHE.exists() and not args.recompute:
        d = np.load(ODO_CACHE)
        yaw, step, fps = d["yaw"], d["step"], float(d["fps"])
        print(f"odometry cache: {len(yaw)} frames")
    else:
        yaw, step, fps = compute_odometry(args.frames or 100000)
    if args.frames:
        yaw, step = yaw[:args.frames], step[:args.frames]

    g, cmap = build_graph()
    scorer = mm.load_scorer(MODEL_PATH) if args.mode != "gauss" else None
    dH, dwell, speed, edges = odometry_bins(yaw, step, fps)
    print(f"{len(dH)} bins of {mm.BIN_M:.0f} m ({len(dH) * mm.BIN_M:.0f} m odometric distance); "
          f"matching with mode={args.mode}")
    t = time.time()
    out = mm.BeamMatcher(g, scorer, beam=args.beam).match(dH, dwell, speed, cmap.origin, 60.0, args.mode)
    print(f"matched in {time.time() - t:.0f}s | distance scale {out['k']:.2f} | confidence gap {out['runner_up_gap']:.1f}")

    # --- is the match even consistent with the odometry? ------------------------------------
    de, pos = out["de"], out["pos"]
    bearing = g.bearing(de, out["s"])
    pred_dH = np.concatenate([[0.0], rg.wrap(np.diff(bearing))])
    resid = np.convolve(dH - pred_dH, np.ones(6), "valid")           # heading error over 30 m windows
    rms = float(np.sqrt(np.mean(resid ** 2)))
    changes = int(np.sum(np.diff(de) != 0))
    looping = changes > 10 and len(set(de.tolist())) < 0.5 * changes      # same few edges, again and again
    warnings = []
    if rms > 0.15:
        warnings.append(f"heading residual {np.degrees(rms):.0f} deg rms over 30 m windows (> 9 deg)")
    if out["k"] <= mm.BeamMatcher(g).ks.min() + 1e-9 or out["k"] >= mm.BeamMatcher(g).ks.max() - 1e-9:
        warnings.append(f"distance scale {out['k']:.2f} is at the edge of the search range")
    if looping:
        warnings.append("the path re-uses the same few edges many times (looping on a closed street)")
    for w in warnings:
        print(f"WARNING: {w}")
    if warnings:
        print("WARNING: match is NOT consistent with the odometry - do not trust positions beyond the "
              "first few hundred metres.")

    # --- per-bin results ------------------------------------------------------------------
    heading = np.degrees(g.bearing(de, out["s"])) % 360
    along = np.cumsum(np.full(len(de), mm.BIN_M * out["k"])) + SKIP_M
    street = [g.names[e // 2] for e in de]
    limit = g.limit[de] / rg.MPH
    lon, lat = cl.xy_to_lonlat(pos[:, 0], pos[:, 1])

    print("\nRoute (street, matched metres):")
    start = 0
    for i in range(1, len(street) + 1):
        if i == len(street) or street[i] != street[start]:
            print(f"  {street[start]:28s} {along[start]:7.0f} -> {along[i - 1]:7.0f} m   limit {limit[start]:.0f} mph")
            start = i

    # stops vs junctions: does the car stop where the matched path crosses an intersection?
    stops = np.nonzero(dwell > 1.5)[0]
    into_junction = np.nonzero(g.in_junction[g.dend])[0]               # directed edges ending at one
    jx = g.pos[g.off[into_junction] + g.ns[into_junction] - 1]         # ...and where they end
    if len(stops) and len(jx):
        from scipy.spatial import cKDTree
        d_j = cKDTree(jx).query(pos[stops])[0]
        print(f"\nStops (> 1.5 s): {len(stops)}; within 15 m of an intersection on the matched path: "
              f"{np.mean(d_j < 15) * 100:.0f}%")
        for b, dj in list(zip(stops, d_j))[:12]:
            fr = int(edges[b])
            print(f"  frame {fr:6d}  dwell {dwell[b]:4.1f}s  {street[b]:24s} {dj:5.0f} m from nearest junction")

    # --- write outputs ----------------------------------------------------------------------
    coords = [[round(float(a), 7), round(float(b), 7)] for a, b in zip(lon, lat)]
    feature = {"type": "Feature", "geometry": {"type": "LineString", "coordinates": coords},
               "properties": {"name": "Map-matched route", "mode": args.mode, "distance_scale": out["k"],
                              "matched_distance_m": float(along[-1]), "confidence_gap": out["runner_up_gap"]}}
    (DATA / f"{args.out}.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": [feature]}))
    with open(DATA / f"{args.out}.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["bin", "frame", "matched_m", "lon", "lat", "heading_deg", "street", "limit_mph", "dwell_s"])
        for i in range(len(de)):
            w.writerow([i, int(edges[i + 1]), round(along[i], 1), round(lon[i], 7), round(lat[i], 7),
                        round(heading[i], 1), street[i], round(limit[i]), round(dwell[i], 1)])
    plot(cmap, g, pos, stops, DATA / f"{args.out}.png", args.mode)
    print(f"\nwrote {DATA / args.out}.geojson / .csv / .png")


def plot(cmap, g, pos, stops, path, mode):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(11, 11))
    for xy in cmap.coords:
        ax.plot(xy[:, 0], xy[:, 1], color="#c8c8c8", lw=0.8)
    ax.plot(pos[:, 0], pos[:, 1], color="#d62728", lw=2.5, label=f"matched route ({mode})")
    if len(stops):
        ax.plot(pos[stops, 0], pos[stops, 1], "o", color="#1f77b4", ms=5, label="stops > 1.5 s")
    ax.plot(*cmap.origin, "k*", ms=14, label="video GPS start")
    c = pos.mean(0)
    span = max(np.ptp(pos[:, 0]), np.ptp(pos[:, 1]), 300) / 2 + 150
    ax.set_xlim(c[0] - span, c[0] + span)
    ax.set_ylim(c[1] - span, c[1] + span)
    ax.set_aspect("equal")
    ax.legend(loc="upper left")
    ax.set_title("Visual-odometry route matched to street centerlines")
    fig.savefig(path, dpi=70)


if __name__ == "__main__":
    main()
