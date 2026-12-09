"""Learned map matching of visual-odometry trajectories onto the street centerlines.

Observations are binned every BIN_M metres of *odometric* distance: heading change, time spent
stopped (dwell) and speed. A beam search walks the road graph, keeping hypotheses
(directed edge, offset, distance scale). Each hypothesis is scored on its last WINDOW bins by

  * "gauss":   a hand-tuned Gaussian on the heading-change residual (classical baseline), or
  * "learned": a small 1-D CNN (WindowScorer) trained on simulated drives to say whether a road
               path is consistent with the observed window (heading, junction timing, stops,
               speed vs speed limit, distance scale).
"""
import math

import numpy as np
import torch
from torch import nn

from roadgraph import MPH, RoadGraph, simulate_drive, wrap

BIN_M = 5.0
WINDOW = 24          # bins per scoring window (120 m of odometric distance)
N_CH = 9


# ---------------------------------------------------------------------------------------------
# Features and model
# ---------------------------------------------------------------------------------------------
def window_features(dHo, dwell, speed, dHp, junc, lim, k):
    """Stack per-bin channels -> float32 array (n, N_CH, WINDOW).

    Observed arrays and candidate-path arrays are (n, WINDOW); k is (n,).
    """
    resid = wrap(dHo - dHp)
    ratio = np.clip(k[:, None] * speed / np.maximum(lim, 1.0), 0.0, 3.0)
    ch = [dHo * 5, dHp * 5, resid * 5, np.cumsum(resid, 1) * 2, np.cumsum(dHo, 1) * 2,
          np.cumsum(dHp, 1) * 2, junc, np.clip(dwell, 0, 10) / 5.0, ratio]
    return np.stack(ch, 1).astype(np.float32)


class WindowScorer(nn.Module):
    """Logit that a candidate road path explains an odometry window."""

    def __init__(self, hidden=48):
        super().__init__()
        self.conv = nn.Sequential(
            nn.Conv1d(N_CH, hidden, 5, padding=2), nn.ReLU(),
            nn.Conv1d(hidden, hidden, 5, padding=2), nn.ReLU())
        self.head = nn.Sequential(nn.Linear(2 * hidden, hidden), nn.ReLU(), nn.Linear(hidden, 1))

    def forward(self, x):
        h = self.conv(x)
        return self.head(torch.cat([h.mean(-1), h.amax(-1)], 1)).squeeze(-1)


def save_scorer(model, path):
    torch.save({"state": model.state_dict()}, path)


def load_scorer(path):
    model = WindowScorer()
    model.load_state_dict(torch.load(path, map_location="cpu")["state"])
    return model.eval()


# ---------------------------------------------------------------------------------------------
# Training data from simulated drives
# ---------------------------------------------------------------------------------------------
def _future_edges(de_at, idx):
    arr = de_at[idx:]
    change = np.nonzero(arr[1:] != arr[:-1])[0] + 1
    return [int(e) for e in arr[change]]


def window_samples(g, d, rng, n_windows=4):
    """Positive and negative (observation window, candidate path) pairs from one simulated drive."""
    W = WINDOW
    M = len(d["dH_obs"])
    if M <= W + 2:
        return [], []
    k, em = d["k"], d["bin_edges_m"]
    X, Y = [], []

    def add(obs, cand, k_c, label):
        dHp, junc, lim = cand
        X.append(window_features(obs[0][None], obs[1][None], obs[2][None], dHp[None], junc[None],
                                 lim[None], np.array([k_c])))
        Y.append(label)

    for j in rng.integers(0, M - W, n_windows):
        obs = (d["dH_obs"][j:j + W], d["dwell"][j:j + W], d["speed"][j:j + W])
        idx = int(em[j])
        de_j, s_j = int(d["de_at"][idx]), float(d["s_at"][idx])
        fut = _future_edges(d["de_at"], idx)

        def true_walk(k_c, start=(de_j, s_j), forced=fut):
            dH, jn, lim, edges, _ = g.walk(start[0], start[1], BIN_M * k_c, W, forced=forced)
            return (dH, jn, lim), edges

        for _ in range(3):                                         # positives
            k_c = k * rng.uniform(0.95, 1.05)
            s0 = float(np.clip(s_j + rng.uniform(-6, 6), 0, g.dlen[de_j]))
            cand, _ = true_walk(k_c, (de_j, s0))
            add(obs, cand, k_c, 1.0)
        for _ in range(2):                                         # wrong distance scale
            k_c = k * (rng.uniform(0.55, 0.8) if rng.random() < 0.5 else rng.uniform(1.25, 1.7))
            cand, _ = true_walk(k_c)
            add(obs, cand, k_c, 0.0)
        for _ in range(2):                                         # right path, wrong place along it
            idx2 = int(np.clip(idx + rng.choice([-1, 1]) * rng.uniform(25, 60), 0, d["n"]))
            de2, s2 = int(d["de_at"][idx2]), float(d["s_at"][idx2])
            k_c = k * rng.uniform(0.95, 1.05)
            cand, _ = true_walk(k_c, (de2, s2), _future_edges(d["de_at"], idx2))
            add(obs, cand, k_c, 0.0)
        # wrong turn at the first real junction inside the window
        k_c = k * rng.uniform(0.95, 1.05)
        pos_cand, pos_edges = true_walk(k_c)
        chain = [de_j] + fut
        for m in range(min(len(fut), len(pos_edges) - 1)):
            options = [e for e in g.choices(chain[m]) if e != fut[m]]
            if len(g.choices(chain[m])) > 1 and options:
                alt = int(rng.choice(options))
                dH, jn, lim, _, _ = g.walk(de_j, s_j, BIN_M * k_c, W, forced=fut[:m] + [alt], rng=rng)
                add(obs, (dH, jn, lim), k_c, 0.0)
                break
        for _ in range(2):                                         # somewhere else entirely
            lens = np.where(g.dlen > 40, g.dlen, 0.0)
            e = int(rng.choice(g.n_edges, p=lens / lens.sum()))
            k_c = k * rng.uniform(0.9, 1.1)
            dH, jn, lim, _, _ = g.walk(e, float(rng.uniform(0, g.dlen[e] - 5)), BIN_M * k_c, W, rng=rng)
            add(obs, (dH, jn, lim), k_c, 0.0)
    return X, Y


def generate_training_set(g, seed, n_drives, length=700.0):
    rng = np.random.default_rng(seed)
    X, Y = [], []
    for _ in range(n_drives):
        d = simulate_drive(g, rng, length)
        if d is None:
            continue
        x, y = window_samples(g, d, rng)
        X += x
        Y += y
    if not X:
        return np.zeros((0, N_CH, WINDOW), np.float32), np.zeros(0, np.float32)
    return np.concatenate(X), np.array(Y, np.float32)


# ---------------------------------------------------------------------------------------------
# Beam-search matcher
# ---------------------------------------------------------------------------------------------
class BeamMatcher:
    def __init__(self, g, scorer=None, beam=800, ks=(0.82, 0.9, 1.0, 1.1, 1.2), sigma=0.1,
                 smooth_bins=6):
        self.g, self.scorer, self.beam = g, scorer, beam
        self.ks = np.asarray(ks, float)
        self.sigma, self.smooth_bins = sigma, smooth_bins

    def _expand(self, de, over, depth=0):
        """All (edge, offset, crossed-junction) outcomes after leaving `de` with `over` metres left."""
        g, out = self.g, []
        junction = bool(g.in_junction[g.dend[de]])
        for nxt in g.choices(de):
            if over > g.dlen[nxt] and depth < 3:
                out += [(e, s, junction or j) for e, s, j in self._expand(int(nxt), over - g.dlen[nxt], depth + 1)]
            else:
                out.append((int(nxt), float(min(over, g.dlen[nxt])), junction))
        return out

    # -- incremental interface -----------------------------------------------------------------
    def start(self, start_xy, start_radius=40.0, mode="learned"):
        """Initialise hypotheses on every centerline within `start_radius` of `start_xy`."""
        g, W = self.g, WINDOW
        de0, s0 = g.starts_near(np.asarray(start_xy, float), start_radius)
        if len(de0) == 0:
            raise ValueError("no centerline near the start point")
        nk = len(self.ks)
        self.mode = mode
        self.de = np.repeat(de0, nk)
        self.s = np.repeat(s0, nk)
        self.kidx = np.tile(np.arange(nk), len(de0))
        self.score = np.zeros(len(self.de))
        self.Hd, self.Hj, self.Hl = (np.zeros((len(self.de), W)) for _ in range(3))
        self.Hl[:] = g.limit[self.de][:, None]
        self.hist = []                       # (parent, de, s) per step, for backtracking
        self.obs = []                        # (dH, dwell, speed) per bin
        self.resid_hist = []                 # windowed heading residual of the leading hypothesis

    @property
    def n_bins(self):
        return len(self.hist)

    def step(self, dH, dwell, speed):
        """Advance every hypothesis by one odometry bin (BIN_M odometric metres)."""
        g, W = self.g, WINDOW
        de, s, kidx = self.de, self.s, self.kidx
        i = len(self.hist)
        self.obs.append((dH, dwell, speed))

        step = BIN_M * self.ks[kidx]
        s_new = s + step
        cross = s_new > g.dlen[de]
        par, nde, ns, ndH, nj = [], [], [], [], []
        stay = np.nonzero(~cross)[0]
        if len(stay):
            par.append(stay)
            nde.append(de[stay])
            ns.append(s_new[stay])
            ndH.append(wrap(g.bearing(de[stay], s_new[stay]) - g.bearing(de[stay], s[stay])))
            nj.append(np.zeros(len(stay)))
        c_par, c_de, c_s, c_dH, c_j = [], [], [], [], []
        for h in np.nonzero(cross)[0]:
            b0 = g.bearing(de[h], s[h])
            for e, off, j in self._expand(int(de[h]), float(s_new[h] - g.dlen[de[h]])):
                c_par.append(h)
                c_de.append(e)
                c_s.append(off)
                c_dH.append(float(wrap(g.bearing(e, off) - b0)))
                c_j.append(float(j))
        if c_par:
            par.append(np.array(c_par))
            nde.append(np.array(c_de))
            ns.append(np.array(c_s))
            ndH.append(np.array(c_dH))
            nj.append(np.array(c_j))
        par, nde, ns = np.concatenate(par), np.concatenate(nde), np.concatenate(ns)
        ndH, nj = np.concatenate(ndH), np.concatenate(nj)
        nk_idx = kidx[par]

        # roll the per-hypothesis histories forward by one bin
        Hd = np.concatenate([self.Hd[par][:, 1:], ndH[:, None]], 1)
        Hj = np.concatenate([self.Hj[par][:, 1:], nj[:, None]], 1)
        Hl = np.concatenate([self.Hl[par][:, 1:], g.limit[nde][:, None]], 1)
        base = self.score[par]

        window = np.array(self.obs[-W:]).T                           # (3, <=W)
        pad = lambda a: np.concatenate([np.zeros(W - len(a)), a])   # noqa: E731
        obs_dH, obs_dw, obs_sp = pad(window[0]), pad(window[1]), pad(window[2])
        resid = wrap(obs_dH[None] - Hd)
        r = resid[:, -self.smooth_bins:].sum(1)
        inc = -(r ** 2) / (2 * self.sigma ** 2)                      # Gaussian baseline
        if self.mode in ("learned", "hybrid") and self.scorer is not None and i + 1 >= W:
            n = len(par)
            x = window_features(np.broadcast_to(obs_dH, (n, W)), np.broadcast_to(obs_dw, (n, W)),
                                np.broadcast_to(obs_sp, (n, W)), Hd, Hj, Hl, self.ks[nk_idx])
            with torch.no_grad():
                logit = self.scorer(torch.from_numpy(x)).numpy()
            learned = -np.logaddexp(0.0, -logit)                     # log sigmoid
            inc = learned if self.mode == "learned" else learned + inc
        tot = base + inc

        # merge identical states (same edge, 5 m offset bin, scale), keep best; then prune
        key = nde.astype(np.int64) * 1_000_000 + np.rint(ns / BIN_M).astype(np.int64) * 10 + nk_idx
        order = np.lexsort((-tot, key))
        key_s = key[order]
        keep = order[np.concatenate([[True], key_s[1:] != key_s[:-1]])]
        if len(keep) > self.beam:
            keep = keep[np.argsort(-tot[keep])[:self.beam]]
        self.de, self.s, self.kidx, self.score = nde[keep], ns[keep], nk_idx[keep], tot[keep]
        self.Hd, self.Hj, self.Hl = Hd[keep], Hj[keep], Hl[keep]
        self.hist.append((par[keep], self.de.copy(), self.s.copy()))
        self.resid_hist.append(float(r[keep][int(np.argmax(self.score))]))

    def current(self):
        """(directed edge, offset on it, distance scale, xy) of the leading hypothesis."""
        b = int(np.argmax(self.score))
        de, s = int(self.de[b]), float(self.s[b])
        return de, s, float(self.ks[self.kidx[b]]), self.g.position(de, s)

    def confidence_gap(self):
        """Score lead over the best hypothesis that is >30 m away (large = unambiguous)."""
        return self._runner_up(self.de, self.s, self.score, int(np.argmax(self.score)))

    def recent_residual_rms(self, bins=40):
        """RMS heading error (rad, over 30 m windows) of the leading hypothesis, last `bins` bins."""
        r = np.array(self.resid_hist[-bins:])
        return float(np.sqrt(np.mean(r ** 2))) if len(r) else 0.0

    def path(self):
        """Backtrack the leading hypothesis: (directed edges, offsets) per bin so far."""
        M = len(self.hist)
        path_de, path_s = np.zeros(M, int), np.zeros(M)
        h = int(np.argmax(self.score))
        for i in range(M - 1, -1, -1):
            p, d_i, s_i = self.hist[i]
            path_de[i], path_s[i] = d_i[h], s_i[h]
            h = p[h]
        return path_de, path_s

    def match(self, dH_obs, dwell, speed, start_xy, start_radius=40.0, mode="learned"):
        """Offline: run all bins; return best path per bin (edges, offsets, positions) + diagnostics."""
        self.start(start_xy, start_radius, mode)
        for dh, dw, sp in zip(dH_obs, dwell, speed):
            self.step(dh, dw, sp)
        path_de, path_s = self.path()
        _, _, k, _ = self.current()
        return {"de": path_de, "s": path_s, "pos": self.g.position(path_de, path_s), "k": k,
                "score": float(self.score.max()), "runner_up_gap": self.confidence_gap()}

    def _runner_up(self, de, s, score, best):
        """Score gap to the best hypothesis that ends >30 m away (a confidence indicator)."""
        pos = self.g.position(de, s)
        far = np.hypot(*(pos - pos[best]).T) > 30.0
        return float(score[best] - score[far].max()) if far.any() else float("inf")
