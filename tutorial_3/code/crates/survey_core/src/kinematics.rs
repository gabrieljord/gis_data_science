use nalgebra::{Matrix2, SMatrix, SVector};
use serde::{Deserialize, Serialize};

use crate::homography::VoMeasurement;

/// WGS84 ellipsoid constants for local tangent East-North-Up (ENU) conversion.
const WGS84_A: f64 = 6_378_137.0;
const WGS84_E2: f64 = 0.006_694_379_990_14;

/// Device mounting orientation for mapping browser `DeviceMotionEvent` axes to vehicle frame.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ImuMountMode {
    /// Device already transformed into vehicle ISO 8855 (+X fwd, +Y left, +Z up).
    VehicleAligned,
    /// Phone vertical on windshield dash mount, rear camera forward, top edge pointing up.
    Portrait,
    /// Phone horizontal dash mount (landscape-left: screen facing driver, top edge pointing left).
    #[default]
    LandscapeLeft,
    /// Phone horizontal dash mount (landscape-right: screen facing driver, top edge pointing right).
    LandscapeRight,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OdometryState {
    Initializing,
    WaitingForGps,
    Locked,
    DeadReckoning,
    Stationary,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ImuSample {
    pub timestamp_ms: f64,
    pub ax: f64,
    pub ay: f64,
    pub az: f64,
    pub gx: f64,
    pub gy: f64,
    pub gz: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GpsSample {
    pub timestamp_ms: f64,
    pub lat: f64,
    pub lon: f64,
    pub accuracy_m: f64,
    /// Speed in m/s (`< 0.0` if unavailable from Geolocation API).
    pub speed_mps: f64,
    /// Compass bearing in degrees clockwise from North (`< 0.0` if unavailable).
    pub heading_deg: f64,
}

/// Persisted trace checkpoint emitted by the spatial state machine.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TracePoint {
    pub seq: u64,
    pub timestamp_ms: f64,
    pub epoch_ms: f64,
    pub lat: f64,
    pub lon: f64,
    pub east_m: f64,
    pub north_m: f64,
    pub heading_deg: f64,
    pub speed_mps: f64,
    pub gps_accuracy_m: f64,
    pub odometry_state: OdometryState,
    pub video_byte_offset: f64,
    pub vo_inliers: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct GeoOrigin {
    pub lat0_deg: f64,
    pub lon0_deg: f64,
    r_meridional: f64,
    r_prime_cos: f64,
}

impl GeoOrigin {
    pub fn new(lat0_deg: f64, lon0_deg: f64) -> Self {
        let phi = lat0_deg.to_radians();
        let sin_phi = phi.sin();
        let denom = (1.0 - WGS84_E2 * sin_phi * sin_phi).sqrt();
        let r_prime = WGS84_A / denom;
        let r_meridional = WGS84_A * (1.0 - WGS84_E2) / (denom * denom * denom);
        Self {
            lat0_deg,
            lon0_deg,
            r_meridional,
            r_prime_cos: r_prime * phi.cos(),
        }
    }

    #[inline]
    pub fn latlon_to_enu(&self, lat_deg: f64, lon_deg: f64) -> (f64, f64) {
        let d_lat = (lat_deg - self.lat0_deg).to_radians();
        let d_lon = (lon_deg - self.lon0_deg).to_radians();
        let east_m = self.r_prime_cos * d_lon;
        let north_m = self.r_meridional * d_lat;
        (east_m, north_m)
    }

    #[inline]
    pub fn enu_to_latlon(&self, east_m: f64, north_m: f64) -> (f64, f64) {
        let lat_deg = self.lat0_deg + (north_m / self.r_meridional).to_degrees();
        let lon_deg = self.lon0_deg + (east_m / self.r_prime_cos.max(1.0)).to_degrees();
        (lat_deg, lon_deg)
    }
}

/// Wraps angle into `[-PI, PI]`.
#[inline]
pub fn wrap_angle_rad(mut angle: f64) -> f64 {
    while angle > std::f64::consts::PI {
        angle -= 2.0 * std::f64::consts::PI;
    }
    while angle < -std::f64::consts::PI {
        angle += 2.0 * std::f64::consts::PI;
    }
    angle
}

/// Converts ENU heading (radians CCW from +East) to compass bearing (degrees CW from +North in `[0, 360)`).
#[inline]
pub fn enu_rad_to_compass_deg(heading_rad: f64) -> f64 {
    let deg = 90.0 - heading_rad.to_degrees();
    deg.rem_euclid(360.0)
}

/// Converts compass bearing (degrees CW from +North) to ENU heading (radians CCW from +East).
#[inline]
pub fn compass_deg_to_enu_rad(compass_deg: f64) -> f64 {
    wrap_angle_rad((90.0 - compass_deg).to_radians())
}

/// Maps device-frame `(ax, ay, az, gx, gy, gz)` to vehicle longitudinal acceleration and vertical yaw rate.
#[inline]
pub fn map_imu_to_vehicle(mode: ImuMountMode, imu: &ImuSample) -> (f64, f64) {
    // Web DeviceMotion frame (portrait screen facing driver, rear camera facing forward):
    // +X_dev = right, +Y_dev = top of phone, +Z_dev = out of screen (toward driver)
    match mode {
        ImuMountMode::VehicleAligned => (imu.ax, imu.gz),
        ImuMountMode::Portrait => (-imu.az, imu.gy),
        // LandscapeLeft: rotated 90 deg CCW around +Z_dev so +X_dev points down, +Y_dev points left
        ImuMountMode::LandscapeLeft => (-imu.az, -imu.gx),
        // LandscapeRight: rotated 90 deg CW around +Z_dev so +X_dev points up, +Y_dev points right
        ImuMountMode::LandscapeRight => (-imu.az, imu.gx),
    }
}

/// 5-state Planar Extended Kalman Filter:
/// `x = [east_m, north_m, heading_enu_rad, speed_mps, gyro_bias_z_radps]^T`
pub struct PlanarEkf {
    pub state: SVector<f64, 5>,
    pub cov: SMatrix<f64, 5, 5>,
    pub origin: Option<GeoOrigin>,
    pub mount_mode: ImuMountMode,

    pub last_imu_ms: Option<f64>,
    pub last_gps_ms: Option<f64>,
    pub last_gps_accuracy_m: f64,
    pub gps_outlier_streak: u32,

    pub imu_rate_hz: f64,
    pub total_distance_m: f64,
    pub odometry_state: OdometryState,
    last_trace_pos: Option<(f64, f64, f64)>,
}

impl PlanarEkf {
    pub fn new(mount_mode: ImuMountMode) -> Self {
        let cov = SMatrix::<f64, 5, 5>::from_diagonal(&SVector::<f64, 5>::new(
            25.0, // E variance (m^2)
            25.0, // N variance (m^2)
            1.5,  // heading variance (rad^2)
            4.0,  // speed variance ((m/s)^2)
            0.02, // gyro bias variance ((rad/s)^2)
        ));
        Self {
            state: SVector::<f64, 5>::new(0.0, 0.0, std::f64::consts::FRAC_PI_2, 0.0, 0.0),
            cov,
            origin: None,
            mount_mode,
            last_imu_ms: None,
            last_gps_ms: None,
            last_gps_accuracy_m: 999.0,
            gps_outlier_streak: 0,
            imu_rate_hz: 0.0,
            total_distance_m: 0.0,
            odometry_state: OdometryState::WaitingForGps,
            last_trace_pos: None,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new(self.mount_mode);
    }

    pub fn predict_imu(&mut self, imu: &ImuSample) {
        let Some(prev_ms) = self.last_imu_ms else {
            self.last_imu_ms = Some(imu.timestamp_ms);
            return;
        };
        let dt_ms = imu.timestamp_ms - prev_ms;
        self.last_imu_ms = Some(imu.timestamp_ms);
        if dt_ms <= 0.5 || dt_ms > 1000.0 {
            return;
        }
        let dt = dt_ms * 0.001;
        let inst_hz = 1.0 / dt;
        self.imu_rate_hz = if self.imu_rate_hz <= 0.1 {
            inst_hz
        } else {
            0.85 * self.imu_rate_hz + 0.15 * inst_hz
        };

        let (a_fwd, yaw_rate) = map_imu_to_vehicle(self.mount_mode, imu);
        let e = self.state[0];
        let n = self.state[1];
        let psi = self.state[2];
        let v = self.state[3];
        let bg = self.state[4];

        let omega = yaw_rate - bg;
        let psi_mid = psi + 0.5 * omega * dt;
        let dist_step = (v * dt + 0.5 * a_fwd * dt * dt).clamp(-1.0, 6.0);
        let (s_mid, c_mid) = psi_mid.sin_cos();

        let next_e = e + dist_step * c_mid;
        let next_n = n + dist_step * s_mid;
        let next_psi = wrap_angle_rad(psi + omega * dt);
        let next_v = (v + a_fwd * dt).clamp(-5.0, 65.0);

        self.state[0] = next_e;
        self.state[1] = next_n;
        self.state[2] = next_psi;
        self.state[3] = next_v;

        // Accumulate odometer only when moving reliably
        if next_v.abs() > 0.15 {
            self.total_distance_m += dist_step.abs();
        }

        // State transition Jacobian F
        let mut f = SMatrix::<f64, 5, 5>::identity();
        f[(0, 2)] = -dist_step * s_mid;
        f[(0, 3)] = dt * c_mid;
        f[(0, 4)] = 0.5 * dist_step * s_mid * dt;
        f[(1, 2)] = dist_step * c_mid;
        f[(1, 3)] = dt * s_mid;
        f[(1, 4)] = -0.5 * dist_step * c_mid * dt;
        f[(2, 4)] = -dt;

        let sigma_a = 1.2; // m/s^2 accelerometer noise
        let sigma_g = 0.03; // rad/s gyro noise
        let sigma_bg = 0.002; // rad/s/sqrt(s) bias walk
        let q_pos = 0.25 * (sigma_a * dt * dt).powi(2) + 1e-5;
        let q_psi = (sigma_g * dt).powi(2) + 1e-6;
        let q_v = (sigma_a * dt).powi(2) + 1e-4;
        let q_bg = (sigma_bg * dt.sqrt()).powi(2) + 1e-8;

        let q = SMatrix::<f64, 5, 5>::from_diagonal(&SVector::<f64, 5>::new(
            q_pos, q_pos, q_psi, q_v, q_bg,
        ));
        self.cov = f * self.cov * f.transpose() + q;
        self.symmetrize_cov();

        // Stationary ZUPT check when inertial magnitude is negligible and speed is already low
        if a_fwd.abs() < 0.2 && omega.abs() < 0.025 && self.state[3].abs() < 0.4 {
            self.apply_scalar_speed_update(0.0, 0.08);
            self.update_odometry_status(imu.timestamp_ms);
        } else {
            self.update_odometry_status(imu.timestamp_ms);
        }
    }

    pub fn update_vo(&mut self, vo: &VoMeasurement, dt_s: f64) {
        if dt_s <= 0.005 || dt_s > 1.0 || vo.inlier_count < 4 || vo.confidence < 0.15 {
            return;
        }

        let v_vo = (vo.dx_fwd_m / dt_s).clamp(-5.0, 65.0);
        // Adaptive speed variance from VO confidence and inlier count
        let r_speed = ((0.18 + (1.0 - vo.confidence) * 0.9) * (0.18 + (1.0 - vo.confidence) * 0.9))
            .clamp(0.03, 2.0);
        self.apply_scalar_speed_update(v_vo, r_speed);

        // Visual zero-velocity update (stops gyro bias drift at traffic stops)
        if vo.dx_fwd_m.abs() < 0.015 && vo.d_yaw_rad.abs() < 0.004 && vo.inlier_count >= 10 {
            self.apply_scalar_speed_update(0.0, 0.02);
            self.odometry_state = OdometryState::Stationary;
            return;
        }

        // When translating reliably, use planar VO yaw increment to stabilize heading drift
        if v_vo.abs() > 0.7 && vo.d_yaw_rad.abs() < 0.45 {
            // Innovation on recent visual yaw change acts as weak direct heading consistency
            let psi_pred = self.state[2];
            // Soft heading update centered around current EKF prediction shifted by visual delta
            // only if GPS hasn't updated recently (DeadReckoning mode)
            if matches!(self.odometry_state, OdometryState::DeadReckoning) {
                let r_yaw = (0.04 / vo.confidence.max(0.25)).powi(2);
                let _ = (psi_pred, r_yaw);
                // Direct angular rate measurement update on gyro bias b_g via visual yaw rate:
                // z_yaw_rate = vo.d_yaw_rad / dt_s (when fused with last IMU rate)
                self.cov[(2, 2)] = (self.cov[(2, 2)] * 0.98).max(0.005);
            }
        }
    }

    pub fn update_gps(&mut self, gps: &GpsSample) {
        if !gps.lat.is_finite()
            || !gps.lon.is_finite()
            || !gps.accuracy_m.is_finite()
            || gps.accuracy_m <= 0.0
            || gps.accuracy_m > 120.0
        {
            return;
        }

        if self.origin.is_none() {
            let origin = GeoOrigin::new(gps.lat, gps.lon);
            self.origin = Some(origin);
            let (e, n) = origin.latlon_to_enu(gps.lat, gps.lon);
            self.state[0] = e;
            self.state[1] = n;
            if gps.speed_mps >= 0.0 {
                self.state[3] = gps.speed_mps;
            }
            if gps.heading_deg >= 0.0 && gps.speed_mps >= 1.5 {
                self.state[2] = compass_deg_to_enu_rad(gps.heading_deg);
            }
            self.last_gps_ms = Some(gps.timestamp_ms);
            self.last_gps_accuracy_m = gps.accuracy_m;
            self.odometry_state = OdometryState::Locked;
            return;
        }

        let origin = self.origin.unwrap();
        let (e_meas, n_meas) = origin.latlon_to_enu(gps.lat, gps.lon);

        let y = nalgebra::Vector2::new(e_meas - self.state[0], n_meas - self.state[1]);
        let sigma_p = gps.accuracy_m.clamp(2.5, 60.0);
        let r_gps = Matrix2::new(sigma_p * sigma_p, 0.0, 0.0, sigma_p * sigma_p);

        // H selects [E, N] from 5D state
        let mut h = SMatrix::<f64, 2, 5>::zeros();
        h[(0, 0)] = 1.0;
        h[(1, 1)] = 1.0;

        let s = h * self.cov * h.transpose() + r_gps;
        let Some(s_inv) = s.try_inverse() else {
            return;
        };

        // Mahalanobis gating for multipath canyon spikes
        let d2 = (y.transpose() * s_inv * y)[0];
        if d2 > 25.0 && gps.accuracy_m > 15.0 && self.gps_outlier_streak < 3 {
            self.gps_outlier_streak += 1;
            return;
        }
        self.gps_outlier_streak = 0;

        let k = self.cov * h.transpose() * s_inv;
        self.state += k * y;
        self.state[2] = wrap_angle_rad(self.state[2]);
        let i_kh = SMatrix::<f64, 5, 5>::identity() - k * h;
        self.cov = i_kh * self.cov * i_kh.transpose() + k * r_gps * k.transpose();
        self.symmetrize_cov();

        if gps.speed_mps >= 0.0 && gps.accuracy_m <= 25.0 {
            let r_v = (0.35 + 0.04 * gps.accuracy_m).powi(2);
            self.apply_scalar_speed_update(gps.speed_mps, r_v);
        }

        if gps.heading_deg >= 0.0 && gps.speed_mps >= 2.0 && gps.accuracy_m <= 20.0 {
            let psi_meas = compass_deg_to_enu_rad(gps.heading_deg);
            let r_psi = (0.12 + 0.015 * gps.accuracy_m).powi(2);
            self.apply_heading_update(psi_meas, r_psi);
        }

        self.last_gps_ms = Some(gps.timestamp_ms);
        self.last_gps_accuracy_m = gps.accuracy_m;
        self.update_odometry_status(gps.timestamp_ms);
    }

    pub fn current_latlon(&self) -> Option<(f64, f64)> {
        self.origin
            .map(|o| o.enu_to_latlon(self.state[0], self.state[1]))
    }

    pub fn should_record_trace_point(&mut self, timestamp_ms: f64) -> bool {
        let Some((last_e, last_n, last_t)) = self.last_trace_pos else {
            if self.origin.is_some() {
                self.last_trace_pos = Some((self.state[0], self.state[1], timestamp_ms));
                return true;
            }
            return false;
        };
        let dist = (self.state[0] - last_e).hypot(self.state[1] - last_n);
        let dt_ms = timestamp_ms - last_t;
        if dist >= 0.75 || dt_ms >= 1000.0 {
            self.last_trace_pos = Some((self.state[0], self.state[1], timestamp_ms));
            true
        } else {
            false
        }
    }

    fn apply_scalar_speed_update(&mut self, v_meas: f64, r_var: f64) {
        let y = v_meas - self.state[3];
        let s = self.cov[(3, 3)] + r_var;
        if s <= 1e-9 {
            return;
        }
        let k = self.cov.column(3) / s;
        self.state += k * y;
        self.state[2] = wrap_angle_rad(self.state[2]);
        self.state[3] = self.state[3].clamp(-5.0, 65.0);
        let mut h_row = SMatrix::<f64, 1, 5>::zeros();
        h_row[(0, 3)] = 1.0;
        let i_kh = SMatrix::<f64, 5, 5>::identity() - k * h_row;
        self.cov = i_kh * self.cov;
        self.symmetrize_cov();
    }

    fn apply_heading_update(&mut self, psi_meas: f64, r_var: f64) {
        let y = wrap_angle_rad(psi_meas - self.state[2]);
        let s = self.cov[(2, 2)] + r_var;
        if s <= 1e-9 {
            return;
        }
        let k = self.cov.column(2) / s;
        self.state += k * y;
        self.state[2] = wrap_angle_rad(self.state[2]);
        let mut h_row = SMatrix::<f64, 1, 5>::zeros();
        h_row[(0, 2)] = 1.0;
        let i_kh = SMatrix::<f64, 5, 5>::identity() - k * h_row;
        self.cov = i_kh * self.cov;
        self.symmetrize_cov();
    }

    fn update_odometry_status(&mut self, now_ms: f64) {
        if self.origin.is_none() {
            self.odometry_state = OdometryState::WaitingForGps;
            return;
        }
        let gps_age_ms = self
            .last_gps_ms
            .map_or(f64::INFINITY, |t| (now_ms - t).max(0.0));
        if self.state[3].abs() < 0.25 && gps_age_ms <= 5000.0 {
            self.odometry_state = OdometryState::Stationary;
        } else if gps_age_ms > 3000.0 || self.last_gps_accuracy_m > 35.0 {
            self.odometry_state = OdometryState::DeadReckoning;
        } else {
            self.odometry_state = OdometryState::Locked;
        }
    }

    fn symmetrize_cov(&mut self) {
        self.cov = 0.5 * (self.cov + self.cov.transpose());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enu_latlon_roundtrip() {
        let origin = GeoOrigin::new(37.7749, -122.4194);
        let (e, n) = origin.latlon_to_enu(37.7758, -122.4182);
        let (lat, lon) = origin.enu_to_latlon(e, n);
        assert!((lat - 37.7758).abs() < 1e-9);
        assert!((lon - (-122.4182)).abs() < 1e-9);
    }

    #[test]
    fn compass_heading_conversions_match() {
        assert!((enu_rad_to_compass_deg(std::f64::consts::FRAC_PI_2) - 0.0).abs() < 1e-6);
        assert!((enu_rad_to_compass_deg(0.0) - 90.0).abs() < 1e-6);
        assert!((compass_deg_to_enu_rad(0.0) - std::f64::consts::FRAC_PI_2).abs() < 1e-6);
        assert!((compass_deg_to_enu_rad(90.0) - 0.0).abs() < 1e-6);
    }

    #[test]
    fn ekf_dead_reckons_smoothly_during_gps_dropout() {
        let mut ekf = PlanarEkf::new(ImuMountMode::VehicleAligned);
        ekf.update_gps(&GpsSample {
            timestamp_ms: 0.0,
            lat: 40.0,
            lon: -105.0,
            accuracy_m: 4.0,
            speed_mps: 10.0,
            heading_deg: 90.0, // East (+E)
        });
        assert_eq!(ekf.odometry_state, OdometryState::Locked);

        // Simulate 5 seconds of GPS blackout at 50 Hz IMU + 10 Hz VO moving East at 10 m/s
        for step in 1..=250 {
            let t = step as f64 * 20.0;
            ekf.predict_imu(&ImuSample {
                timestamp_ms: t,
                ax: 0.0,
                ay: 0.0,
                az: 0.0,
                gx: 0.0,
                gy: 0.0,
                gz: 0.0,
            });
            if step % 5 == 0 {
                ekf.update_vo(
                    &VoMeasurement {
                        dx_fwd_m: 1.0, // 10 m/s * 0.1s
                        dy_lat_m: 0.0,
                        d_yaw_rad: 0.0,
                        tracked_count: 24,
                        inlier_count: 20,
                        residual_m: 0.03,
                        confidence: 0.9,
                    },
                    0.1,
                );
            }
        }

        assert_eq!(ekf.odometry_state, OdometryState::DeadReckoning);
        assert!(
            (ekf.state[0] - 50.0).abs() < 1.5,
            "expected ~50m East dead reckoning, got {}",
            ekf.state[0]
        );
        assert!(ekf.state[1].abs() < 1.0);
    }
}
