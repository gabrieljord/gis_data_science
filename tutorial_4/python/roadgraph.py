"""Directed road graph built from the street centerlines, plus a drive simulator.

Used by mapmatch.py. Everything is in metres (UTM 12N, see centerlines.py); bearings are
compass radians (0 = north, clockwise), and heading *changes* are wrapped to (-pi, pi].
"""
import math

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree

MPH = 0.44704


def wrap(a):
    return (np.asarray(a) + np.pi) % (2 * np.pi) - np.pi


class RoadGraph:
    """Centerline segments as directed edges (de = 2*i forward, 2*i+1 reverse).

    Every directed edge is resampled every 1 m so that position and bearing at distance s
    along it are O(1) array lookups, which keeps the beam search and simulator fast.
    """

    def __init__(self, cmap, node_tol=1.5):
        coords = cmap.coords
        n = len(coords)
        ends = np.array([[c[0], c[-1]] for c in coords]).reshape(-1, 2)

        # Merge endpoints closer than node_tol into one node (union-find)
        parent = np.arange(len(ends))

        def find(a):
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a

        for a, b in cKDTree(ends).query_pairs(node_tol):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[ra] = rb
        roots = np.array([find(i) for i in range(len(ends))])
        _, node_of_end = np.unique(roots, return_inverse=True)
        node_of_end = node_of_end.reshape(n, 2)
        self.n_nodes = int(node_of_end.max()) + 1

        speed = cmap.gdf["SpeedLimit"].to_numpy(float) * MPH
        speed[speed <= 0] = 25 * MPH
        self.n_edges = 2 * n
        self.dstart = np.zeros(2 * n, int)
        self.dend = np.zeros(2 * n, int)
        self.dlen = np.zeros(2 * n)
        self.limit = np.zeros(2 * n)
        self.names = list(cmap.gdf["fullname"])
        self.off = np.zeros(2 * n, int)
        self.ns = np.zeros(2 * n, int)
        pos_chunks, brg_chunks, owner_chunks, s_chunks = [], [], [], []
        total = 0
        for i, xy in enumerate(coords):
            seg = np.hypot(*np.diff(xy, axis=0).T)
            cum = np.concatenate([[0.0], np.cumsum(seg)])
            length = float(cum[-1])
            s = np.arange(0.0, length + 1e-9, 1.0)
            if len(s) < 2:
                s = np.array([0.0, max(length, 1e-3)])
            px, py = np.interp(s, cum, xy[:, 0]), np.interp(s, cum, xy[:, 1])
            pos = np.stack([px, py], 1)
            k = len(s)
            lo, hi = np.clip(np.arange(k) - 4, 0, k - 1), np.clip(np.arange(k) + 4, 0, k - 1)
            brg = np.arctan2(px[hi] - px[lo], py[hi] - py[lo])
            for de, (p, b, a, c) in ((2 * i, (pos, brg, node_of_end[i, 0], node_of_end[i, 1])),
                                     (2 * i + 1, (pos[::-1], wrap(brg[::-1] + np.pi),
                                                  node_of_end[i, 1], node_of_end[i, 0]))):
                self.dstart[de], self.dend[de] = a, c
                self.dlen[de], self.limit[de] = length, speed[i]
                self.off[de], self.ns[de] = total, k
                pos_chunks.append(p)
                brg_chunks.append(b)
                owner_chunks.append(np.full(k, de))
                s_chunks.append(np.arange(k, dtype=float))
                total += k
        self.pos = np.concatenate(pos_chunks)
        self.brg = np.concatenate(brg_chunks)
        self.owner = np.concatenate(owner_chunks)
        self.s_of = np.concatenate(s_chunks)
        self.sample_tree = cKDTree(self.pos)

        # Outgoing directed edges per node
        order = np.argsort(self.dstart, kind="stable")
        bounds = np.searchsorted(self.dstart[order], np.arange(self.n_nodes + 1))
        self.out = [order[bounds[j]:bounds[j + 1]] for j in range(self.n_nodes)]
        self.degree = np.array([len(o) for o in self.out])   # directed out-edges == street degree
        self.in_junction = self.degree >= 3

    # -- lookups -------------------------------------------------------------
    def _idx(self, de, s):
        return self.off[de] + np.clip(np.rint(s).astype(int), 0, self.ns[de] - 1)

    def bearing(self, de, s):
        return self.brg[self._idx(de, s)]

    def position(self, de, s):
        return self.pos[self._idx(de, s)]

    def end_bearing(self, de):
        return self.brg[self.off[de] + self.ns[de] - 1]

    def choices(self, de):
        """Directed edges one may take after `de` (no U-turn unless it is a dead end)."""
        outs = self.out[self.dend[de]]
        fwd = outs[outs != (de ^ 1)]
        return fwd if len(fwd) else outs

    def turn_weights(self, de, cand):
        """Prior over next edges that prefers going straight."""
        turn = np.abs(wrap(self.brg[self.off[cand] + np.minimum(3, self.ns[cand] - 1)] - self.end_bearing(de)))
        w = np.exp(-(turn / 0.6) ** 2) + 0.12
        return w / w.sum()

    def starts_near(self, xy, radius=40.0, spacing=8.0):
        """Directed-edge states (de, s) whose samples lie within `radius` of xy."""
        idx = np.array(self.sample_tree.query_ball_point(xy, radius), int)
        if len(idx) == 0:
            return np.zeros(0, int), np.zeros(0)
        de, s = self.owner[idx], self.s_of[idx]
        key = de * 100000 + np.round(s / spacing).astype(int)
        _, first = np.unique(key, return_index=True)
        return de[first], s[first]

    # -- walking -------------------------------------------------------------
    def walk(self, de, s, step, nbins, forced=None, rng=None):
        """Walk the graph from (de, s) in `nbins` steps of `step` metres.

        At each junction the next edge is taken from `forced` (a list, consumed in order),
        else sampled from the straight-preferring prior if `rng` is given, else the first
        option. Returns per-step arrays dH (heading change, rad), junction flag, speed limit
        (m/s) and the visited directed edges.
        """
        dH = np.zeros(nbins)
        junc = np.zeros(nbins)
        lim = np.zeros(nbins)
        edges = [de]
        used = 0
        for i in range(nbins):
            b0 = self.bearing(de, s)
            s_new = s + step
            while s_new > self.dlen[de]:
                over = s_new - self.dlen[de]
                cand = self.choices(de)
                if forced is not None and used < len(forced):
                    nxt = forced[used]
                elif rng is not None and len(cand) > 1:
                    nxt = int(rng.choice(cand, p=self.turn_weights(de, cand)))
                else:
                    nxt = int(cand[0])
                used += 1
                if self.in_junction[self.dend[de]]:
                    junc[i] = 1.0
                de, s_new = nxt, over
                edges.append(de)
            s = s_new
            dH[i] = wrap(self.bearing(de, s) - b0)
            lim[i] = self.limit[de]
        return dH, junc, lim, edges, (de, s)


def simulate_drive(g, rng, length=700.0, bin_m=5.0):
    """Random drive on the graph plus the odometry a noisy visual-odometry system would report.

    The noise model (per-drive): distance scale k, yaw gain, a drifting heading bias and white
    yaw noise, scaled to the drift measured on the real video. Also simulates stops
    (more likely at junctions) so the dwell/speed channels carry information.
    Returns a dict, or None if the walk hits something degenerate.
    """
    lens = g.dlen.copy()
    lens[lens < 40] = 0
    if lens.sum() == 0:
        return None
    de = int(rng.choice(g.n_edges, p=lens / lens.sum()))
    s0 = float(rng.uniform(0, max(g.dlen[de] - 10, 1)))
    n = int(length)
    dH1, junc1, lim1, edges, _ = g.walk(de, s0, 1.0, n, rng=rng)

    # per-metre state along the true path (for labels): edge id and offset on that edge
    de_at, s_at = np.zeros(n + 1, int), np.zeros(n + 1)
    cur, s = de, s0
    ed_iter = iter(edges[1:])
    nxt_edge = next(ed_iter, None)
    de_at[0], s_at[0] = cur, s
    for m in range(1, n + 1):
        s += 1.0
        while s > g.dlen[cur] and nxt_edge is not None:
            s -= g.dlen[cur]
            cur = nxt_edge
            nxt_edge = next(ed_iter, None)
        de_at[m], s_at[m] = cur, s

    phi = np.concatenate([[0.0], np.cumsum(dH1)])
    phi_s = gaussian_filter1d(phi, 6.0, mode="nearest")       # a car turns in an arc, not a corner

    # speeds and stops (per metre)
    f = rng.uniform(0.15, 1.1)
    v = np.maximum(lim1 * f * (1 + 0.15 * rng.standard_normal(n)), 0.8)
    dwell = np.zeros(n)
    for m in np.nonzero(junc1)[0]:
        if rng.random() < 0.5:
            dwell[m] += rng.uniform(1.5, 6.0)
    for m in np.nonzero(rng.random(n) < 0.0007)[0]:
        dwell[m] += rng.uniform(1.0, 8.0)
    dt = 1.0 / v + dwell

    # observed series in odometric bins
    k = rng.uniform(0.8, 1.25)                                # true metres per odometric metre
    gain = rng.uniform(0.85, 1.15)
    sig_n = rng.uniform(0.003, 0.02)
    rate = rng.normal(0, 0.03)                                # heading bias rate, rad per 100 m
    m_bins = int((n - 1) / (bin_m * k)) - 1
    if m_bins < 30:
        return None
    edges_m = np.rint(np.arange(m_bins + 1) * bin_m * k).astype(int)
    dH_obs, dwell_obs, speed_obs = np.zeros(m_bins), np.zeros(m_bins), np.zeros(m_bins)
    for i in range(m_bins):
        a, b = edges_m[i], edges_m[i + 1]
        rate += rng.normal(0, 0.012)
        dH_obs[i] = gain * (phi_s[b] - phi_s[a]) + rate * bin_m / 100.0 + rng.normal(0, sig_n)
        dwell_obs[i] = dwell[a:b].sum()
        speed_obs[i] = bin_m / max(dt[a:b].sum(), 1e-3)
    return {"dH_obs": dH_obs, "dwell": dwell_obs, "speed": speed_obs, "k": k,
            "bin_edges_m": edges_m, "de_at": de_at, "s_at": s_at, "edges": edges,
            "pos0": g.position(de, s0), "n": n}
