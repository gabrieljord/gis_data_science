"""
Predicted-path overlay that follows the arc of the road.
Real-time LineString pixel route mapping in a separate window with real forward translation and pose accumulation.
Keys:  q = quit, c = toggle tracked corners, b = toggle BEV, s = save route GeoJSON, r = reset route
"""

import json
import math
from pathlib import Path
import queue
import threading
from PIL import Image
from PIL.ExifTags import TAGS
import cv2
import numpy as np

try:
    from shapely.geometry import LineString, Point, mapping
    HAS_SHAPELY = True
except ImportError:
    HAS_SHAPELY = False

try:
    import centerlines as cl          # street-centerline georeferencing (needs geopandas)
    HAS_CENTERLINES = True
except ImportError as _err:
    HAS_CENTERLINES = False
    print(f"Centerlines disabled: {_err}")

try:
    import mapmatch as mm             # learned map matcher (needs torch)
    import roadgraph as rg
    HAS_ML = True
except ImportError as _err:
    HAS_ML = False
    print(f"ML street matcher disabled: {_err}")

# ML street matcher: beam search over the road graph, scored by a neural net trained on
# simulated drives (see train_matcher.py). It needs the centerlines above.
USE_ML_MATCHER = True
ROUTE_SNAP_TO_ML = True       # route map follows the street-matched path instead of raw dead reckoning
MATCHER_MODE = "hybrid"               # "learned", "hybrid" (learned + Gaussian) or "gauss" (no model)
MATCHER_MODEL = Path(__file__).resolve().parent.parent / "models" / "window_scorer.pt"
MATCHER_BEAM = 1500
ML_SKIP_M = 25.0                      # ignore the first metres (pulling out of the driveway)
ML_STOP_STEP = 0.03                   # m/frame below which the car counts as stopped
ML_MAX_RESID = 0.15                   # rad: heading error (30 m windows) above which the match is distrusted

# Street centerlines (data/StreetCenterlines): georeference the route, fit the starting heading
# and distance scale to the street network, and show street name / speed limit.
USE_CENTERLINES = True
START_LATLON = None                   # (lat, lon); None = read the GPS tag from the video
START_HEADING_DEG = None              # compass degrees; None = fit to the street network
DISTANCE_SCALE = None                 # odometry distance multiplier; None = fit
CENTERLINE_RADIUS_M = 4000.0          # load centerlines within this distance of the start

DEFAULT_VIDEO = Path(__file__).resolve().parent.parent / "data" / "test.mp4"
VIDEO_PATH = str(DEFAULT_VIDEO if DEFAULT_VIDEO.exists() else Path(r"/home/blujay/code/gis_data_science/tutorial_4/data/test.mp4"))

W, H = 1920, 1080
WINDOW_SIZE = (1280, 720)
MAP_WINDOW_SIZE = (720, 720)


HFOV_DEG = 70.0                       # horizontal field of view of the camera
FOCAL = (W / 2) / np.tan(np.radians(HFOV_DEG / 2))   # focal length in pixels
CAM_HEIGHT = 1.2                      
VP = (0.33 * W, 0.54 * H)             # vanishing point of a straight road (u, v)
DASH_Y = 0.635 * H                    
Z_NEAR = FOCAL * CAM_HEIGHT / (DASH_Y - VP[1])
Z_FAR = 70.0                          # farthest ground distance used (m)
Z_TRACK_FAR = 60.0                    
TRACK_HALF_WIDTH = 6.0                

PATH_WIDTH_M = 3.0                    
PATH_OFFSET_X = 1.1                
PATH_COLOR = (255, 200, 0)
EDGE_COLOR = (255, 255, 255) 
ALPHA_NEAR, ALPHA_FAR = 0.55, 0.10   
KAPPA_MAX = 0.02
KAPPA_SMOOTH_M = 10.0                 # ribbon curvature is low-passed over this much driven distance
RIBBON_KAPPA_DECAY_M = 40.0           # drawn curvature fades with distance ahead (e^-1 at this range):
                                      # a bend rarely holds its radius for 100 m, so don't extrapolate it

YAW_EMA = 0.08                        
MIN_TRACKED = 60                      
MIN_USED = 15                         # need this many good tracks to update

# Forward speed is only measurable in a band of the road: farther away the flow is < 0.5 px
# per frame, and the nearest rows (next to the dashboard) are full of static dash-edge
# corners that read as "not moving". Measure inside this ground-distance band only.
SPEED_Z_MIN, SPEED_Z_MAX = 18.0, 32.0
SPEED_FAR_Z = (40.0, 70.0)            # ground band that barely moves with the car: used to read off camera pitch
MIN_FAR_PTS = 8
MAX_STEP_JUMP = 0.006                 # m/frame change allowed per frame (~5 m/s^2): a car cannot lurch faster
MIN_SPEED_PTS = 10                    # tracks needed in that band to update the speed
STEP_EMA = 0.05                       # smoothing of metres per frame
MIN_STEP = 0.10                       # floor (m/frame) when dividing yaw by step for curvature
VERTEX_SPACING_M = 1.0                # route LineString gets one vertex per metre travelled

BEV_HALF_WIDTH = 10.0                 
BEV_PPM = 6                          
BEV_W = int(2 * BEV_HALF_WIDTH * BEV_PPM)
BEV_H = int((Z_FAR - Z_NEAR) * BEV_PPM)


def ground_to_image(X, Z):
    X, Z = np.asarray(X, np.float64), np.asarray(Z, np.float64)
    return VP[0] + FOCAL * X / Z, VP[1] + FOCAL * CAM_HEIGHT / Z


def build_homographies():
    xw = BEV_HALF_WIDTH
    gx = np.array([-xw, xw, xw, -xw], np.float32)
    gz = np.array([Z_FAR, Z_FAR, Z_NEAR, Z_NEAR], np.float32)
    u, v = ground_to_image(gx, gz)
    img_pts = np.stack([u, v], 1).astype(np.float32)
    ground_pts = np.stack([gx, gz], 1)
    bev_pts = np.array([[0, 0], [BEV_W, 0], [BEV_W, BEV_H], [0, BEV_H]], np.float32)

    i2g = cv2.getPerspectiveTransform(img_pts, ground_pts)   # pixels -> metres
    g2i = np.linalg.inv(i2g)                                  # metres -> pixels
    i2b = cv2.getPerspectiveTransform(img_pts, bev_pts)       # pixels -> BEV pixels
    return i2g, g2i, i2b


I2G, G2I, I2B = build_homographies()


def transform(pts, M):
    pts = np.asarray(pts, np.float32).reshape(-1, 1, 2)
    return cv2.perspectiveTransform(pts, M).reshape(-1, 2)


def ground_to_bev(X, Z):
    return np.stack([(np.asarray(X) + BEV_HALF_WIDTH) * BEV_PPM,
                     (Z_FAR - np.asarray(Z)) * BEV_PPM], 1)


def build_road_mask():
    """Shi-Tomasi"""
    xw = TRACK_HALF_WIDTH
    gx = np.array([-xw, xw, xw, -xw], np.float32)
    gz = np.array([Z_TRACK_FAR, Z_TRACK_FAR, Z_NEAR, Z_NEAR], np.float32)
    poly = transform(np.stack([gx, gz], 1), G2I)
    mask = np.zeros((H, W), np.uint8)
    cv2.fillPoly(mask, [np.round(poly).astype(np.int32)], 255)
    return mask


LANE_ROW_MARGIN = (6, 14)             # image rows searched: from VP_y+6 down to DASH_Y-14 (above the dash glare)
LANE_TOPHAT = 25                      # brightness above the surrounding asphalt that counts as paint
LANE_MIN_SPAN_M = 8.0                 # a stripe must cover at least this much road length
LANE_MAX_SLOPE = 0.25                 # |dx/dz|: stripes must run roughly along the road (not across it)
LANE_MAX_THICK_PX = 14.0             # stripes are thin; foliage and shadows are blobs (area / length)
LANE_MAX_X_REF = 6.0                  # stripes must lie within this lateral offset of the car at LANE_REF_Z (m)
LANE_MAX_RESID_M = 0.30               # polynomial fit must follow the stripe this closely (rms)
LANE_WEIGHT = 0.9                     # share of the ribbon's curvature taken from the detected road lines
LANE_REF_Z = 20.0                     # depth (m) where each stripe's direction is read for the ribbon's heading
LANE_MAX_THETA = 0.105                # cap on the road direction taken from paint (~6 deg): bigger is a false stripe
LANE_SMOOTH_M = 8.0                   # lane curvature low-pass, in metres driven
LANE_HOLD_M = 25.0                    # keep trusting the last paint estimate this far after losing it


class LaneDetector:
    """Finds painted road lines and kerb edges in the road strip of the image (full resolution, since
    the far road is only a few pixel rows tall) and fits each as x(z) = a + b z + c z^2 in ground
    metres. Road curvature ahead is 2c (1/m, + = bending right). Unlike the optical-flow yaw, which
    is the car's *past* turning, the paint shows the bend that is actually ahead."""

    def __init__(self):
        self.r0, self.r1 = int(VP[1] + LANE_ROW_MARGIN[0]), int(DASH_Y - LANE_ROW_MARGIN[1])
        self.k_top = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
        self.k_join = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        self.lines = []                  # fitted stripes: dicts with the polynomial and sample points
        self.kappa = 0.0                 # smoothed paint curvature (1/m)
        self.theta = 0.0                 # smoothed road direction relative to the car (rad, + = to the right)
        self.trust = 0.0                 # 0..1, fades after the paint is lost
        self.mask = np.zeros((self.r1 - self.r0, W), np.uint8)

    def detect(self, img):
        """Fit every stripe in this frame; returns dicts (c, n, pts = ground (x, z) samples)."""
        roi = img[self.r0:self.r1]
        light = cv2.cvtColor(roi, cv2.COLOR_BGR2LAB)[..., 0]
        top = cv2.morphologyEx(light, cv2.MORPH_TOPHAT, self.k_top)
        m = (top > LANE_TOPHAT).astype(np.uint8) * 255
        self.mask = cv2.morphologyEx(m, cv2.MORPH_CLOSE, self.k_join)
        n, lab, stats, _ = cv2.connectedComponentsWithStats(self.mask, connectivity=8)
        out = []
        for i in range(1, n):
            w, area = stats[i, cv2.CC_STAT_WIDTH], stats[i, cv2.CC_STAT_AREA]
            h = stats[i, cv2.CC_STAT_HEIGHT]
            if area < 120 or h < 6 or area / math.hypot(w, h) > LANE_MAX_THICK_PX:
                continue
            ys, xs = np.nonzero(lab == i)
            g = transform(np.stack([xs, ys + self.r0], 1), I2G)
            x, z = g[:, 0], g[:, 1]
            ok = (z > Z_NEAR * 0.9) & (z < 90) & (np.abs(x) < 8.0)
            if ok.sum() < 100 or z[ok].max() - z[ok].min() < LANE_MIN_SPAN_M:
                continue
            x, z = x[ok], z[ok]
            zc = z - z.mean()
            A = np.stack([np.ones_like(zc), zc, zc ** 2], 1)
            coef, *_ = np.linalg.lstsq(A, x, rcond=None)
            if abs(coef[1]) > LANE_MAX_SLOPE:
                continue
            rms = float(np.sqrt(np.mean((A @ coef - x) ** 2)))
            if rms > LANE_MAX_RESID_M:
                continue
            zz = np.linspace(z.min(), z.max(), 24)
            xx = coef[0] + coef[1] * (zz - z.mean()) + coef[2] * (zz - z.mean()) ** 2
            slope = float(coef[1] + 2 * coef[2] * (LANE_REF_Z - z.mean()))        # dx/dz of the stripe at LANE_REF_Z
            x_ref = float(coef[0] + coef[1] * (LANE_REF_Z - z.mean()) + coef[2] * (LANE_REF_Z - z.mean()) ** 2)
            if abs(slope) > LANE_MAX_SLOPE or abs(x_ref) > LANE_MAX_X_REF:      # wall edge, pole, cone: not road paint
                continue
            out.append(dict(c=float(coef[2]), slope=slope, n=int(area), span=float(z.max() - z.min()),
                            pts=np.stack([xx, zz], 1)))
        return out

    def update(self, img, step):
        """Detect, then low-pass the curvature over driven distance. step = metres this frame."""
        self.lines = self.detect(img)
        if self.lines:
            w = np.array([l["span"] ** 2 for l in self.lines], float)   # long stripes pin curvature down; short ones are noise

            def wmedian(v):                          # weighted median: robust to one bad stripe
                order = np.argsort(v)
                cum = np.cumsum(w[order]) / w.sum()
                return float(v[order][np.searchsorted(cum, 0.5)])
            k_now = float(np.clip(wmedian(np.array([2 * l["c"] for l in self.lines])), -KAPPA_MAX, KAPPA_MAX))
            t_now = float(np.clip(wmedian(np.array([l["slope"] for l in self.lines])), -LANE_MAX_THETA, LANE_MAX_THETA))
            a = min(1.0, max(step, 0.02) / LANE_SMOOTH_M)
            self.kappa += a * (k_now - self.kappa)
            self.theta += a * (t_now - self.theta)
            self.trust = 1.0
        else:
            self.trust = max(0.0, self.trust - step / LANE_HOLD_M)
        return self.kappa

    @property
    def n_lines(self):
        return len(self.lines)


class EgoMotion:
    def __init__(self, fps):
        self.fps = fps
        self.mask = build_road_mask()
        rows = np.nonzero(self.mask.any(axis=1))[0]
        self.r0, self.r1 = max(int(rows.min()) - 40, 0), min(int(rows.max()) + 40, H)  # road strip
        self.prev_crop = None
        self.pts = np.empty((0, 1, 2), np.float32)
        self.yaw = 0.0                                   # rad per frame (+ = turning right)
        self.step = 0.0                                  # forward displacement this frame (m)
        self.x = 0.0                                     # accumulated metric pose X (m)
        self.y = 0.0                                     # accumulated metric pose Y (m)
        self.heading = 0.0                               # accumulated heading angle (rad)
        self.total_dist = 0.0                            # accumulated distance (m)
        self.trajectory = [(0.0, 0.0, 0.0, 0.0, 0.0)]    # route vertices (x, y, heading, step, yaw)
        self._have_yaw = False
        self._have_step = False
        self.n_used = 0
        self.kappa_s = 0.0                               # distance-smoothed curvature for the ribbon
        self.lane = LaneDetector()                       # painted-line detector (fed from process_frame)

    def reset_pose(self):
        """Restart the route at the origin (tracking state is kept)."""
        self.x = self.y = self.heading = self.total_dist = 0.0
        self.trajectory = [(0.0, 0.0, 0.0, 0.0, 0.0)]

    @property
    def speed_mps(self):
        """Current speed in m/s."""
        return self.step * self.fps

    @property
    def speed_kmh(self):
        """Current speed in km/h."""
        return self.speed_mps * 3.6

    @property
    def kappa(self):
        """Path curvature in 1/m (+ = curving right): the optical-flow estimate (smoothed over
        KAPPA_SMOOTH_M of driving) blended with the road paint when lines are visible."""
        w = LANE_WEIGHT * self.lane.trust
        return float((1 - w) * self.kappa_s + w * self.lane.kappa)

    @property
    def theta(self):
        """Direction of the road ahead relative to the car (rad), from the detected lines; 0 without them."""
        return float(self.lane.theta * self.lane.trust)

    def _detect(self, crop):
        mask = self.mask[self.r0:self.r1].copy()
        for x, y in self.pts.reshape(-1, 2):
            cv2.circle(mask, (int(x), int(y) - self.r0), 8, 0, -1)
        new = cv2.goodFeaturesToTrack(crop, maxCorners=250, qualityLevel=0.005,
                                      minDistance=8, blockSize=5, mask=mask)
        if new is not None:
            new = new.astype(np.float32) + np.array([0, self.r0], np.float32)
            self.pts = np.concatenate([self.pts, new])

    def update(self, gray):
        crop = gray[self.r0:self.r1]
        off = np.array([0, self.r0], np.float32)
        if self.prev_crop is not None and len(self.pts) >= 10:
            lk = dict(winSize=(21, 21), maxLevel=3,
                      criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01))
            p0 = self.pts - off
            nxt, st, _ = cv2.calcOpticalFlowPyrLK(self.prev_crop, crop, p0, None, **lk)
            back, st2, _ = cv2.calcOpticalFlowPyrLK(crop, self.prev_crop, nxt, None, **lk)
            err = np.linalg.norm(p0 - back, axis=2).ravel()          # forward-backward check
            good = (st.ravel() == 1) & (st2.ravel() == 1) & (err < 0.5)
            self.pts = (nxt[good] + off).reshape(-1, 1, 2)
            self._estimate((p0[good] + off).reshape(-1, 2), self.pts.reshape(-1, 2))
        if self.prev_crop is not None:
            self._integrate()        # also runs when tracking fails: coast on last yaw/speed
            raw = float(np.clip(self.yaw / max(self.step, MIN_STEP), -KAPPA_MAX, KAPPA_MAX))
            self.kappa_s += min(1.0, self.step / KAPPA_SMOOTH_M) * (raw - self.kappa_s)   # holds when stopped

        if len(self.pts) < MIN_TRACKED:
            self._detect(crop)
        self.prev_crop = crop

    def _estimate(self, p0, p1):
        """Update the smoothed yaw (rad/frame) and forward step (m/frame)."""
        g0, g1 = transform(p0, I2G), transform(p1, I2G)
        z0 = g0[:, 1]
        ok = (z0 > Z_NEAR * 0.9) & (z0 < Z_TRACK_FAR * 1.1) & (g1[:, 1] > 1)
        self.n_used = int(ok.sum())
        if self.n_used < MIN_USED:
            return
        g0, g1 = g0[ok], g1[ok]

        # Yaw: static road + yaw psi gives X' ~ X - psi*Z; median over all road points
        # Off-ground features (trees, cars, walls) add a flow proportional to their lateral offset
        # (they look like ground points that drift away from the axis), which biases a plain
        # median when one side of the road has more texture. That bias is odd in X, so average
        # the left and right medians to cancel it.
        dpsi = -(g1[:, 0] - g0[:, 0]) / g0[:, 1]
        left, right = g0[:, 0] < 0, g0[:, 0] >= 0
        if left.sum() >= 5 and right.sum() >= 5:
            psi = float(0.5 * (np.median(dpsi[left]) + np.median(dpsi[right])))
        else:
            psi = float(np.median(dpsi))
        if self._have_yaw:
            self.yaw += YAW_EMA * (psi - self.yaw)
        else:
            self.yaw, self._have_yaw = psi, True

        # Forward step from the vertical flow of ground points. A forward step dz moves a ground
        # point at depth Z down the image by f*h*dz/Z^2, but camera pitch and bounce add the same
        # shift to every point, and at walking speed that shift is far larger than the real motion.
        # So fit dv = dv0 + q*dz with q = f*h/Z^2 (dv0 = common pitch shift) and keep only dz.
        z0 = g0[:, 1]
        dv = p1[ok][:, 1] - p0[ok][:, 1]
        band = (z0 >= SPEED_Z_MIN) & (z0 <= SPEED_Z_MAX)
        far = (z0 >= SPEED_FAR_Z[0]) & (z0 <= SPEED_FAR_Z[1])
        if band.sum() >= MIN_SPEED_PTS:
            q_b = FOCAL * CAM_HEIGHT / z0[band] ** 2
            dv_b = float(np.median(dv[band]))
            pitch = 0.0
            if far.sum() >= MIN_FAR_PTS:                  # far ground barely moves: its shift is the pitch
                pitch = float(np.median(dv[far]))
                pitch -= float(np.median(FOCAL * CAM_HEIGHT / z0[far] ** 2)) * self.step   # its small share of real motion
            dz = float(np.clip((dv_b - pitch) / np.median(q_b), 0.0, 3.0))
            if self._have_step:
                # smooth, then cap the per-frame change: a car cannot lurch faster than ~5 m/s^2
                self.step += float(np.clip(STEP_EMA * (dz - self.step), -MAX_STEP_JUMP, MAX_STEP_JUMP))
            else:
                self.step, self._have_step = dz, True

    @staticmethod
    def _fit_step(q, dv, iters=6):
        """Robust (Tukey-weighted) fit of dv = dv0 + q*dz; returns dz, or None if ill-conditioned."""
        if np.ptp(q) < 0.5 * np.median(q):               # not enough depth spread to separate pitch from motion
            return None
        A = np.stack([np.ones_like(q), q], 1)
        w = np.ones_like(q)
        for _ in range(iters):
            coef, *_ = np.linalg.lstsq(A * w[:, None], dv * w, rcond=None)
            r = dv - A @ coef
            sigma = max(1.4826 * np.median(np.abs(r)), 0.05)
            u = r / (4.685 * sigma)
            w = np.where(np.abs(u) < 1, (1 - u ** 2), 0.0)
            if w.sum() < 6:
                return None
        return float(coef[1])

    def _integrate(self):
        """Dead-reckon one frame using the smoothed yaw and step."""
        mid = self.heading + 0.5 * self.yaw          # midpoint heading for the step
        self.heading += self.yaw
        self.x += self.step * np.sin(mid)
        self.y += self.step * np.cos(mid)
        self.total_dist += self.step
        lx, ly = self.trajectory[-1][:2]
        if math.hypot(self.x - lx, self.y - ly) >= VERTEX_SPACING_M:
            self.trajectory.append((self.x, self.y, self.heading, self.step, self.yaw))


class PixelRouteMap:
    """
    Tracks vehicle odometry from dynamic ego-motion speed & yaw,
    generating a real-time pixel map representing the driven route
    formatted as an OGC / GeoJSON LineString feature.
    """
    def __init__(self, width=720, height=720, margin=75, geo=None):
        self.w = width
        self.h = height
        self.margin = margin
        self.geo = geo                 # optional cl.GeoRegistration (map frame + centerlines)
        self.road_text = ""
        self.ml_path = None            # ML-matched route, absolute map (UTM) metres, shape (n, 2)
        self.ml_reliable = False
        self.ml_text = ""
        self.odo_coords = None         # raw dead-reckoned route, kept while the map shows the matched route
        self.snapped = False
        self.reset()

    def reset(self):
        """Reset trajectory and kinematic state."""
        self.x = 0.0               # +X = East (right) in metres
        self.y = 0.0               # +Y = North (forward) in metres
        self.heading = 0.0         # 0 = North (+Y), + = clockwise (East)
        self.total_dist = 0.0      # total distance in metres
        self.current_speed_mps = 0.0
        self.is_moving = False

        # Trajectory storage
        self.metric_coords = [(0.0, 0.0)]
        self.pixel_coords = []

        # Smooth camera viewport parameters
        self.view_cx = 0.0
        self.view_cy = 0.0
        self.view_scale = 3.0       # pixels per metre
        self.initialized_view = False
        self.snapped, self.snap_reliable, self.odo_coords = False, False, None

    def update(self, *args, **kwargs):
        """
        Update vehicle position and heading from EgoMotion state or arguments.
        """
        if len(args) == 1 and isinstance(args[0], EgoMotion):
            ego = args[0]
            # decimated vertices + the live position so the head of the line moves smoothly
            traj = np.array([(p[0], p[1]) for p in ego.trajectory] + [(ego.x, ego.y)])
            geo = self.geo
            if geo is not None and geo.ready:
                # map frame: rotate by the fitted start heading, scale by the fitted distance
                # scale, and express relative to the centerline origin to keep numbers small
                mx, my = geo.to_map(traj[:, 0], traj[:, 1])
                ox, oy = geo.cmap.origin
                self.metric_coords = list(zip(mx - ox, my - oy))
                self.x, self.y = float(mx[-1] - ox), float(my[-1] - oy)
                self.heading = math.radians(geo.heading(ego.heading))
                scale = geo.k
            else:
                self.metric_coords = [tuple(p) for p in traj]
                self.x, self.y, self.heading, scale = ego.x, ego.y, ego.heading, 1.0
            self.current_speed_mps = ego.speed_mps * scale
            self.is_moving = (ego.step > 0.005)
            self.total_dist = ego.total_dist * scale
        else:
            yaw_rate = args[0] if len(args) > 0 else kwargs.get("yaw_rate", 0.0)
            step_dist = args[1] if len(args) > 1 else kwargs.get("step_dist", 0.0)
            speed_mps = args[2] if len(args) > 2 else kwargs.get("speed_mps", step_dist * 30.0)
            self.current_speed_mps = speed_mps
            self.is_moving = (step_dist > 0.005)
            if self.is_moving:
                mid_heading = self.heading + 0.5 * yaw_rate
                self.heading = (self.heading + yaw_rate) % (2.0 * math.pi)
                self.x += step_dist * math.sin(mid_heading)
                self.y += step_dist * math.cos(mid_heading)
                self.total_dist += step_dist
                self.metric_coords.append((self.x, self.y))

    def set_snap(self, path_xy, heading, reliable):
        """Replace the dead-reckoned route with the street-matched one (absolute map metres, (n, 2)).
        Call after update(), every frame. The raw route is kept (dim) for comparison."""
        if self.geo is None or not self.geo.ready or path_xy is None or len(path_xy) < 2:
            self.snapped = False
            return
        self.odo_coords = self.metric_coords
        rel = np.asarray(path_xy, float) - self.geo.cmap.origin
        self.metric_coords = [tuple(p) for p in rel]
        self.x, self.y = float(rel[-1, 0]), float(rel[-1, 1])
        self.heading = heading
        self.snapped, self.snap_reliable = True, reliable

    def get_feature(self, coordinate_type="pixel"):
        """
        Returns the route as an OGC / GeoJSON standard LineString Feature dictionary.
        coordinate_type: 'pixel' for canvas pixel coords [[u, v], ...],
                         'metric' for local coordinates [[x, y], ...].
        """
        if coordinate_type == "wgs84" and not (self.geo is not None and self.geo.ready):
            coordinate_type = "pixel"          # no georeference yet: fall back
        if coordinate_type == "wgs84":
            xy = np.array(self.metric_coords, float) + self.geo.cmap.origin
            lon, lat = cl.xy_to_lonlat(xy[:, 0], xy[:, 1])
            coords = [[round(float(a), 7), round(float(b), 7)] for a, b in zip(lon, lat)]
        elif coordinate_type == "pixel" and self.pixel_coords:
            coords = [[int(round(p[0])), int(round(p[1]))] for p in self.pixel_coords]
        else:
            coords = [[round(p[0], 3), round(p[1], 3)] for p in self.metric_coords]

        heading_deg = math.degrees(self.heading) % 360.0

        return {
            "type": "Feature",
            "geometry": {
                "type": "LineString",
                "coordinates": coords
            },
            "properties": {
                "name": "Driven Route",
                "feature_type": "LineString",
                "coordinate_system": coordinate_type,
                "total_distance_m": round(self.total_dist, 2),
                "current_speed_kmh": round(self.current_speed_mps * 3.6, 1),
                "is_moving": self.is_moving,
                "num_vertices": len(coords),
                "current_heading_deg": round(heading_deg, 1),
                "current_position": coords[-1] if coords else [0, 0],
            }
        }

    def to_shapely(self, coordinate_type="pixel"):
        """Returns the route as a shapely.geometry.LineString."""
        if not HAS_SHAPELY:
            return None
        coords = self.pixel_coords if (coordinate_type == "pixel" and self.pixel_coords) else self.metric_coords
        if len(coords) < 2:
            return None
        return LineString(coords)

    def save_geojson(self, filepath, coordinate_type="pixel"):
        """Saves a GeoJSON FeatureCollection containing the route LineString and endpoints."""
        route_feature = self.get_feature(coordinate_type=coordinate_type)
        coords = route_feature["geometry"]["coordinates"]
        start_pt = coords[0] if coords else [0, 0]
        curr_pt = coords[-1] if coords else [0, 0]

        fc = {
            "type": "FeatureCollection",
            "features": [
                route_feature,
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": start_pt},
                    "properties": {"role": "start_point"}
                },
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": curr_pt},
                    "properties": {
                        "role": "current_position",
                        "speed_kmh": route_feature["properties"]["current_speed_kmh"],
                        "heading_deg": route_feature["properties"]["current_heading_deg"],
                        "total_distance_m": route_feature["properties"]["total_distance_m"]
                    }
                }
            ]
        }
        path = Path(filepath)
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w") as f:
            json.dump(fc, f, indent=2)
        return path

    def render(self):
        """Renders the pixel map showing the LineString route, markers, dynamic speed and HUD."""
        canvas = np.zeros((self.h, self.w, 3), dtype=np.uint8)
        canvas[:] = (24, 26, 28)  # sleek dark slate theme

        pts_m = np.array(self.metric_coords, dtype=np.float32)
        min_x, min_y = pts_m.min(axis=0)
        max_x, max_y = pts_m.max(axis=0)

        # Lookahead buffer along current heading
        ahead_x = self.x + 25.0 * math.sin(self.heading)
        ahead_y = self.y + 25.0 * math.cos(self.heading)
        min_x = min(min_x, ahead_x)
        max_x = max(max_x, ahead_x)
        min_y = min(min_y, ahead_y)
        max_y = max(max_y, ahead_y)

        target_cx = float((min_x + max_x) / 2.0)
        target_cy = float((min_y + max_y) / 2.0)
        span_x = max(float(max_x - min_x), 40.0)
        span_y = max(float(max_y - min_y), 40.0)

        avail_w = self.w - 2 * self.margin
        avail_h = self.h - 2 * self.margin
        target_scale = float(min(avail_w / span_x, avail_h / span_y))

        # Viewport exponential smoothing
        if not self.initialized_view:
            self.view_cx = target_cx
            self.view_cy = target_cy
            self.view_scale = target_scale
            self.initialized_view = True
        else:
            self.view_cx += 0.05 * (target_cx - self.view_cx)
            self.view_cy += 0.05 * (target_cy - self.view_cy)
            self.view_scale += 0.05 * (target_scale - self.view_scale)

        cx, cy, s = self.view_cx, self.view_cy, self.view_scale

        # Grid spacing
        target_grid_m = 75.0 / s
        pow10 = 10 ** math.floor(math.log10(max(target_grid_m, 1.0)))
        candidates = [1.0 * pow10, 2.0 * pow10, 5.0 * pow10, 10.0 * pow10]
        grid_m = min(candidates, key=lambda c: abs(c - target_grid_m))

        left_m = cx - (self.w / 2.0) / s
        right_m = cx + (self.w / 2.0) / s
        bottom_m = cy - (self.h / 2.0) / s
        top_m = cy + (self.h / 2.0) / s

        start_grid_x = math.floor(left_m / grid_m) * grid_m
        start_grid_y = math.floor(bottom_m / grid_m) * grid_m

        # Vectorized coordinate transform
        u_arr = np.round(self.w / 2.0 + (pts_m[:, 0] - cx) * s).astype(np.int32)
        v_arr = np.round(self.h / 2.0 - (pts_m[:, 1] - cy) * s).astype(np.int32)
        pts_px = np.column_stack([u_arr, v_arr])
        self.pixel_coords = pts_px.tolist()

        # Draw grid lines
        gx = start_grid_x
        while gx <= right_m:
            gu = int(round(self.w / 2.0 + (gx - cx) * s))
            if 0 <= gu < self.w:
                cv2.line(canvas, (gu, 0), (gu, self.h), (38, 42, 46), 1)
            gx += grid_m

        gy = start_grid_y
        while gy <= top_m:
            gv = int(round(self.h / 2.0 - (gy - cy) * s))
            if 0 <= gv < self.h:
                cv2.line(canvas, (0, gv), (self.w, gv), (38, 42, 46), 1)
            gy += grid_m

        # Street centerlines underneath the route (only those in view)
        if self.geo is not None:
            cm, (ox, oy) = self.geo.cmap, self.geo.cmap.origin
            for i in cm.in_box(left_m + ox, bottom_m + oy, right_m + ox, top_m + oy):
                xy = cm.coords[i]
                u = np.round(self.w / 2.0 + (xy[:, 0] - ox - cx) * s).astype(np.int32)
                v = np.round(self.h / 2.0 - (xy[:, 1] - oy - cy) * s).astype(np.int32)
                cv2.polylines(canvas, [np.column_stack([u, v]).reshape(-1, 1, 2)], False,
                              (96, 104, 112), 1, cv2.LINE_AA)

        # ML-matched route (green when the match agrees with the odometry, orange when it does not)
        if self.geo is not None and not self.snapped and self.ml_path is not None and len(self.ml_path) >= 2:
            ox, oy = self.geo.cmap.origin
            u = np.round(self.w / 2.0 + (self.ml_path[:, 0] - ox - cx) * s).astype(np.int32)
            v = np.round(self.h / 2.0 - (self.ml_path[:, 1] - oy - cy) * s).astype(np.int32)
            cv2.polylines(canvas, [np.column_stack([u, v]).reshape(-1, 1, 2)], False,
                          (80, 220, 80) if self.ml_reliable else (0, 150, 255), 3, cv2.LINE_AA)

        # Raw dead-reckoned route, dim, when the map is showing the street-matched route
        if self.snapped and self.odo_coords is not None and len(self.odo_coords) >= 2:
            o = np.array(self.odo_coords, np.float32)
            ou = np.round(self.w / 2.0 + (o[:, 0] - cx) * s).astype(np.int32)
            ov = np.round(self.h / 2.0 - (o[:, 1] - cy) * s).astype(np.int32)
            cv2.polylines(canvas, [np.column_stack([ou, ov]).reshape(-1, 1, 2)], False, (110, 80, 50), 1, cv2.LINE_AA)

        # Draw LineString path
        if len(pts_px) >= 2:
            # Polyline glow / outer line
            cv2.polylines(canvas, [pts_px.reshape(-1, 1, 2)], isClosed=False,
                          color=(140, 90, 0), thickness=5, lineType=cv2.LINE_AA)
            # Main LineString polyline
            line_color = (0, 170, 255) if (self.snapped and not self.snap_reliable) else (255, 210, 30)
            cv2.polylines(canvas, [pts_px.reshape(-1, 1, 2)], isClosed=False,
                          color=line_color, thickness=2, lineType=cv2.LINE_AA)

            # Periodic vertex breadcrumbs
            step_crumb = max(1, len(pts_px) // 25)
            for idx in range(0, len(pts_px), step_crumb):
                cv2.circle(canvas, tuple(pts_px[idx]), 2, (200, 240, 255), -1, lineType=cv2.LINE_AA)

        # Start Marker
        start_u, start_v = pts_px[0]
        if 0 <= start_u < self.w and 0 <= start_v < self.h:
            cv2.circle(canvas, (start_u, start_v), 7, (40, 200, 80), -1, lineType=cv2.LINE_AA)
            cv2.circle(canvas, (start_u, start_v), 11, (60, 240, 100), 1, lineType=cv2.LINE_AA)
            cv2.putText(canvas, "START", (start_u + 12, start_v + 5),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.45, (80, 240, 120), 1, cv2.LINE_AA)

        # Vehicle Position & Direction Arrow
        curr_u, curr_v = pts_px[-1]
        vehicle_color = (0, 220, 255) if self.is_moving else (0, 120, 255)
        cv2.circle(canvas, (curr_u, curr_v), 6, vehicle_color, -1, lineType=cv2.LINE_AA)
        cv2.circle(canvas, (curr_u, curr_v), 10, (255, 255, 255) if self.is_moving else (120, 120, 120), 2, lineType=cv2.LINE_AA)

        arrow_len, arrow_base = 18.0, 7.0
        sin_h, cos_h = math.sin(self.heading), math.cos(self.heading)
        tip = (int(round(curr_u + arrow_len * sin_h)),
               int(round(curr_v - arrow_len * cos_h)))
        left_c = (int(round(curr_u - (arrow_len * 0.4) * sin_h - arrow_base * cos_h)),
                  int(round(curr_v + (arrow_len * 0.4) * cos_h - arrow_base * sin_h)))
        right_c = (int(round(curr_u - (arrow_len * 0.4) * sin_h + arrow_base * cos_h)),
                   int(round(curr_v + (arrow_len * 0.4) * cos_h + arrow_base * sin_h)))

        arrow_poly = np.array([tip, left_c, right_c], dtype=np.int32)
        cv2.fillPoly(canvas, [arrow_poly], vehicle_color, lineType=cv2.LINE_AA)
        cv2.polylines(canvas, [arrow_poly], True, (0, 60, 140), 1, lineType=cv2.LINE_AA)

        if not self.is_moving:
            cv2.putText(canvas, "STOPPED", (curr_u + 14, curr_v - 6),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.42, (0, 140, 255), 1, cv2.LINE_AA)

        # HUD Panel (Top-Left)
        panel_w, panel_h = 320, 150
        overlay = canvas.copy()
        cv2.rectangle(overlay, (15, 15), (15 + panel_w, 15 + panel_h), (12, 14, 16), -1)
        cv2.addWeighted(overlay, 0.85, canvas, 0.15, 0, canvas)
        cv2.rectangle(canvas, (15, 15), (15 + panel_w, 15 + panel_h), (60, 70, 80), 1)

        heading_deg = math.degrees(self.heading) % 360.0
        speed_kmh = self.current_speed_mps * 3.6
        speed_str = f"{speed_kmh:4.1f} km/h ({self.current_speed_mps:4.1f} m/s)"
        status_str = "MOVING" if self.is_moving else "STOPPED"
        status_color = (80, 240, 120) if self.is_moving else (0, 140, 255)

        cv2.putText(canvas, "PIXEL ROUTE MAP", (25, 38),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1, cv2.LINE_AA)
        cv2.putText(canvas, "Format: LineString Feature", (25, 58),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 215, 255), 1, cv2.LINE_AA)
        
        cv2.putText(canvas, f"Speed: {speed_str}", (25, 80),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (240, 240, 240), 1, cv2.LINE_AA)
        cv2.putText(canvas, f"[{status_str}]", (245, 80),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.42, status_color, 1, cv2.LINE_AA)

        cv2.putText(canvas, f"Distance: {self.total_dist:.1f} m", (25, 102),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (220, 220, 220), 1, cv2.LINE_AA)
        cv2.putText(canvas, f"Heading: {heading_deg:.1f} deg", (25, 122),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (220, 220, 220), 1, cv2.LINE_AA)
        cv2.putText(canvas, f"Vertices: {len(pts_px)} pts  |  Scale: {s:.2f} px/m", (25, 142),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.42, (180, 180, 180), 1, cv2.LINE_AA)

        if self.road_text:
            cv2.putText(canvas, self.road_text, (15, self.h - 18),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.5, (120, 220, 255), 1, cv2.LINE_AA)
        if self.ml_text:
            cv2.putText(canvas, self.ml_text, (15, self.h - 40), cv2.FONT_HERSHEY_SIMPLEX, 0.5,
                        (80, 220, 80) if self.ml_reliable else (0, 150, 255), 1, cv2.LINE_AA)

        # Compass Rose (Top-Right)
        compass_cx, compass_cy = self.w - 45, 45
        cv2.circle(canvas, (compass_cx, compass_cy), 22, (32, 36, 40), -1)
        cv2.circle(canvas, (compass_cx, compass_cy), 22, (70, 80, 90), 1)
        cv2.arrowedLine(canvas, (compass_cx, compass_cy + 12), (compass_cx, compass_cy - 12),
                        (50, 120, 255), 2, tipLength=0.35)
        cv2.putText(canvas, "N", (compass_cx - 5, compass_cy - 14),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.4, (255, 255, 255), 1, cv2.LINE_AA)

        # Scale Bar (Bottom-Right)
        bar_len_m = grid_m
        bar_len_px = int(round(bar_len_m * s))
        if bar_len_px > 0:
            bar_x1 = self.w - 30
            bar_x0 = bar_x1 - bar_len_px
            bar_y = self.h - 25
            cv2.line(canvas, (bar_x0, bar_y), (bar_x1, bar_y), (220, 220, 220), 2)
            cv2.line(canvas, (bar_x0, bar_y - 4), (bar_x0, bar_y + 4), (220, 220, 220), 2)
            cv2.line(canvas, (bar_x1, bar_y - 4), (bar_x1, bar_y + 4), (220, 220, 220), 2)
            scale_lbl = f"{int(bar_len_m)} m" if bar_len_m >= 1 else f"{bar_len_m:.1f} m"
            (tw, _), _ = cv2.getTextSize(scale_lbl, cv2.FONT_HERSHEY_SIMPLEX, 0.4, 1)
            cv2.putText(canvas, scale_lbl, (bar_x0 + (bar_len_px - tw) // 2, bar_y - 6),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.4, (220, 220, 220), 1, cv2.LINE_AA)

        return canvas


def path_on_ground(kappa, theta=0.0, s_max=120.0, n=160):
    """Ribbon edges on the ground. Curvature fades as exp(-s / RIBBON_KAPPA_DECAY_M), so the
    heading change ahead saturates at kappa * decay instead of growing without bound."""
    s = np.linspace(0, s_max, n)
    ds = np.diff(s, prepend=0.0)
    L = RIBBON_KAPPA_DECAY_M
    phi = theta + kappa * L * (1 - np.exp(-s / L))   # heading (+ = right) at arc length s
    pm = np.concatenate([[0.0], 0.5 * (phi[1:] + phi[:-1])])
    cx = np.cumsum(ds * np.sin(pm)) + PATH_OFFSET_X
    cz = np.cumsum(ds * np.cos(pm))
    nx, nz = np.cos(phi), -np.sin(phi)               # unit normal pointing right
    hw = PATH_WIDTH_M / 2
    left = np.stack([cx - hw * nx, cz - hw * nz], 1)
    right = np.stack([cx + hw * nx, cz + hw * nz], 1)
    keep = (cz >= Z_NEAR * 0.98) & (cz <= Z_FAR)
    return left[keep], right[keep]


def draw_path(img, kappa, theta=0.0):
    left_g, right_g = path_on_ground(kappa, theta)
    if len(left_g) < 2:
        return
    left, right = transform(left_g, G2I), transform(right_g, G2I)

    both = np.concatenate([left, right])
    x0, y0 = np.floor(both.min(axis=0)).astype(int) - 2
    x1, y1 = np.ceil(both.max(axis=0)).astype(int) + 3
    x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, img.shape[1]), min(y1, img.shape[0])
    if x1 <= x0 or y1 <= y0:
        return
    shift = np.array([x0, y0])
    mask = np.zeros((y1 - y0, x1 - x0), np.uint8)
    n = len(left)
    for i in range(n - 1):
        a = ALPHA_NEAR + (ALPHA_FAR - ALPHA_NEAR) * i / (n - 1)
        quad = np.round(np.array([left[i], left[i + 1], right[i + 1], right[i]]) - shift)
        cv2.fillConvexPoly(mask, quad.astype(np.int32), int(a * 255))
    a = mask[..., None].astype(np.float32) / 255
    roi = img[y0:y1, x0:x1].astype(np.float32)
    img[y0:y1, x0:x1] = (roi * (1 - a) + np.array(PATH_COLOR, np.float32) * a).astype(np.uint8)

    for edge in (left, right):
        cv2.polylines(img, [np.round(edge).astype(np.int32)], False, EDGE_COLOR, 2, cv2.LINE_AA)


def draw_lane_lines(img, lane):
    """Overlay the fitted paint stripes (green) on the camera view."""
    for line in lane.lines:
        px = transform(line["pts"], G2I)
        cv2.polylines(img, [np.round(px).astype(np.int32)], False, (80, 255, 80), 3, cv2.LINE_AA)


def draw_bev_inset(img, clean, ego, kappa, theta=0.0):
    bev = cv2.warpPerspective(clean, I2B, (BEV_W, BEV_H))
    left, right = path_on_ground(kappa, theta)
    for edge in (left, right):
        if len(edge) >= 2:
            pts = ground_to_bev(edge[:, 0], edge[:, 1])
            cv2.polylines(bev, [np.round(pts).astype(np.int32)], False, PATH_COLOR, 2, cv2.LINE_AA)
    if len(ego.pts):
        for x, y in transform(ego.pts.reshape(-1, 2), I2B):
            if 0 <= x < BEV_W and 0 <= y < BEV_H:
                cv2.circle(bev, (int(x), int(y)), 2, (0, 255, 255), -1)
    x0, y0 = W - BEV_W - 20, 20
    cv2.rectangle(img, (x0 - 2, y0 - 2), (x0 + BEV_W + 2, y0 + BEV_H + 2), (255, 255, 255), 2)
    img[y0:y0 + BEV_H, x0:x0 + BEV_W] = bev


def draw_hud(img, ego, kappa):
    radius = "straight" if abs(kappa) < 1e-4 else f"R={1 / abs(kappa):.0f} m {'right' if kappa > 0 else 'left'}"
    speed_tag = f"speed {ego.speed_kmh:4.1f} km/h" if ego.step >= 0.005 else "speed 0.0 km/h [STOPPED]"
    text = f"{speed_tag}  curvature {kappa * 1000:+.1f} /km  {radius}  corners {len(ego.pts)} (used {ego.n_used})  paint {ego.lane.n_lines}"
    (tw, th), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, 0.8, 2)
    cv2.rectangle(img, (10, 10), (30 + tw, 52 + th - 20), (0, 0, 0), -1)
    cv2.putText(img, text, (20, 42), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2, cv2.LINE_AA)


def process_frame(frame, ego, show_bev=True, show_corners=False, status=None):
    img = cv2.resize(frame, (W, H), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    ego.update(gray)
    ego.lane.update(img, ego.step)
    kappa = ego.kappa

    clean = img.copy() if show_bev else None
    draw_path(img, kappa, ego.theta)
    draw_lane_lines(img, ego.lane)
    if show_corners:
        for x, y in ego.pts.reshape(-1, 2):
            cv2.circle(img, (int(x), int(y)), 3, (0, 255, 255), -1)
    if show_bev:
        draw_bev_inset(img, clean, ego, kappa, ego.theta)
    draw_hud(img, ego, kappa)
    if status:                        # a string, or a list of (text, bgr colour) lines
        lines = [(status, (120, 220, 255))] if isinstance(status, str) else status
        y = 58
        for text, color in lines:
            (tw, _), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, 0.8, 2)
            cv2.rectangle(img, (10, y), (30 + tw, y + 38), (0, 0, 0), -1)
            cv2.putText(img, text, (20, y + 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, color, 2, cv2.LINE_AA)
            y += 40
    return img


def frame_reader(vid, q):
    while True:
        ret, frame = vid.read()
        q.put(frame if ret else None)
        if not ret:
            return


class OdometryBinner:
    """Turns per-frame odometry (yaw, step) into the matcher's 5 m observation bins:
    heading change, seconds stopped, and speed, over *odometric* distance."""

    def __init__(self, fps, skip_m=ML_SKIP_M):
        self.fps = fps
        self.reset(skip_m)

    def reset(self, skip_m=0.0):
        self.skip_m, self.cum, self.heading = skip_m, 0.0, 0.0
        self.started = skip_m <= 0
        self.next_edge = mm.BIN_M if HAS_ML else 5.0
        self.heading_at, self.frames, self.stopped = 0.0, 0, 0

    @property
    def since_bin_m(self):
        """Odometric metres driven since the last completed bin."""
        return max(0.0, self.cum - (self.next_edge - mm.BIN_M)) if self.started else 0.0

    def push(self, yaw, step):
        """Feed one frame; returns a list of completed (dH, dwell_s, speed_mps) bins."""
        self.cum += step
        self.heading += yaw
        if not self.started:
            if self.cum >= self.skip_m:
                self.started = True
                self.heading_at, self.frames, self.stopped = self.heading, 0, 0
                self.next_edge = self.skip_m + mm.BIN_M
            return []
        self.frames += 1
        self.stopped += step < ML_STOP_STEP
        if self.cum < self.next_edge:
            return []
        secs = max(self.frames / self.fps, 1e-3)
        out = [(self.heading - self.heading_at, self.stopped / self.fps, mm.BIN_M / secs)]
        self.heading_at, self.frames, self.stopped = self.heading, 0, 0
        self.next_edge += mm.BIN_M
        return out


def load_matcher(geo):
    """Build the ML street matcher on the centerline network, or return (None, None)."""
    if not (USE_ML_MATCHER and HAS_ML and geo is not None):
        return None, None
    try:
        mode, scorer = MATCHER_MODE, None
        if mode != "gauss":
            if MATCHER_MODEL.exists():
                scorer = mm.load_scorer(MATCHER_MODEL)
            else:
                print(f"ML matcher: {MATCHER_MODEL} not found (run train_matcher.py) - using the Gaussian scorer")
                mode = "gauss"
        g = rg.RoadGraph(geo.cmap)
        matcher = mm.BeamMatcher(g, scorer, beam=MATCHER_BEAM)
        matcher.start(geo.cmap.origin, 60.0, mode)
        print(f"ML matcher ready: mode={mode}, {g.n_nodes} nodes / {g.n_edges} directed edges")
        return matcher, g
    except Exception as err:
        print(f"ML matcher disabled: {err}")
        return None, None



def ml_status(matcher, g):
    """(text, colour, reliable) describing the matcher's current street estimate."""
    n = matcher.n_bins
    if n == 0:
        return f"ML street: waiting for the first {ML_SKIP_M:.0f} m of driving", (200, 200, 200), False
    de, s, k, _ = matcher.current()
    name, limit = g.names[de // 2], g.limit[de] / rg.MPH
    hdg = math.degrees(g.bearing(de, s)) % 360
    if n < mm.WINDOW:
        return f"ML street: warming up ({n}/{mm.WINDOW} bins) - guess {name}", (200, 200, 200), False
    rms = matcher.recent_residual_rms()
    at_edge = k <= matcher.ks.min() + 1e-9 or k >= matcher.ks.max() - 1e-9
    if rms < ML_MAX_RESID and not at_edge:
        return (f"ML street: {name}  limit {limit:.0f} mph  heading {hdg:.0f} deg  "
                f"(fit err {math.degrees(rms):.0f} deg, scale {k:.2f})"), (80, 230, 80), True
    why = f"heading err {math.degrees(rms):.0f} deg" + (", scale at limit" if at_edge else "")
    return f"ML street: {name}?  UNRELIABLE ({why})", (0, 150, 255), False


def save_ml_geojson(path, matcher, g, reliable):
    """Write the ML-matched route as a WGS84 LineString (with a reliability flag)."""
    if matcher is None or matcher.n_bins < 2:
        return None
    de, s = matcher.path()
    xy = g.position(de, s)
    lon, lat = cl.xy_to_lonlat(xy[:, 0], xy[:, 1])
    feature = {"type": "Feature",
               "geometry": {"type": "LineString",
                            "coordinates": [[round(float(a), 7), round(float(b), 7)] for a, b in zip(lon, lat)]},
               "properties": {"name": "ML map-matched route", "reliable": bool(reliable),
                              "mode": matcher.mode, "distance_scale": matcher.current()[2],
                              "heading_error_deg": round(math.degrees(matcher.recent_residual_rms()), 1)}}
    path = Path(path)
    path.write_text(json.dumps({"type": "FeatureCollection", "features": [feature]}))
    return path


def load_geo():
    """Georeference against the street centerlines, or return None (with a message)."""
    if not (USE_CENTERLINES and HAS_CENTERLINES):
        return None
    try:
        latlon = START_LATLON or cl.read_video_gps(VIDEO_PATH)
        if latlon is None:
            print("Centerlines: no GPS tag in the video - set START_LATLON to enable them.")
            return None
        cmap = cl.CenterlineMap(latlon[0], latlon[1], radius_m=CENTERLINE_RADIUS_M)
        print(f"Centerlines: {len(cmap)} segments within {CENTERLINE_RADIUS_M:.0f} m of "
              f"{latlon[0]:.5f}, {latlon[1]:.5f}")
        return cl.GeoRegistration(cmap, h0=START_HEADING_DEG, k=DISTANCE_SCALE)
    except Exception as err:          # missing shapefile, unreadable data, ...
        print(f"Centerlines disabled: {err}")
        return None


def geo_status(geo, ego, speed_mps):
    """One-line summary: street, speed limit vs estimated speed, compass heading, offset."""
    if not geo.ready:
        msg = "centerlines: drive ~40 m to fit heading"
        return msg, msg
    x, y = geo.to_map(ego.x, ego.y)
    hdg = geo.heading(ego.heading)
    road = geo.road_at(x, y)
    if road is None:
        msg = f"heading {hdg:.0f} deg | no mapped street within 40 m"
        return msg, msg
    info, dist, bearing = road
    diff = cl.angle_diff(hdg, bearing)
    if abs(diff) > 90:                # road axis has no direction: compare modulo 180
        diff -= math.copysign(180.0, diff)
    short = f"{info['name']}  limit {info['speed_limit_mph']} mph  heading {hdg:.0f} deg"
    long = (f"{info['name']}  limit {info['speed_limit_mph']} mph (est {speed_mps * 2.237:.0f})  "
            f"heading {hdg:.0f} deg ({diff:+.0f} vs road)  {dist:.0f} m off centerline")
    return long, short


def main():
    vid = cv2.VideoCapture(VIDEO_PATH)
    frame_count = int(vid.get(cv2.CAP_PROP_FRAME_COUNT))
    fps = vid.get(cv2.CAP_PROP_FPS)
    print(f"Frame count: {frame_count}, FPS: {fps}")

    # Main video frame window
    cv2.namedWindow("Frame", cv2.WINDOW_NORMAL)
    cv2.resizeWindow("Frame", *WINDOW_SIZE)

    # Separate real-time LineString pixel route map window
    cv2.namedWindow("Route Map", cv2.WINDOW_NORMAL)
    cv2.resizeWindow("Route Map", *MAP_WINDOW_SIZE)

    q = queue.Queue(maxsize=8)
    threading.Thread(target=frame_reader, args=(vid, q), daemon=True).start()

    ego = EgoMotion(fps)
    geo = load_geo()
    route_map = PixelRouteMap(width=MAP_WINDOW_SIZE[0], height=MAP_WINDOW_SIZE[1], geo=geo)
    matcher, road_graph = load_matcher(geo)
    binner = OdometryBinner(fps) if matcher is not None else None
    ml_reliable, ml_bins_seen = False, 0

    show_bev, show_corners = True, False
    n = 0
    data_dir = Path(__file__).resolve().parent.parent / "data"
    default_geojson_path = data_dir / "route.geojson"
    ml_geojson_path = data_dir / "matched_route_live.geojson"
    status, announced = None, False

    while True:
        frame = q.get()
        if frame is None:
            print(f"Stopped at frame {n} of {frame_count}")
            break
        n += 1

        # Process driving video frame (updates ego speed, yaw, and curvature)
        processed_frame = process_frame(frame, ego, show_bev, show_corners, status)
        cv2.imshow("Frame", processed_frame)

        # Fit the start heading / distance scale to the street network as the car drives
        if geo is not None:
            geo.add(ego.yaw, ego.step)
            if geo.locked and not announced and geo.last_fit:
                announced, f = True, geo.last_fit
                print(f"Centerline fit locked after {f['length_m']:.0f} m: start heading {geo.h0:.0f} deg, "
                      f"distance scale {geo.k:.2f}, mean offset {f['cost']:.1f} m "
                      f"(next best: {f['rival_h0']:.0f} deg at {f['rival_cost']:.1f} m)")

        # Update and render route map in separate window with dynamic speed
        route_map.update(ego)
        if geo is not None:
            geo_text, route_map.road_text = geo_status(geo, ego, route_map.current_speed_mps)
            status = [(geo_text, (120, 220, 255))]

        # ML street matcher: feed completed 5 m odometry bins, then read the leading hypothesis
        if matcher is not None:
            for dh, dw, sp in binner.push(ego.yaw, ego.step):
                matcher.step(dh, dw, sp)
            ml_text, ml_color, ml_reliable = ml_status(matcher, road_graph)
            status = (status or []) + [(ml_text, ml_color)]
            route_map.ml_text, route_map.ml_reliable = ml_text, ml_reliable
            if matcher.n_bins != ml_bins_seen:          # route changes only when a bin completes
                ml_bins_seen = matcher.n_bins
                if ml_bins_seen:
                    route_map.ml_path = road_graph.position(*matcher.path())
            if ROUTE_SNAP_TO_ML and matcher.n_bins >= mm.WINDOW and route_map.ml_path is not None:
                de, s_off, k, _ = matcher.current()      # advance the head along the street between bins
                head = road_graph.position(de, min(s_off + k * binner.since_bin_m, road_graph.dlen[de]))
                route_map.set_snap(np.vstack([route_map.ml_path, head]),
                                   road_graph.bearing(de, s_off), ml_reliable)
        map_img = route_map.render()
        cv2.imshow("Route Map", map_img)

        key = cv2.waitKey(1) & 0xFF
        if key == ord("q"):
            break
        elif key == ord("b"):
            show_bev = not show_bev
        elif key == ord("c"):
            show_corners = not show_corners
        elif key == ord("r"):
            if geo is not None and geo.ready:
                # restart the route here: new map origin = current map position and heading
                geo.start = np.array(geo.to_map(ego.x, ego.y))
                geo.h0 = geo.heading(ego.heading)
                geo.locked = True
            if matcher is not None:               # restart matching from where it thinks we are
                try:
                    matcher.start(matcher.current()[3], 60.0, matcher.mode)
                    binner.reset(0.0)
                    ml_bins_seen, route_map.ml_path = 0, None
                except ValueError:
                    pass
            ego.reset_pose()          # the route map reads the pose from ego, so reset both
            route_map.reset()
            print("Route reset to the current position.")
        elif key == ord("s"):
            saved = route_map.save_geojson(default_geojson_path, coordinate_type="wgs84")
            print(f"Manually saved route LineString feature to: {saved}")
            ml_saved = save_ml_geojson(ml_geojson_path, matcher, road_graph, ml_reliable)
            if ml_saved:
                print(f"Saved ML-matched route to: {ml_saved}")

    # Auto-save route LineString on completion (WGS84 lon/lat when georeferenced, else pixels)
    saved_path = route_map.save_geojson(default_geojson_path, coordinate_type="wgs84")
    feat = route_map.get_feature(coordinate_type="wgs84")
    print("\n--- Route Summary ---")
    print(f"Total distance: {route_map.total_dist:.2f} m ({route_map.total_dist / 1000.0:.3f} km)")
    print(f"LineString vertices: {len(feat['geometry']['coordinates'])} points")
    print(f"GeoJSON feature saved to: {saved_path}")
    ml_saved = save_ml_geojson(ml_geojson_path, matcher, road_graph, ml_reliable)
    if ml_saved:
        verdict = "reliable" if ml_reliable else "UNRELIABLE at the end of the drive"
        print(f"ML-matched route saved to: {ml_saved} ({verdict})")

    cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
