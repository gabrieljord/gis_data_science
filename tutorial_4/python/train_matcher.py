"""Train the learned map-matching scorer on simulated drives and compare it with the baseline.

    py python/train_matcher.py                 # default: 8000 drives, ~3 min on a 20-core machine
    py python/train_matcher.py --drives 2000   # quicker

Training data is entirely synthetic (the video has no ground-truth route): random drives on the
street graph, with odometry noise modelled on the drift measured on the real video. Reported
accuracies are on *simulated* held-out drives; see match_route.py for the real-video run.
"""
import argparse
import time
from pathlib import Path

import numpy as np
import torch
from joblib import Parallel, delayed
from torch import nn

import centerlines as cl
import mapmatch as mm
import roadgraph as rg

ROOT = Path(__file__).resolve().parent.parent
VIDEO = ROOT / "data" / "test.mp4"
MODEL_PATH = ROOT / "models" / "window_scorer.pt"


def build_graph(radius_m=4000.0):
    lat, lon = cl.read_video_gps(VIDEO)
    cmap = cl.CenterlineMap(lat, lon, radius_m=radius_m)
    return rg.RoadGraph(cmap), cmap


def auc(scores, labels):
    order = np.argsort(scores)
    ranks = np.empty(len(scores))
    ranks[order] = np.arange(1, len(scores) + 1)
    pos = labels > 0.5
    return (ranks[pos].sum() - pos.sum() * (pos.sum() + 1) / 2) / (pos.sum() * (~pos).sum())


def make_data(g, n_drives, seed0, n_jobs):
    per = max(1, n_drives // n_jobs)
    parts = Parallel(n_jobs=n_jobs)(delayed(mm.generate_training_set)(g, seed0 + j, per) for j in range(n_jobs))
    return np.concatenate([p[0] for p in parts]), np.concatenate([p[1] for p in parts])


def train(X, Y, Xv, Yv, epochs=14, lr=2e-3, batch=1024, seed=0):
    torch.manual_seed(seed)
    model = mm.WindowScorer()
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=epochs * (len(X) // batch + 1))
    loss_fn = nn.BCEWithLogitsLoss()
    Xt, Yt = torch.from_numpy(X), torch.from_numpy(Y)
    Xvt = torch.from_numpy(Xv)
    for ep in range(epochs):
        model.train()
        perm = torch.randperm(len(Xt))
        total = 0.0
        for i in range(0, len(Xt), batch):
            idx = perm[i:i + batch]
            opt.zero_grad()
            loss = loss_fn(model(Xt[idx]), Yt[idx])
            loss.backward()
            opt.step()
            sched.step()
            total += loss.item() * len(idx)
        model.eval()
        with torch.no_grad():
            v = model(Xvt).numpy()
        vloss = float(np.mean(np.logaddexp(0, -v) * Yv + np.logaddexp(0, v) * (1 - Yv)))
        print(f"  epoch {ep + 1:2d}  train loss {total / len(Xt):.4f}  val loss {vloss:.4f}  "
              f"val acc {np.mean((v > 0) == (Yv > 0.5)) * 100:.1f}%  val AUC {auc(v, Yv):.4f}", flush=True)
    return model


def evaluate(g, matcher, mode, n=60, seed=777, length=700.0):
    """Match simulated drives from a noisy start point; report position error vs ground truth."""
    rng = np.random.default_rng(seed)
    rows = []
    while len(rows) < n:
        d = rg.simulate_drive(g, rng, length)
        if d is None:
            continue
        m_bins, em = len(d["dH_obs"]), d["bin_edges_m"]
        truth = g.position(d["de_at"][em[:m_bins + 1]], d["s_at"][em[:m_bins + 1]])
        start = truth[0] + rng.normal(0, 6, 2)
        out = matcher.match(d["dH_obs"], d["dwell"], d["speed"], start, 40.0, mode)
        err = np.hypot(*(out["pos"] - truth[1:]).T)
        # oracle dead reckoning: true start heading and true distance scale
        H = g.bearing(d["de_at"][0], d["s_at"][0]) + np.cumsum(d["dH_obs"])
        dr = truth[0] + np.cumsum(mm.BIN_M * d["k"] * np.stack([np.sin(H), np.cos(H)], 1), axis=0)
        dr_err = np.hypot(*(dr - truth[1:]).T)
        rows.append((err[-1], err.mean(), dr_err[-1], out["k"] / d["k"]))
    r = np.array(rows)
    print(f"[{mode:7s}] {n} drives: end error median {np.median(r[:, 0]):5.1f} m, mean {r[:, 0].mean():5.1f} m, "
          f"within 25 m {np.mean(r[:, 0] < 25) * 100:3.0f}%, mean-over-drive {r[:, 1].mean():5.1f} m | "
          f"oracle dead-reckoning end error median {np.median(r[:, 2]):5.1f} m | scale ratio {np.median(r[:, 3]):.2f}")
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--drives", type=int, default=8000)
    ap.add_argument("--jobs", type=int, default=20)
    ap.add_argument("--epochs", type=int, default=14)
    ap.add_argument("--eval-drives", type=int, default=60)
    args = ap.parse_args()

    g, _ = build_graph()
    print(f"graph: {g.n_nodes} nodes, {g.n_edges} directed edges")
    t = time.time()
    X, Y = make_data(g, args.drives, 1000, args.jobs)
    Xv, Yv = make_data(g, max(args.jobs * 5, args.drives // 20), 90000, args.jobs)
    print(f"training set {len(Y)} samples ({Y.mean() * 100:.0f}% positive), validation {len(Yv)}; {time.time() - t:.0f}s")
    t = time.time()
    model = train(X, Y, Xv, Yv, epochs=args.epochs)
    print(f"trained in {time.time() - t:.0f}s")
    MODEL_PATH.parent.mkdir(exist_ok=True)
    mm.save_scorer(model, MODEL_PATH)
    print("saved", MODEL_PATH)

    print("\nBeam-search matching on held-out SIMULATED drives (same noise model as training):")
    matcher = mm.BeamMatcher(g, mm.load_scorer(MODEL_PATH))
    evaluate(g, matcher, "gauss", args.eval_drives)
    evaluate(g, matcher, "learned", args.eval_drives)


if __name__ == "__main__":
    main()
