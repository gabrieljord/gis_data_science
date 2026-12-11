use geo::{LineString, Simplify};
use geojson::{Feature, FeatureCollection, Geometry, JsonObject, JsonValue, Value};
use serde::Serialize;

use crate::kinematics::TracePoint;

#[derive(Debug, Serialize)]
struct ValhallaShapePoint {
    lat: f64,
    lon: f64,
    time: f64,
    #[serde(rename = "type")]
    point_type: &'static str,
}

#[derive(Debug, Serialize)]
struct ValhallaTraceOptions {
    gps_accuracy: f64,
    search_radius: f64,
    turn_penalty_factor: f64,
}

#[derive(Debug, Serialize)]
struct ValhallaTraceRequest {
    shape: Vec<ValhallaShapePoint>,
    costing: &'static str,
    shape_match: &'static str,
    trace_options: ValhallaTraceOptions,
    id: String,
}

/// Converts metric simplification tolerance (meters) into degrees at the trace's mean latitude.
pub fn meters_to_degrees_at_lat(meters: f64, mean_lat_deg: f64) -> f64 {
    if meters <= 0.0 {
        return 0.0;
    }
    let cos_lat = mean_lat_deg.to_radians().cos().abs().max(0.15);
    meters / (111_320.0 * cos_lat)
}

/// Builds an OGC-compliant GeoJSON FeatureCollection containing:
/// 1. Simplified LineString route feature (Douglas-Peucker via `geo::Simplify`)
/// 2. Timestamped Point features with sensor/video byte offset metadata
pub fn build_geojson_feature_collection(
    session_id: &str,
    points: &[TracePoint],
    simplify_epsilon_m: f64,
    total_distance_m: f64,
) -> FeatureCollection {
    let mut features = Vec::with_capacity(points.len() + 1);

    if !points.is_empty() {
        let coords: Vec<(f64, f64)> = points.iter().map(|p| (p.lon, p.lat)).collect();
        let line = LineString::from(coords);
        let mean_lat = points.iter().map(|p| p.lat).sum::<f64>() / (points.len() as f64);
        let eps_deg = meters_to_degrees_at_lat(simplify_epsilon_m, mean_lat);
        let simplified = if eps_deg > 0.0 && points.len() >= 3 {
            line.simplify(&eps_deg)
        } else {
            line
        };

        let mut line_props = JsonObject::new();
        line_props.insert("feature_type".to_string(), JsonValue::from("survey_trace"));
        line_props.insert("session_id".to_string(), JsonValue::from(session_id));
        line_props.insert("distance_m".to_string(), JsonValue::from(total_distance_m));
        line_props.insert("point_count".to_string(), JsonValue::from(points.len() as u64));
        line_props.insert(
            "simplified_point_count".to_string(),
            JsonValue::from(simplified.0.len() as u64),
        );
        line_props.insert(
            "simplify_epsilon_m".to_string(),
            JsonValue::from(simplify_epsilon_m),
        );
        line_props.insert(
            "start_timestamp_ms".to_string(),
            JsonValue::from(points.first().map_or(0.0, |p| p.timestamp_ms)),
        );
        line_props.insert(
            "end_timestamp_ms".to_string(),
            JsonValue::from(points.last().map_or(0.0, |p| p.timestamp_ms)),
        );

        features.push(Feature {
            bbox: None,
            geometry: Some(Geometry::new(Value::from(&simplified))),
            id: Some(geojson::feature::Id::String(format!("{session_id}:route"))),
            properties: Some(line_props),
            foreign_members: None,
        });
    }

    for p in points {
        let mut props = JsonObject::new();
        props.insert(
            "feature_type".to_string(),
            JsonValue::from("sensor_checkpoint"),
        );
        props.insert("session_id".to_string(), JsonValue::from(session_id));
        props.insert("seq".to_string(), JsonValue::from(p.seq));
        props.insert("timestamp_ms".to_string(), JsonValue::from(p.timestamp_ms));
        props.insert("epoch_ms".to_string(), JsonValue::from(p.epoch_ms));
        props.insert("heading_deg".to_string(), JsonValue::from(p.heading_deg));
        props.insert("speed_mps".to_string(), JsonValue::from(p.speed_mps));
        props.insert(
            "gps_accuracy_m".to_string(),
            JsonValue::from(p.gps_accuracy_m),
        );
        props.insert(
            "odometry_state".to_string(),
            JsonValue::from(format!("{:?}", p.odometry_state)),
        );
        props.insert(
            "video_byte_offset".to_string(),
            JsonValue::from(p.video_byte_offset),
        );
        props.insert("vo_inliers".to_string(), JsonValue::from(p.vo_inliers as u64));

        features.push(Feature {
            bbox: None,
            geometry: Some(Geometry::new(Value::Point(vec![p.lon, p.lat]))),
            id: Some(geojson::feature::Id::String(format!(
                "{session_id}:pt:{}",
                p.seq
            ))),
            properties: Some(props),
            foreign_members: None,
        });
    }

    FeatureCollection {
        bbox: None,
        features,
        foreign_members: None,
    }
}

/// Builds a Valhalla `/trace_route` / `/trace_attributes` request payload for backend map-matching.
pub fn build_valhalla_trace_json(session_id: &str, points: &[TracePoint]) -> Result<String, String> {
    let t0 = points.first().map_or(0.0, |p| p.timestamp_ms);
    let last_idx = points.len().saturating_sub(1);
    let shape: Vec<ValhallaShapePoint> = points
        .iter()
        .enumerate()
        .map(|(i, p)| ValhallaShapePoint {
            lat: p.lat,
            lon: p.lon,
            time: ((p.timestamp_ms - t0) * 0.001).max(0.0),
            point_type: if i == 0 || i == last_idx {
                "break"
            } else {
                "via"
            },
        })
        .collect();

    let mean_acc = if points.is_empty() {
        10.0
    } else {
        (points.iter().map(|p| p.gps_accuracy_m).sum::<f64>() / points.len() as f64)
            .clamp(4.0, 35.0)
    };

    let req = ValhallaTraceRequest {
        shape,
        costing: "auto",
        shape_match: "map_snap",
        trace_options: ValhallaTraceOptions {
            gps_accuracy: mean_acc,
            search_radius: (mean_acc * 2.5).clamp(15.0, 65.0),
            turn_penalty_factor: 500.0,
        },
        id: session_id.to_string(),
    };

    serde_json::to_string(&req).map_err(|e| format!("Failed to serialize Valhalla request: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinematics::OdometryState;

    fn sample_point(seq: u64, t: f64, lat: f64, lon: f64) -> TracePoint {
        TracePoint {
            seq,
            timestamp_ms: t,
            epoch_ms: 1_700_000_000_000.0 + t,
            lat,
            lon,
            east_m: 0.0,
            north_m: 0.0,
            heading_deg: 90.0,
            speed_mps: 12.0,
            gps_accuracy_m: 4.5,
            odometry_state: OdometryState::Locked,
            video_byte_offset: seq as f64 * 1024.0,
            vo_inliers: 18,
        }
    }

    #[test]
    fn geojson_simplifies_collinear_points() {
        let pts = vec![
            sample_point(0, 0.0, 40.0000, -105.0000),
            sample_point(1, 1000.0, 40.0000, -104.9990),
            sample_point(2, 2000.0, 40.0000, -104.9980),
            sample_point(3, 3000.0, 40.0000, -104.9970),
        ];
        let fc = build_geojson_feature_collection("sess-1", &pts, 1.0, 250.0);
        assert_eq!(fc.features.len(), 5);
        let route = &fc.features[0];
        let props = route.properties.as_ref().unwrap();
        assert_eq!(props["point_count"].as_u64(), Some(4));
        assert_eq!(props["simplified_point_count"].as_u64(), Some(2));
    }

    #[test]
    fn valhalla_payload_serializes_cleanly() {
        let pts = vec![
            sample_point(0, 1000.0, 40.0, -105.0),
            sample_point(1, 2000.0, 40.001, -105.0),
            sample_point(2, 3000.0, 40.002, -105.0),
        ];
        let json = build_valhalla_trace_json("sess-2", &pts).unwrap();
        assert!(json.contains("\"shape_match\":\"map_snap\""));
        assert!(json.contains("\"costing\":\"auto\""));
        assert!(json.contains("\"type\":\"via\""));
    }
}
