pub mod geojson;
pub mod homography;
pub mod kinematics;

use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use crate::geojson::{build_geojson_feature_collection, build_valhalla_trace_json};
use crate::homography::{
    CameraCalibration, PlanarHomography, PlanarVisualOdometry, VoConfig, VoMeasurement,
};
use crate::kinematics::{
    enu_rad_to_compass_deg, GpsSample, ImuMountMode, ImuSample, OdometryState, PlanarEkf,
    TracePoint,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct EngineConfig {
    pub camera: CameraCalibration,
    pub imu_mount: ImuMountMode,
    pub time_origin_ms: f64,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            camera: CameraCalibration::default(),
            imu_mount: ImuMountMode::LandscapeLeft,
            time_origin_ms: 0.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineTelemetry {
    pub timestamp_ms: f64,
    pub epoch_ms: f64,
    pub has_gps_origin: bool,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub east_m: f64,
    pub north_m: f64,
    pub heading_deg: f64,
    pub speed_mps: f64,
    pub gps_accuracy_m: f64,
    pub imu_hz: f64,
    pub total_distance_m: f64,
    pub odometry_state: OdometryState,
    pub last_vo: VoMeasurement,
    pub horizon_v: f64,
    pub trace_point_count: usize,
    pub emitted_point: Option<TracePoint>,
}

fn to_js_value<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::new()
        .serialize_maps_as_objects(true)
        .serialize_missing_as_null(true);
    value
        .serialize(&serializer)
        .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

#[wasm_bindgen]
pub struct SurveyEngine {
    vo: PlanarVisualOdometry,
    ekf: PlanarEkf,
    time_origin_ms: f64,
    last_frame_ms: Option<f64>,
    last_vo: VoMeasurement,
    trace_points: Vec<TracePoint>,
    frame_scratch: Vec<u8>,
}

#[wasm_bindgen]
impl SurveyEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(config_js: JsValue) -> Result<SurveyEngine, JsValue> {
        console_error_panic_hook::set_once();

        let cfg: EngineConfig = if config_js.is_undefined() || config_js.is_null() {
            EngineConfig::default()
        } else {
            serde_wasm_bindgen::from_value(config_js)
                .map_err(|e| JsValue::from_str(&format!("Invalid EngineConfig: {e}")))?
        };

        let homography = PlanarHomography::from_calibration(cfg.camera)
            .map_err(|e| JsValue::from_str(&e))?;

        Ok(Self {
            vo: PlanarVisualOdometry::new(homography, VoConfig::default()),
            ekf: PlanarEkf::new(cfg.imu_mount),
            time_origin_ms: cfg.time_origin_ms,
            last_frame_ms: None,
            last_vo: VoMeasurement::default(),
            trace_points: Vec::new(),
            frame_scratch: Vec::new(),
        })
    }

    pub fn update_calibration(&mut self, config_js: JsValue) -> Result<(), JsValue> {
        let cfg: EngineConfig = serde_wasm_bindgen::from_value(config_js)
            .map_err(|e| JsValue::from_str(&format!("Invalid EngineConfig: {e}")))?;
        self.vo
            .update_calibration(cfg.camera)
            .map_err(|e| JsValue::from_str(&e))?;
        self.ekf.mount_mode = cfg.imu_mount;
        if cfg.time_origin_ms > 0.0 {
            self.time_origin_ms = cfg.time_origin_ms;
        }
        Ok(())
    }

    pub fn set_time_origin(&mut self, time_origin_ms: f64) {
        self.time_origin_ms = time_origin_ms;
    }

    /// Allocates or reuses a contiguous Wasm-heap byte buffer for zero-overhead SAB frame copying.
    pub fn alloc_frame_buffer(&mut self, byte_len: usize) -> *mut u8 {
        if self.frame_scratch.len() != byte_len {
            self.frame_scratch.resize(byte_len, 0);
        }
        self.frame_scratch.as_mut_ptr()
    }

    pub fn frame_buffer_len(&self) -> usize {
        self.frame_scratch.len()
    }

    /// Processes the frame previously written into `alloc_frame_buffer(byte_len)`.
    pub fn process_allocated_frame(
        &mut self,
        timestamp_ms: f64,
        width: u32,
        height: u32,
        video_byte_offset: f64,
    ) -> Result<JsValue, JsValue> {
        let buf = std::mem::take(&mut self.frame_scratch);
        let result = self.process_frame_internal(timestamp_ms, width, height, &buf, video_byte_offset);
        self.frame_scratch = buf;
        let telemetry = result.map_err(|e| JsValue::from_str(&e))?;
        to_js_value(&telemetry)
    }

    /// Processes an incoming grayscale luma slice `&[u8]` alongside EKF state and returns telemetry.
    pub fn process_frame(
        &mut self,
        timestamp_ms: f64,
        width: u32,
        height: u32,
        luma: &[u8],
        video_byte_offset: f64,
    ) -> Result<JsValue, JsValue> {
        let telemetry = self
            .process_frame_internal(timestamp_ms, width, height, luma, video_byte_offset)
            .map_err(|e| JsValue::from_str(&e))?;
        to_js_value(&telemetry)
    }

    pub fn push_imu(
        &mut self,
        timestamp_ms: f64,
        ax: f64,
        ay: f64,
        az: f64,
        gx: f64,
        gy: f64,
        gz: f64,
    ) -> Result<JsValue, JsValue> {
        self.ekf.predict_imu(&ImuSample {
            timestamp_ms,
            ax,
            ay,
            az,
            gx,
            gy,
            gz,
        });
        let telemetry = self.snapshot(timestamp_ms, None);
        to_js_value(&telemetry)
    }

    pub fn push_gps(
        &mut self,
        timestamp_ms: f64,
        lat: f64,
        lon: f64,
        accuracy_m: f64,
        speed_mps: f64,
        heading_deg: f64,
    ) -> Result<JsValue, JsValue> {
        self.ekf.update_gps(&GpsSample {
            timestamp_ms,
            lat,
            lon,
            accuracy_m,
            speed_mps,
            heading_deg,
        });
        let emitted = self.maybe_emit_trace_point(timestamp_ms, 0.0);
        let telemetry = self.snapshot(timestamp_ms, emitted);
        to_js_value(&telemetry)
    }

    pub fn get_state(&self) -> Result<JsValue, JsValue> {
        let ts = self.last_frame_ms.or(self.ekf.last_imu_ms).unwrap_or(0.0);
        let telemetry = self.snapshot(ts, None);
        to_js_value(&telemetry)
    }

    pub fn get_horizon_row(&self) -> f64 {
        self.vo.homography().horizon_v()
    }

    pub fn export_geojson(&self, session_id: &str, simplify_epsilon_m: f64) -> Result<String, JsValue> {
        let fc = build_geojson_feature_collection(
            session_id,
            &self.trace_points,
            simplify_epsilon_m,
            self.ekf.total_distance_m,
        );
        serde_json::to_string(&fc)
            .map_err(|e| JsValue::from_str(&format!("GeoJSON serialization error: {e}")))
    }

    pub fn export_valhalla_trace(&self, session_id: &str) -> Result<String, JsValue> {
        build_valhalla_trace_json(session_id, &self.trace_points)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn reset(&mut self) {
        self.vo.reset();
        self.ekf.reset();
        self.last_frame_ms = None;
        self.last_vo = VoMeasurement::default();
        self.trace_points.clear();
    }
}

impl SurveyEngine {
    fn process_frame_internal(
        &mut self,
        timestamp_ms: f64,
        width: u32,
        height: u32,
        luma: &[u8],
        video_byte_offset: f64,
    ) -> Result<EngineTelemetry, String> {
        let dt_s = self
            .last_frame_ms
            .map_or(0.0, |prev| ((timestamp_ms - prev) * 0.001).max(0.0));
        self.last_frame_ms = Some(timestamp_ms);

        let prior_dx = if dt_s > 0.0 && dt_s < 0.5 {
            self.ekf.state[3] * dt_s
        } else {
            0.0
        };
        let vo_meas = self
            .vo
            .process_frame(luma, width, height, prior_dx, 0.0, 0.0)?;

        self.ekf.update_vo(&vo_meas, dt_s);
        self.last_vo = vo_meas;

        let emitted = self.maybe_emit_trace_point(timestamp_ms, video_byte_offset);
        Ok(self.snapshot(timestamp_ms, emitted))
    }

    fn maybe_emit_trace_point(
        &mut self,
        timestamp_ms: f64,
        video_byte_offset: f64,
    ) -> Option<TracePoint> {
        let (lat, lon) = self.ekf.current_latlon()?;
        if !self.ekf.should_record_trace_point(timestamp_ms) {
            return None;
        }
        let point = TracePoint {
            seq: self.trace_points.len() as u64,
            timestamp_ms,
            epoch_ms: self.time_origin_ms + timestamp_ms,
            lat,
            lon,
            east_m: self.ekf.state[0],
            north_m: self.ekf.state[1],
            heading_deg: enu_rad_to_compass_deg(self.ekf.state[2]),
            speed_mps: self.ekf.state[3],
            gps_accuracy_m: self.ekf.last_gps_accuracy_m,
            odometry_state: self.ekf.odometry_state,
            video_byte_offset,
            vo_inliers: self.last_vo.inlier_count,
        };
        self.trace_points.push(point.clone());
        Some(point)
    }

    fn snapshot(&self, timestamp_ms: f64, emitted_point: Option<TracePoint>) -> EngineTelemetry {
        let latlon = self.ekf.current_latlon();
        EngineTelemetry {
            timestamp_ms,
            epoch_ms: self.time_origin_ms + timestamp_ms,
            has_gps_origin: latlon.is_some(),
            lat: latlon.map(|v| v.0),
            lon: latlon.map(|v| v.1),
            east_m: self.ekf.state[0],
            north_m: self.ekf.state[1],
            heading_deg: enu_rad_to_compass_deg(self.ekf.state[2]),
            speed_mps: self.ekf.state[3],
            gps_accuracy_m: self.ekf.last_gps_accuracy_m,
            imu_hz: self.ekf.imu_rate_hz,
            total_distance_m: self.ekf.total_distance_m,
            odometry_state: self.ekf.odometry_state,
            last_vo: self.last_vo.clone(),
            horizon_v: self.vo.homography().horizon_v(),
            trace_point_count: self.trace_points.len(),
            emitted_point,
        }
    }
}

#[wasm_bindgen]
pub fn default_config() -> Result<JsValue, JsValue> {
    to_js_value(&EngineConfig::default())
}
