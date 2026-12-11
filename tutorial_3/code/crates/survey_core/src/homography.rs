use nalgebra::{Matrix3, Vector3};
use serde::{Deserialize, Serialize};

/// Camera intrinsics and vehicle mounting extrinsics for planar BEV projection.
///
/// Vehicle body ground frame convention (ISO 8855):
/// - +X: forward along vehicle longitudinal axis
/// - +Y: left lateral axis
/// - +Z: upward road-plane normal (road plane sits at Z = 0, camera at Z = mounting_height_m)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CameraCalibration {
    /// Camera optical center height above the road surface in meters.
    pub mounting_height_m: f64,
    /// Downward pitch below horizontal in degrees (positive = tilted toward road).
    pub pitch_deg: f64,
    /// Roll around vehicle +X forward axis in degrees.
    pub roll_deg: f64,
    /// Yaw around vehicle +Z upward axis in degrees.
    pub yaw_deg: f64,
    /// Horizontal focal length in pixels for `image_width`.
    pub fx: f64,
    /// Vertical focal length in pixels for `image_height`.
    pub fy: f64,
    /// Principal point X in pixels.
    pub cx: f64,
    /// Principal point Y in pixels.
    pub cy: f64,
    /// Reference analysis image width in pixels.
    pub image_width: u32,
    /// Reference analysis image height in pixels.
    pub image_height: u32,
}

impl Default for CameraCalibration {
    /// Defaults tuned for Google Pixel 7 main rear wide camera (~75 deg HFOV) downsampled to 640x360.
    fn default() -> Self {
        Self {
            mounting_height_m: 1.35,
            pitch_deg: 8.5,
            roll_deg: 0.0,
            yaw_deg: 0.0,
            fx: 425.0,
            fy: 425.0,
            cx: 320.0,
            cy: 180.0,
            image_width: 640,
            image_height: 360,
        }
    }
}

impl CameraCalibration {
    /// Returns intrinsics proportionally scaled if incoming frames differ from reference dimensions.
    pub fn scaled_to(&self, width: u32, height: u32) -> Self {
        if width == self.image_width && height == self.image_height {
            return self.clone();
        }
        let sx = width as f64 / (self.image_width.max(1) as f64);
        let sy = height as f64 / (self.image_height.max(1) as f64);
        Self {
            fx: self.fx * sx,
            fy: self.fy * sy,
            cx: self.cx * sx,
            cy: self.cy * sy,
            image_width: width,
            image_height: height,
            ..self.clone()
        }
    }
}

/// Precomputed 3x3 planar homography mapping image pixels <-> vehicle ground plane (Z = 0).
#[derive(Debug, Clone)]
pub struct PlanarHomography {
    pub calibration: CameraCalibration,
    pub h_img_to_gnd: Matrix3<f64>,
    pub h_gnd_to_img: Matrix3<f64>,
}

impl PlanarHomography {
    /// Builds `H_img_to_gnd` and its inverse from camera calibration.
    pub fn from_calibration(cal: CameraCalibration) -> Result<Self, String> {
        if cal.mounting_height_m <= 0.1 || !cal.mounting_height_m.is_finite() {
            return Err("mounting_height_m must be > 0.1 m".to_string());
        }
        if cal.fx <= 1.0 || cal.fy <= 1.0 || !cal.fx.is_finite() || !cal.fy.is_finite() {
            return Err("focal lengths fx, fy must be > 1.0 px".to_string());
        }
        if cal.image_width < 32 || cal.image_height < 32 {
            return Err("image dimensions must be >= 32x32".to_string());
        }

        let k_inv = Matrix3::new(
            1.0 / cal.fx,
            0.0,
            -cal.cx / cal.fx,
            0.0,
            1.0 / cal.fy,
            -cal.cy / cal.fy,
            0.0,
            0.0,
            1.0,
        );

        // Camera (+X right, +Y down, +Z forward) -> Vehicle (+X fwd, +Y left, +Z up)
        let r_base = Matrix3::new(
            0.0, 0.0, 1.0, // +Z_cam -> +X_veh
            -1.0, 0.0, 0.0, // +X_cam -> -Y_veh
            0.0, -1.0, 0.0, // +Y_cam -> -Z_veh
        );

        let roll = cal.roll_deg.to_radians();
        let pitch = cal.pitch_deg.to_radians();
        let yaw = cal.yaw_deg.to_radians();

        let (sr, cr) = roll.sin_cos();
        let (sp, cp) = pitch.sin_cos();
        let (sy, cy) = yaw.sin_cos();

        let r_x = Matrix3::new(1.0, 0.0, 0.0, 0.0, cr, -sr, 0.0, sr, cr);
        // Positive rotation about +Y_veh pitches optical axis (+X_veh) downward toward -Z_veh.
        let r_y = Matrix3::new(cp, 0.0, sp, 0.0, 1.0, 0.0, -sp, 0.0, cp);
        let r_z = Matrix3::new(cy, -sy, 0.0, sy, cy, 0.0, 0.0, 0.0, 1.0);

        let r_veh_cam = r_z * r_y * r_x * r_base;
        let h_scale = Matrix3::new(
            cal.mounting_height_m,
            0.0,
            0.0,
            0.0,
            cal.mounting_height_m,
            0.0,
            0.0,
            0.0,
            -1.0,
        );

        let h_img_to_gnd = h_scale * r_veh_cam * k_inv;
        let h_gnd_to_img = h_img_to_gnd
            .try_inverse()
            .ok_or_else(|| "Singular planar homography matrix".to_string())?;

        Ok(Self {
            calibration: cal,
            h_img_to_gnd,
            h_gnd_to_img,
        })
    }

    /// Projects image pixel `(u, v)` onto vehicle ground plane `(x_fwd_m, y_left_m)`.
    /// Returns `None` if the ray points above or parallel to the horizon.
    #[inline]
    pub fn project_pixel_to_ground(&self, u: f64, v: f64) -> Option<(f64, f64)> {
        let p = self.h_img_to_gnd * Vector3::new(u, v, 1.0);
        if p.z <= 1e-6 || !p.z.is_finite() {
            return None;
        }
        Some((p.x / p.z, p.y / p.z))
    }

    /// Projects vehicle ground coordinate `(x_fwd_m, y_left_m)` into image pixel `(u, v)`.
    #[inline]
    pub fn project_ground_to_pixel(&self, x_fwd: f64, y_left: f64) -> Option<(f64, f64)> {
        let p = self.h_gnd_to_img * Vector3::new(x_fwd, y_left, 1.0);
        if p.z <= 1e-6 || !p.z.is_finite() {
            return None;
        }
        Some((p.x / p.z, p.y / p.z))
    }

    /// Estimates the horizon image row (`v`) at the principal point `u = cx`.
    pub fn horizon_v(&self) -> f64 {
        // Vanishing line satisfies row3(H) * [cx, v, 1]^T = 0
        let a = self.h_img_to_gnd[(2, 0)];
        let b = self.h_img_to_gnd[(2, 1)];
        let c = self.h_img_to_gnd[(2, 2)];
        if b.abs() < 1e-9 {
            0.0
        } else {
            -(a * self.calibration.cx + c) / b
        }
    }

    /// Returns `h_img_to_gnd` in row-major order for diagnostics.
    pub fn matrix_row_major(&self) -> [f64; 9] {
        let m = &self.h_img_to_gnd;
        [
            m[(0, 0)],
            m[(0, 1)],
            m[(0, 2)],
            m[(1, 0)],
            m[(1, 1)],
            m[(1, 2)],
            m[(2, 0)],
            m[(2, 1)],
            m[(2, 2)],
        ]
    }
}

/// Tuning parameters for Shi-Tomasi + Pyramidal Lucas-Kanade + ground-plane SE(2) RANSAC.
#[derive(Debug, Clone)]
pub struct VoConfig {
    pub max_features: usize,
    pub grid_cols: usize,
    pub grid_rows: usize,
    pub min_eigen_threshold: f64,
    pub klt_window_radius: i32,
    pub klt_iterations: usize,
    pub max_znssd: f64,
    pub ransac_iterations: usize,
    pub ransac_inlier_dist_m: f64,
    pub min_ground_x_m: f64,
    pub max_ground_x_m: f64,
    pub max_ground_abs_y_m: f64,
}

impl Default for VoConfig {
    fn default() -> Self {
        Self {
            max_features: 64,
            grid_cols: 12,
            grid_rows: 6,
            min_eigen_threshold: 65.0,
            klt_window_radius: 4,
            klt_iterations: 8,
            max_znssd: 0.35,
            ransac_iterations: 48,
            ransac_inlier_dist_m: 0.16,
            min_ground_x_m: 2.0,
            max_ground_x_m: 38.0,
            max_ground_abs_y_m: 10.0,
        }
    }
}

/// Planar vehicle displacement estimated between consecutive frames on the Z = 0 road plane.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VoMeasurement {
    pub dx_fwd_m: f64,
    pub dy_lat_m: f64,
    pub d_yaw_rad: f64,
    pub tracked_count: usize,
    pub inlier_count: usize,
    pub residual_m: f64,
    pub confidence: f64,
}

#[derive(Debug, Clone, Copy)]
struct KeyPoint {
    u: f64,
    v: f64,
    score: f64,
}

#[derive(Debug, Clone)]
struct ImagePyramid {
    width: usize,
    height: usize,
    levels: [Vec<u8>; 3],
    dims: [(usize, usize); 3],
}

impl ImagePyramid {
    fn new(width: usize, height: usize) -> Self {
        let w1 = (width / 2).max(1);
        let h1 = (height / 2).max(1);
        let w2 = (w1 / 2).max(1);
        let h2 = (h1 / 2).max(1);
        Self {
            width,
            height,
            levels: [
                vec![0; width * height],
                vec![0; w1 * h1],
                vec![0; w2 * h2],
            ],
            dims: [(width, height), (w1, h1), (w2, h2)],
        }
    }

    fn fill_from(&mut self, luma: &[u8], width: usize, height: usize) {
        if self.width != width || self.height != height {
            *self = Self::new(width, height);
        }
        let [l0, l1, l2] = &mut self.levels;
        l0.copy_from_slice(&luma[..width * height]);
        Self::downsample_2x(l0, self.dims[0], l1, self.dims[1]);
        Self::downsample_2x(l1, self.dims[1], l2, self.dims[2]);
    }

    fn downsample_2x(
        src: &[u8],
        (sw, sh): (usize, usize),
        dst: &mut [u8],
        (dw, dh): (usize, usize),
    ) {
        for y in 0..dh {
            let sy0 = (y * 2).min(sh - 1);
            let sy1 = (sy0 + 1).min(sh - 1);
            let row0 = sy0 * sw;
            let row1 = sy1 * sw;
            let drow = y * dw;
            for x in 0..dw {
                let sx0 = (x * 2).min(sw - 1);
                let sx1 = (sx0 + 1).min(sw - 1);
                let sum = src[row0 + sx0] as u16
                    + src[row0 + sx1] as u16
                    + src[row1 + sx0] as u16
                    + src[row1 + sx1] as u16;
                dst[drow + x] = ((sum + 2) >> 2) as u8;
            }
        }
    }
}

/// Deterministic planar visual odometry pipeline:
/// Shi-Tomasi road-ROI corners -> 3-level pyramidal KLT -> homography projection -> 2D SE(2) RANSAC.
pub struct PlanarVisualOdometry {
    homography: PlanarHomography,
    config: VoConfig,
    prev_pyramid: Option<ImagePyramid>,
    curr_pyramid: ImagePyramid,
    prev_keypoints: Vec<KeyPoint>,
}

impl PlanarVisualOdometry {
    pub fn new(homography: PlanarHomography, config: VoConfig) -> Self {
        let w = homography.calibration.image_width as usize;
        let h = homography.calibration.image_height as usize;
        Self {
            homography,
            config,
            prev_pyramid: None,
            curr_pyramid: ImagePyramid::new(w, h),
            prev_keypoints: Vec::new(),
        }
    }

    pub fn homography(&self) -> &PlanarHomography {
        &self.homography
    }

    pub fn update_calibration(&mut self, cal: CameraCalibration) -> Result<(), String> {
        self.homography = PlanarHomography::from_calibration(cal)?;
        self.prev_pyramid = None;
        self.prev_keypoints.clear();
        Ok(())
    }

    pub fn reset(&mut self) {
        self.prev_pyramid = None;
        self.prev_keypoints.clear();
    }

    /// Processes a grayscale luma buffer (`width * height` bytes) and returns metric vehicle displacement.
    pub fn process_frame(
        &mut self,
        luma: &[u8],
        width: u32,
        height: u32,
        prior_dx_m: f64,
        prior_dy_m: f64,
        prior_dyaw_rad: f64,
    ) -> Result<VoMeasurement, String> {
        let w = width as usize;
        let h = height as usize;
        if w < 32 || h < 32 {
            return Err("Frame dimensions must be >= 32x32".to_string());
        }
        if luma.len() < w * h {
            return Err(format!(
                "Luma buffer length {} smaller than {}x{}",
                luma.len(),
                w,
                h
            ));
        }

        if width != self.homography.calibration.image_width
            || height != self.homography.calibration.image_height
        {
            let scaled = self.homography.calibration.scaled_to(width, height);
            self.homography = PlanarHomography::from_calibration(scaled)?;
            self.prev_pyramid = None;
            self.prev_keypoints.clear();
        }

        self.curr_pyramid.fill_from(luma, w, h);

        let measurement = if let Some(ref prev_pyr) = self.prev_pyramid {
            self.estimate_motion(prev_pyr, prior_dx_m, prior_dy_m, prior_dyaw_rad)
        } else {
            VoMeasurement::default()
        };

        let next_keypoints = self.detect_road_corners(&self.curr_pyramid.levels[0], w, h);
        let mut swapped = self
            .prev_pyramid
            .take()
            .unwrap_or_else(|| ImagePyramid::new(w, h));
        std::mem::swap(&mut self.curr_pyramid, &mut swapped);
        self.prev_pyramid = Some(swapped);
        self.prev_keypoints = next_keypoints;

        Ok(measurement)
    }

    fn is_in_road_roi(&self, u: f64, v: f64) -> Option<(f64, f64)> {
        let (x, y) = self.homography.project_pixel_to_ground(u, v)?;
        if x >= self.config.min_ground_x_m
            && x <= self.config.max_ground_x_m
            && y.abs() <= self.config.max_ground_abs_y_m
        {
            Some((x, y))
        } else {
            None
        }
    }

    fn detect_road_corners(&self, luma: &[u8], w: usize, h: usize) -> Vec<KeyPoint> {
        let margin = (self.config.klt_window_radius + 4) as usize;
        if w <= 2 * margin || h <= 2 * margin {
            return Vec::new();
        }

        let horizon = self.homography.horizon_v().ceil().max(margin as f64) as usize;
        let v_start = (horizon + 6).clamp(margin, h - margin);
        let v_end = (h - margin).min((h as f64 * 0.93) as usize);
        if v_start >= v_end {
            return Vec::new();
        }

        let cols = self.config.grid_cols.max(1);
        let rows = self.config.grid_rows.max(1);
        let mut cell_best: Vec<Option<KeyPoint>> = vec![None; cols * rows];

        let cell_w = ((w - 2 * margin) as f64 / cols as f64).max(1.0);
        let cell_h = ((v_end - v_start) as f64 / rows as f64).max(1.0);

        for v in (v_start..v_end).step_by(2) {
            for u in (margin..(w - margin)).step_by(2) {
                if self.is_in_road_roi(u as f64, v as f64).is_none() {
                    continue;
                }
                let score = shi_tomasi_score(luma, w, u, v);
                if score < self.config.min_eigen_threshold {
                    continue;
                }
                let cx = (((u - margin) as f64 / cell_w) as usize).min(cols - 1);
                let cy = (((v - v_start) as f64 / cell_h) as usize).min(rows - 1);
                let idx = cy * cols + cx;
                if cell_best[idx].map_or(true, |b| score > b.score) {
                    cell_best[idx] = Some(KeyPoint {
                        u: u as f64,
                        v: v as f64,
                        score,
                    });
                }
            }
        }

        let mut features: Vec<KeyPoint> = cell_best.into_iter().flatten().collect();
        features.sort_by(|a, b| b.score.total_cmp(&a.score));
        features.truncate(self.config.max_features);
        features
    }

    fn estimate_motion(
        &self,
        prev_pyr: &ImagePyramid,
        prior_dx_m: f64,
        prior_dy_m: f64,
        prior_dyaw_rad: f64,
    ) -> VoMeasurement {
        if self.prev_keypoints.is_empty() {
            return VoMeasurement::default();
        }

        let (sin_p, cos_p) = prior_dyaw_rad.sin_cos();
        let w = prev_pyr.width as f64;
        let h = prev_pyr.height as f64;
        let margin = (self.config.klt_window_radius + 2) as f64;

        let mut ground_pairs: Vec<((f64, f64), (f64, f64))> =
            Vec::with_capacity(self.prev_keypoints.len());

        for kp in &self.prev_keypoints {
            let Some(g0) = self.is_in_road_roi(kp.u, kp.v) else {
                continue;
            };

            // Predict pixel position in current frame from motion prior via homography:
            // p1_gnd = R(-prior_dyaw) * (p0_gnd - t_prior)
            let dx = g0.0 - prior_dx_m;
            let dy = g0.1 - prior_dy_m;
            let g1_pred_x = cos_p * dx + sin_p * dy;
            let g1_pred_y = -sin_p * dx + cos_p * dy;

            let (mut u1, mut v1) = self
                .homography
                .project_ground_to_pixel(g1_pred_x, g1_pred_y)
                .filter(|(pu, pv)| *pu >= margin && *pu <= w - margin && *pv >= margin && *pv <= h - margin)
                .unwrap_or((kp.u, kp.v));

            if !self.track_feature_pyramidal(prev_pyr, kp.u, kp.v, &mut u1, &mut v1) {
                continue;
            }

            // Check ground ROI on tracked endpoint
            let Some(g1) = self.is_in_road_roi(u1, v1) else {
                continue;
            };
            // Sanity bound on single-step motion (e.g. max ~6m between frames)
            if (g0.0 - g1.0).hypot(g0.1 - g1.1) > 6.5 {
                continue;
            }

            ground_pairs.push((g0, g1));
        }

        let tracked_count = ground_pairs.len();
        if tracked_count < 3 {
            return VoMeasurement {
                tracked_count,
                ..VoMeasurement::default()
            };
        }

        self.solve_se2_ransac(&ground_pairs, tracked_count)
    }

    fn track_feature_pyramidal(
        &self,
        prev_pyr: &ImagePyramid,
        u0: f64,
        v0: f64,
        u1: &mut f64,
        v1: &mut f64,
    ) -> bool {
        let mut cur_u = *u1;
        let mut cur_v = *v1;

        for level in (0..3).rev() {
            let scale = match level {
                2 => 0.25,
                1 => 0.5,
                _ => 1.0,
            };
            let (lw, lh) = prev_pyr.dims[level];
            let prev_img = &prev_pyr.levels[level];
            let curr_img = &self.curr_pyramid.levels[level];

            let su0 = u0 * scale;
            let sv0 = v0 * scale;
            let mut su1 = cur_u * scale;
            let mut sv1 = cur_v * scale;

            if !klt_track_single_level(
                prev_img,
                curr_img,
                lw,
                lh,
                su0,
                sv0,
                &mut su1,
                &mut sv1,
                self.config.klt_window_radius,
                self.config.klt_iterations,
            ) {
                return false;
            }

            cur_u = su1 / scale;
            cur_v = sv1 / scale;
        }

        // Verify photometric consistency at full resolution using zero-mean SSD
        let (w0, h0) = prev_pyr.dims[0];
        let znssd = patch_znssd(
            &prev_pyr.levels[0],
            &self.curr_pyramid.levels[0],
            w0,
            h0,
            u0,
            v0,
            cur_u,
            cur_v,
            self.config.klt_window_radius,
        );
        if !znssd.is_finite() || znssd > self.config.max_znssd {
            return false;
        }

        *u1 = cur_u;
        *v1 = cur_v;
        true
    }

    fn solve_se2_ransac(
        &self,
        pairs: &[((f64, f64), (f64, f64))],
        tracked_count: usize,
    ) -> VoMeasurement {
        let n = pairs.len();
        let mut best_inliers: Vec<usize> = Vec::new();
        let thresh_sq = self.config.ransac_inlier_dist_m * self.config.ransac_inlier_dist_m;

        // Deterministic stride sampling over pairs
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let max_iters = self.config.ransac_iterations.min(n * n);
        for _ in 0..max_iters {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let i = (state as usize) % n;
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let j = (state as usize) % n;
            if i == j {
                continue;
            }

            let (p0_a, p1_a) = pairs[i];
            let (p0_b, p1_b) = pairs[j];
            let d0 = (p0_b.0 - p0_a.0).hypot(p0_b.1 - p0_a.1);
            let d1 = (p1_b.0 - p1_a.0).hypot(p1_b.1 - p1_a.1);
            if d0 < 0.25 || (d0 - d1).abs() > 0.30 {
                continue;
            }

            let Some((dyaw, tx, ty)) = solve_procrustes_2d(&[pairs[i], pairs[j]]) else {
                continue;
            };
            let (s, c) = dyaw.sin_cos();

            let mut inliers = Vec::with_capacity(n);
            for (k, &(p0, p1)) in pairs.iter().enumerate() {
                let rx = c * p1.0 - s * p1.1 + tx - p0.0;
                let ry = s * p1.0 + c * p1.1 + ty - p0.1;
                if rx * rx + ry * ry <= thresh_sq {
                    inliers.push(k);
                }
            }

            if inliers.len() > best_inliers.len() {
                best_inliers = inliers;
            }
        }

        if best_inliers.len() < 3 {
            // Fallback to all tracked pairs if RANSAC found no large cluster yet
            if let Some((dyaw, tx, ty)) = solve_procrustes_2d(pairs) {
                let rmse = compute_rmse(pairs, dyaw, tx, ty);
                let mid = rotate_vec(tx, ty, -0.5 * dyaw);
                return VoMeasurement {
                    dx_fwd_m: mid.0,
                    dy_lat_m: mid.1,
                    d_yaw_rad: dyaw,
                    tracked_count,
                    inlier_count: n,
                    residual_m: rmse,
                    confidence: compute_confidence(n, rmse),
                };
            }
            return VoMeasurement {
                tracked_count,
                ..VoMeasurement::default()
            };
        }

        let inlier_pairs: Vec<((f64, f64), (f64, f64))> =
            best_inliers.iter().map(|&idx| pairs[idx]).collect();
        let Some((dyaw, tx, ty)) = solve_procrustes_2d(&inlier_pairs) else {
            return VoMeasurement {
                tracked_count,
                ..VoMeasurement::default()
            };
        };

        let rmse = compute_rmse(&inlier_pairs, dyaw, tx, ty);
        // Express displacement in mid-step vehicle frame for cleaner curved-path integration
        let mid = rotate_vec(tx, ty, -0.5 * dyaw);
        let inlier_count = inlier_pairs.len();

        VoMeasurement {
            dx_fwd_m: mid.0,
            dy_lat_m: mid.1,
            d_yaw_rad: dyaw,
            tracked_count,
            inlier_count,
            residual_m: rmse,
            confidence: compute_confidence(inlier_count, rmse),
        }
    }
}

#[inline]
fn rotate_vec(x: f64, y: f64, angle: f64) -> (f64, f64) {
    let (s, c) = angle.sin_cos();
    (c * x - s * y, s * x + c * y)
}

/// Solves optimal 2D rigid alignment `p0 = R(dyaw) * p1 + t` over correspondences `(p0, p1)`.
fn solve_procrustes_2d(pairs: &[((f64, f64), (f64, f64))]) -> Option<(f64, f64, f64)> {
    if pairs.is_empty() {
        return None;
    }
    let inv_n = 1.0 / (pairs.len() as f64);
    let (mut m0x, mut m0y, mut m1x, mut m1y) = (0.0, 0.0, 0.0, 0.0);
    for &(p0, p1) in pairs {
        m0x += p0.0;
        m0y += p0.1;
        m1x += p1.0;
        m1y += p1.1;
    }
    m0x *= inv_n;
    m0y *= inv_n;
    m1x *= inv_n;
    m1y *= inv_n;

    let (mut num, mut den) = (0.0, 0.0);
    for &(p0, p1) in pairs {
        let q0x = p0.0 - m0x;
        let q0y = p0.1 - m0y;
        let q1x = p1.0 - m1x;
        let q1y = p1.1 - m1y;
        num += q1x * q0y - q1y * q0x;
        den += q1x * q0x + q1y * q0y;
    }

    if num.hypot(den) < 1e-9 {
        return None;
    }
    let dyaw = num.atan2(den);
    let (s, c) = dyaw.sin_cos();
    let tx = m0x - (c * m1x - s * m1y);
    let ty = m0y - (s * m1x + c * m1y);
    Some((dyaw, tx, ty))
}

fn compute_rmse(pairs: &[((f64, f64), (f64, f64))], dyaw: f64, tx: f64, ty: f64) -> f64 {
    if pairs.is_empty() {
        return 0.0;
    }
    let (s, c) = dyaw.sin_cos();
    let mut sum_sq = 0.0;
    for &(p0, p1) in pairs {
        let ex = c * p1.0 - s * p1.1 + tx - p0.0;
        let ey = s * p1.0 + c * p1.1 + ty - p0.1;
        sum_sq += ex * ex + ey * ey;
    }
    (sum_sq / (pairs.len() as f64)).sqrt()
}

fn compute_confidence(inliers: usize, rmse_m: f64) -> f64 {
    let count_score = ((inliers as f64) / 18.0).clamp(0.0, 1.0);
    let err_score = (1.0 - (rmse_m / 0.25)).clamp(0.0, 1.0);
    (count_score * 0.65 + err_score * 0.35).clamp(0.0, 1.0)
}

fn shi_tomasi_score(img: &[u8], w: usize, cx: usize, cy: usize) -> f64 {
    let (mut sxx, mut sxy, mut syy) = (0.0, 0.0, 0.0);
    for dy in -1isize..=1 {
        let y = (cy as isize + dy) as usize;
        for dx in -1isize..=1 {
            let x = (cx as isize + dx) as usize;
            let tl = img[(y - 1) * w + (x - 1)] as f64;
            let tc = img[(y - 1) * w + x] as f64;
            let tr = img[(y - 1) * w + (x + 1)] as f64;
            let ml = img[y * w + (x - 1)] as f64;
            let mr = img[y * w + (x + 1)] as f64;
            let bl = img[(y + 1) * w + (x - 1)] as f64;
            let bc = img[(y + 1) * w + x] as f64;
            let br = img[(y + 1) * w + (x + 1)] as f64;

            let gx = ((tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl)) * 0.125;
            let gy = ((bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr)) * 0.125;
            sxx += gx * gx;
            sxy += gx * gy;
            syy += gy * gy;
        }
    }
    let trace = sxx + syy;
    let diff = sxx - syy;
    let disc = (diff * diff + 4.0 * sxy * sxy).sqrt();
    0.5 * (trace - disc)
}

#[inline]
fn sample_bilinear(img: &[u8], w: usize, h: usize, x: f64, y: f64) -> Option<f64> {
    if x < 0.0 || y < 0.0 || x > (w - 2) as f64 || y > (h - 2) as f64 {
        return None;
    }
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let fx = x - (x0 as f64);
    let fy = y - (y0 as f64);
    let row0 = y0 * w;
    let row1 = (y0 + 1) * w;

    let v00 = img[row0 + x0] as f64;
    let v10 = img[row0 + x0 + 1] as f64;
    let v01 = img[row1 + x0] as f64;
    let v11 = img[row1 + x0 + 1] as f64;

    let top = v00 + fx * (v10 - v00);
    let bot = v01 + fx * (v11 - v01);
    Some(top + fy * (bot - top))
}

#[allow(clippy::too_many_arguments)]
fn klt_track_single_level(
    prev: &[u8],
    curr: &[u8],
    w: usize,
    h: usize,
    u0: f64,
    v0: f64,
    u1: &mut f64,
    v1: &mut f64,
    radius: i32,
    iterations: usize,
) -> bool {
    let margin = (radius + 2) as f64;
    if u0 < margin || v0 < margin || u0 > (w as f64 - margin) || v0 > (h as f64 - margin) {
        return false;
    }

    let side = (2 * radius + 1) as usize;
    let count = side * side;
    let mut patch0 = Vec::with_capacity(count);
    let mut grad_x = Vec::with_capacity(count);
    let mut grad_y = Vec::with_capacity(count);

    let (mut gxx, mut gxy, mut gyy) = (0.0, 0.0, 0.0);
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            let sx = u0 + dx as f64;
            let sy = v0 + dy as f64;
            let Some(p) = sample_bilinear(prev, w, h, sx, sy) else {
                return false;
            };
            let (Some(px_r), Some(px_l), Some(py_d), Some(py_u)) = (
                sample_bilinear(prev, w, h, sx + 1.0, sy),
                sample_bilinear(prev, w, h, sx - 1.0, sy),
                sample_bilinear(prev, w, h, sx, sy + 1.0),
                sample_bilinear(prev, w, h, sx, sy - 1.0),
            ) else {
                return false;
            };
            let ix = 0.5 * (px_r - px_l);
            let iy = 0.5 * (py_d - py_u);
            patch0.push(p);
            grad_x.push(ix);
            grad_y.push(iy);
            gxx += ix * ix;
            gxy += ix * iy;
            gyy += iy * iy;
        }
    }

    let det = gxx * gyy - gxy * gxy;
    if det < 1e-3 {
        return false;
    }
    let inv_det = 1.0 / det;

    let mut cur_u = *u1;
    let mut cur_v = *v1;

    for _ in 0..iterations {
        if cur_u < margin
            || cur_v < margin
            || cur_u > (w as f64 - margin)
            || cur_v > (h as f64 - margin)
        {
            return false;
        }

        let (mut bx, mut by) = (0.0, 0.0);
        let mut idx = 0;
        for dy in -radius..=radius {
            for dx in -radius..=radius {
                let Some(c_val) = sample_bilinear(curr, w, h, cur_u + dx as f64, cur_v + dy as f64)
                else {
                    return false;
                };
                // Inverse compositional residual: curr(x + p) - prev(x)
                let it = c_val - patch0[idx];
                bx += grad_x[idx] * it;
                by += grad_y[idx] * it;
                idx += 1;
            }
        }

        let du = -(gyy * bx - gxy * by) * inv_det;
        let dv = -(-gxy * bx + gxx * by) * inv_det;
        if !du.is_finite() || !dv.is_finite() {
            return false;
        }
        cur_u += du;
        cur_v += dv;

        if du * du + dv * dv < 0.0009 {
            break;
        }
    }

    if cur_u < margin
        || cur_v < margin
        || cur_u > (w as f64 - margin)
        || cur_v > (h as f64 - margin)
    {
        return false;
    }

    *u1 = cur_u;
    *v1 = cur_v;
    true
}

#[allow(clippy::too_many_arguments)]
fn patch_znssd(
    prev: &[u8],
    curr: &[u8],
    w: usize,
    h: usize,
    u0: f64,
    v0: f64,
    u1: f64,
    v1: f64,
    radius: i32,
) -> f64 {
    let mut a = Vec::with_capacity(((2 * radius + 1) * (2 * radius + 1)) as usize);
    let mut b = Vec::with_capacity(a.capacity());
    let (mut mean_a, mut mean_b) = (0.0, 0.0);

    for dy in -radius..=radius {
        for dx in -radius..=radius {
            let (Some(va), Some(vb)) = (
                sample_bilinear(prev, w, h, u0 + dx as f64, v0 + dy as f64),
                sample_bilinear(curr, w, h, u1 + dx as f64, v1 + dy as f64),
            ) else {
                return f64::INFINITY;
            };
            a.push(va);
            b.push(vb);
            mean_a += va;
            mean_b += vb;
        }
    }

    let n = a.len() as f64;
    mean_a /= n;
    mean_b /= n;

    let (mut norm_a, mut norm_b) = (0.0, 0.0);
    for i in 0..a.len() {
        let da = a[i] - mean_a;
        let db = b[i] - mean_b;
        norm_a += da * da;
        norm_b += db * db;
    }
    if norm_a < 1.0 || norm_b < 1.0 {
        return f64::INFINITY;
    }
    let scale_a = norm_a.sqrt();
    let scale_b = norm_b.sqrt();

    let mut sum_sq = 0.0;
    for i in 0..a.len() {
        let na = (a[i] - mean_a) / scale_a;
        let nb = (b[i] - mean_b) / scale_b;
        let d = na - nb;
        sum_sq += d * d;
    }
    sum_sq
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn homography_roundtrip_principal_point() {
        let cal = CameraCalibration {
            mounting_height_m: 1.5,
            pitch_deg: 10.0,
            roll_deg: 0.0,
            yaw_deg: 0.0,
            fx: 400.0,
            fy: 400.0,
            cx: 320.0,
            cy: 180.0,
            image_width: 640,
            image_height: 360,
        };
        let hom = PlanarHomography::from_calibration(cal).unwrap();
        let (x, y) = hom.project_pixel_to_ground(320.0, 180.0).unwrap();
        let expected_x = 1.5 / 10.0_f64.to_radians().tan();
        assert!((x - expected_x).abs() < 1e-6);
        assert!(y.abs() < 1e-6);

        let (u, v) = hom.project_ground_to_pixel(x, y).unwrap();
        assert!((u - 320.0).abs() < 1e-6);
        assert!((v - 180.0).abs() < 1e-6);
    }

    #[test]
    fn homography_rejects_sky_rays_above_horizon() {
        let hom = PlanarHomography::from_calibration(CameraCalibration::default()).unwrap();
        assert!(hom.project_pixel_to_ground(320.0, 10.0).is_none());
        assert!(hom.horizon_v() > 50.0 && hom.horizon_v() < 160.0);
    }

    fn road_texture(x_m: f64, y_m: f64) -> u8 {
        // Multi-frequency synthetic asphalt + lane markings on Z=0 ground plane
        let lane = if (y_m - 1.75).abs() < 0.08 || (y_m + 1.75).abs() < 0.08 {
            85.0
        } else {
            0.0
        };
        let tex = 110.0
            + 42.0 * (x_m * 2.7).sin() * (y_m * 3.1).cos()
            + 28.0 * (x_m * 6.3 + 0.7).cos() * (y_m * 5.9 - 0.4).sin()
            + 18.0 * (x_m * 11.1 - y_m * 9.7).sin()
            + lane;
        tex.clamp(0.0, 255.0) as u8
    }

    fn render_synthetic_frame(
        hom: &PlanarHomography,
        pose_x: f64,
        pose_y: f64,
        pose_yaw: f64,
    ) -> Vec<u8> {
        let w = hom.calibration.image_width as usize;
        let h = hom.calibration.image_height as usize;
        let mut buf = vec![95u8; w * h];
        let (s, c) = pose_yaw.sin_cos();

        for v in 0..h {
            for u in 0..w {
                if let Some((gx, gy)) = hom.project_pixel_to_ground(u as f64, v as f64) {
                    if gx > 1.5 && gx < 60.0 && gy.abs() < 20.0 {
                        let wx = pose_x + c * gx - s * gy;
                        let wy = pose_y + s * gx + c * gy;
                        buf[v * w + u] = road_texture(wx, wy);
                    }
                }
            }
        }
        buf
    }

    #[test]
    fn planar_vo_recovers_metric_displacement_and_yaw() {
        let cal = CameraCalibration::default();
        let hom = PlanarHomography::from_calibration(cal).unwrap();
        let mut vo = PlanarVisualOdometry::new(hom.clone(), VoConfig::default());

        let f0 = render_synthetic_frame(&hom, 0.0, 0.0, 0.0);
        let m0 = vo.process_frame(&f0, 640, 360, 0.0, 0.0, 0.0).unwrap();
        assert_eq!(m0.inlier_count, 0);

        // Move forward 0.85m and turn left by 0.025 rad (~1.43 deg)
        let true_dx = 0.85;
        let true_yaw = 0.025;
        let f1 = render_synthetic_frame(&hom, true_dx, 0.0, true_yaw);
        let m1 = vo.process_frame(&f1, 640, 360, 0.7, 0.0, 0.02).unwrap();

        assert!(
            m1.inlier_count >= 10,
            "expected >= 10 inliers, got {} (tracked={})",
            m1.inlier_count,
            m1.tracked_count
        );
        assert!(
            (m1.dx_fwd_m - true_dx).abs() < 0.08,
            "expected dx ~ {}, got {}",
            true_dx,
            m1.dx_fwd_m
        );
        assert!(
            (m1.d_yaw_rad - true_yaw).abs() < 0.015,
            "expected dyaw ~ {}, got {}",
            true_yaw,
            m1.d_yaw_rad
        );
        assert!(m1.confidence > 0.5);
    }
}
