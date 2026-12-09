"""Street-centerline helpers used to georeference and correct the dead-reckoned route.

The shapefile (data/StreetCenterlines) is in NAD83 / Arizona Central, international feet
(EPSG:2223). Everything here is converted to metres in NAD83 / UTM 12N (EPSG:26912), a
local metric frame whose axes are east (x) and north (y). Bearings are compass degrees
(0 = north, 90 = east), measured against UTM grid north (within ~0.3 deg of true north here).
"""
import math
import re
from pathlib import Path

import cv2
import geopandas as gpd
import numpy as np
from pyproj import Transformer
from shapely import STRtree, line_locate_point
from shapely.geometry import Point

SHP_PATH = Path(__file__).resolve().parent.parent / "data" / "StreetCenterlines" / "StreetCenterlines.shp"
METRIC_CRS = 26912          # NAD83 / UTM zone 12N, metres

_to_metric = Transformer.from_crs(4326, METRIC_CRS, always_xy=True)
_to_wgs84 = Transformer.from_crs(METRIC_CRS, 4326, always_xy=True)


def lonlat_to_xy(lon, lat):
    return _to_metric.transform(lon, lat)


def xy_to_lonlat(x, y):
    return _to_wgs84.transform(x, y)


def read_video_gps(video_path, scan_bytes=8_000_000):
    """Return (lat, lon) from the MP4's ISO-6709 location atom (written by Android phones), or None.

    The atom lives in 'moov', which is at the end of the file for phone recordings, so only
    the head and tail of the (multi-GB) file are scanned.
    """
    pattern = re.compile(rb"\xa9xyz.{0,12}?([+-]\d{1,3}\.\d+)([+-]\d{1,3}\.\d+)", re.S)
    with open(video_path, "rb") as f:
        head = f.read(scan_bytes)
        f.seek(0, 2)
        f.seek(max(f.tell() - scan_bytes, 0))
        tail = f.read()
    for blob in (head, tail):
        m = pattern.search(blob)
        if m:
            return float(m.group(1)), float(m.group(2))
    return None


def bearing_deg(dx, dy):
    """Compass bearing of a vector (dx = east, dy = north)."""
    return math.degrees(math.atan2(dx, dy)) % 360.0


def angle_diff(a, b):
    """Signed smallest difference a - b in degrees, in (-180, 180]."""
    return (a - b + 180.0) % 360.0 - 180.0


class CenterlineMap:
    """Centerlines within `radius_m` of a point, in a metric frame, with spatial queries."""

    def __init__(self, lat, lon, radius_m=6000.0, shp_path=SHP_PATH):
        self.origin_lonlat = (lon, lat)
        cx, cy = lonlat_to_xy(lon, lat)
        self.origin = np.array([cx, cy])

        # Query the shapefile with a box in its own CRS (feet), then convert to metres.
        src_crs = gpd.read_file(shp_path, rows=1).crs
        sx, sy = Transformer.from_crs(4326, src_crs, always_xy=True).transform(lon, lat)
        r_ft = radius_m / 0.3048
        g = gpd.read_file(shp_path, bbox=(sx - r_ft, sy - r_ft, sx + r_ft, sy + r_ft))
        g = g.to_crs(METRIC_CRS).reset_index(drop=True)
        self.gdf = g
        self.geoms = list(g.geometry)
        self.tree = STRtree(self.geoms)
        # Plain numpy copies for fast drawing / culling
        self.coords = [np.asarray(geom.coords)[:, :2] for geom in self.geoms]
        self.bounds = np.array([geom.bounds for geom in self.geoms])   # minx, miny, maxx, maxy

    def __len__(self):
        return len(self.geoms)

    def nearest(self, x, y, max_dist=50.0, k=1):
        """Indices and distances (m) of the k nearest centerlines within max_dist."""
        p = Point(x, y)
        idx = self.tree.query(p.buffer(max_dist))
        if len(idx) == 0:
            return []
        d = [(float(self.geoms[i].distance(p)), int(i)) for i in idx]
        d.sort()
        return [(i, dist) for dist, i in d[:k]]

    def bearing_at(self, idx, x, y, half_window=4.0):
        """Axis bearing (0..360, in the digitised direction) of centerline idx near (x, y)."""
        geom = self.geoms[idx]
        s = line_locate_point(geom, Point(x, y))
        a = geom.interpolate(max(s - half_window, 0.0))
        b = geom.interpolate(min(s + half_window, geom.length))
        if a.equals(b):
            return 0.0
        return bearing_deg(b.x - a.x, b.y - a.y)

    def info(self, idx):
        r = self.gdf.iloc[idx]
        return {"name": r.fullname, "speed_limit_mph": int(r.SpeedLimit), "oneway": r.ONW,
                "length_m": float(self.geoms[idx].length)}

    def in_box(self, minx, miny, maxx, maxy):
        """Indices of centerlines whose bounding box touches the given box."""
        b = self.bounds
        return np.nonzero((b[:, 2] >= minx) & (b[:, 0] <= maxx) & (b[:, 3] >= miny) & (b[:, 1] <= maxy))[0]


class DistanceField:
    """Raster of distance (m) to the nearest centerline, for O(1) lookups in the fit."""

    def __init__(self, cmap, half_size_m=1500.0, res_m=1.0):
        self.res = res_m
        self.n = int(2 * half_size_m / res_m)
        self.x_min = cmap.origin[0] - half_size_m
        self.y_max = cmap.origin[1] + half_size_m
        img = np.full((self.n, self.n), 255, np.uint8)
        for xy in cmap.coords:
            px = np.round((xy[:, 0] - self.x_min) / res_m).astype(np.int32)
            py = np.round((self.y_max - xy[:, 1]) / res_m).astype(np.int32)
            cv2.polylines(img, [np.stack([px, py], 1).reshape(-1, 1, 2)], False, 0, 1)
        self.dist = cv2.distanceTransform(img, cv2.DIST_L2, 3).astype(np.float32) * res_m

    def lookup(self, x, y, outside=100.0):
        col = np.round((np.asarray(x) - self.x_min) / self.res).astype(np.int64)
        row = np.round((self.y_max - np.asarray(y)) / self.res).astype(np.int64)
        ok = (col >= 0) & (col < self.n) & (row >= 0) & (row < self.n)
        out = np.full(col.shape, outside, np.float32)
        out[ok] = self.dist[row[ok], col[ok]]
        return out


MIN_FIT_M = 40.0          # drive at least this far before fitting the heading
MIN_SCALE_FIT_M = 250.0   # ...and this far before trusting a distance scale (short traces
                          # always "fit" better when shrunk toward the start)


def fit_registration(field, start_xy, yaw, step, max_len_m=400.0, sample_m=4.0, cap=40.0,
                     headings=None, scales=None):
    """Fit the start heading h0 (compass deg) and a distance scale k so that the dead-reckoned
    trace lies on the street network.

    yaw (rad/frame) and step (m/frame) are the visual-odometry series. The trace is sampled
    every `sample_m` metres of travel (so a parked car does not dominate), and scored by the
    mean distance to the nearest centerline, capped at `cap` metres. Pass `headings` / `scales`
    to restrict the search (e.g. a single value to pin it).
    Returns a dict, or None if the car has not moved far enough.
    """
    yaw, step = np.asarray(yaw, float), np.asarray(step, float)
    cum = np.cumsum(step)
    if len(cum) == 0 or cum[-1] < MIN_FIT_M:
        return None
    length = min(cum[-1], max_len_m)
    if headings is None:
        headings = np.arange(0.0, 360.0, 3.0)
    if scales is None:
        scales = np.arange(0.7, 1.81, 0.05) if length >= MIN_SCALE_FIT_M else np.array([1.0])
    n = int(np.searchsorted(cum, length)) + 1
    yaw, step, cum = yaw[:n], step[:n], cum[:n]
    idx = np.minimum(np.searchsorted(cum, np.arange(sample_m, length, sample_m)), n - 1)
    yaw_mid = np.cumsum(yaw) - 0.5 * yaw
    start = np.asarray(start_xy, float)

    results = []
    for h0 in headings:
        th = np.radians(h0) + yaw_mid
        trace = np.cumsum(step[:, None] * np.stack([np.sin(th), np.cos(th)], 1), axis=0)[idx]
        pts = start + scales[:, None, None] * trace[None]                 # (scales, samples, 2)
        cost = np.minimum(field.lookup(pts[..., 0], pts[..., 1]), cap).mean(axis=1)
        j = int(cost.argmin())
        results.append((float(cost[j]), float(h0), float(scales[j])))
    results.sort()
    best = results[0]
    # Confidence: how much worse is the best *different* direction (> 25 deg away)?
    rival = next((r for r in results if abs(angle_diff(r[1], best[1])) > 25.0), best)
    return {"cost": best[0], "h0": best[1], "k": best[2], "rival_cost": rival[0], "rival_h0": rival[1],
            "rival_k": rival[2], "length_m": float(length), "table": results[:8]}


class GeoRegistration:
    """Maps the dead-reckoned local pose (x east, y 'north' at heading 0) onto the street network.

    The start heading and distance scale are fitted on the first `fit_len_m` metres of
    driving and refitted every `refit_every` frames until that length is reached, then frozen.
    Pass h0 and/or k to pin that value; with both pinned there is no fit at all.
    """

    def __init__(self, cmap, start_xy=None, h0=None, k=None, fit_len_m=400.0, refit_every=45):
        self.cmap = cmap
        self.start = np.asarray(start_xy if start_xy is not None else cmap.origin, float)
        self.field = DistanceField(cmap)
        self.pin_h0, self.pin_k = h0, k
        self.h0, self.k = (h0 or 0.0), (k or 1.0)
        self.ready = self.locked = h0 is not None and k is not None
        self.fit_len_m, self.refit_every = fit_len_m, refit_every
        self.yaw, self.step = [], []
        self.last_fit = None

    def add(self, yaw, step):
        """Feed one frame of odometry; refits periodically until enough road has been driven."""
        if self.locked:
            return
        self.yaw.append(yaw)
        self.step.append(step)
        if len(self.yaw) % self.refit_every == 0:
            fit = fit_registration(
                self.field, self.start, self.yaw, self.step, self.fit_len_m,
                headings=None if self.pin_h0 is None else np.array([self.pin_h0]),
                scales=None if self.pin_k is None else np.array([self.pin_k]))
            if fit:
                self.last_fit, self.h0, self.k, self.ready = fit, fit["h0"], fit["k"], True
                if fit["length_m"] >= self.fit_len_m:
                    self.locked = True

    def to_map(self, x, y):
        """Local metres -> map (UTM 12N) metres. Accepts arrays."""
        x, y = np.asarray(x, float) * self.k, np.asarray(y, float) * self.k
        h = math.radians(self.h0)
        return (self.start[0] + x * math.cos(h) + y * math.sin(h),
                self.start[1] - x * math.sin(h) + y * math.cos(h))

    def heading(self, local_heading_rad):
        """Compass heading (deg) of the vehicle."""
        return (self.h0 + math.degrees(local_heading_rad)) % 360.0

    def road_at(self, x, y, max_dist=40.0):
        """(info dict, distance m, axis bearing deg) of the nearest centerline, or None."""
        hit = self.cmap.nearest(x, y, max_dist, 1)
        if not hit:
            return None
        idx, dist = hit[0]
        return self.cmap.info(idx), dist, self.cmap.bearing_at(idx, x, y)
