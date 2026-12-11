-- create_network_schema.sql
-- PostgreSQL + PostGIS schema for persisting all SurveyOS application data
-- produced by tutorial_3/code/* (SvelteKit client, OPFS SQLite worker,
-- Rust/Wasm survey_core engine, and resumable backend sync API).

CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------------------------------------------------------------------------
-- 1. Domain Enum Types (matching src/lib/types.ts & survey_core/src/*.rs)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'imu_mount_mode'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE imu_mount_mode AS ENUM (
            'vehicle_aligned',
            'portrait',
            'landscape_left',
            'landscape_right'
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'odometry_state'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE odometry_state AS ENUM (
            'INITIALIZING',
            'WAITING_FOR_GPS',
            'LOCKED',
            'DEAD_RECKONING',
            'STATIONARY'
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'session_status'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE session_status AS ENUM (
            'recording',
            'completed',
            'synced',
            'error'
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'sync_status'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE sync_status AS ENUM (
            'queued',
            'uploading',
            'synced',
            'failed'
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'valhalla_point_type'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE valhalla_point_type AS ENUM (
            'break',
            'via'
        );
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Trigger Helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_point_latlon_geom()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.geom IS NULL AND NEW.lat IS NOT NULL AND NEW.lon IS NOT NULL THEN
            NEW.geom := ST_SetSRID(ST_MakePoint(NEW.lon, NEW.lat), 4326);
        ELSIF NEW.geom IS NOT NULL AND (NEW.lat IS NULL OR NEW.lon IS NULL) THEN
            NEW.lon := ST_X(NEW.geom);
            NEW.lat := ST_Y(NEW.geom);
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF (NEW.lat IS DISTINCT FROM OLD.lat OR NEW.lon IS DISTINCT FROM OLD.lon)
           AND NEW.geom IS NOT DISTINCT FROM OLD.geom
           AND NEW.lat IS NOT NULL
           AND NEW.lon IS NOT NULL THEN
            NEW.geom := ST_SetSRID(ST_MakePoint(NEW.lon, NEW.lat), 4326);
        ELSIF NEW.geom IS DISTINCT FROM OLD.geom
           AND NEW.lat IS NOT DISTINCT FROM OLD.lat
           AND NEW.lon IS NOT DISTINCT FROM OLD.lon
           AND NEW.geom IS NOT NULL THEN
            NEW.lon := ST_X(NEW.geom);
            NEW.lat := ST_Y(NEW.geom);
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- 3. Calibration, Engine Config & Backend Endpoint Settings
--    (EngineConfig, CameraCalibration, VoConfig, PlanarHomography, backendOrigin)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS engine_configs (
    id                  BIGSERIAL PRIMARY KEY,
    name                TEXT UNIQUE,
    backend_origin      TEXT NOT NULL DEFAULT 'https://pul53.local',
    imu_mount           imu_mount_mode NOT NULL DEFAULT 'landscape_left',
    time_origin_ms      DOUBLE PRECISION NOT NULL DEFAULT 0.0,

    -- CameraCalibration (homography.rs / types.ts)
    mounting_height_m   DOUBLE PRECISION NOT NULL DEFAULT 1.35 CHECK (mounting_height_m > 0.1),
    pitch_deg           DOUBLE PRECISION NOT NULL DEFAULT 8.5,
    roll_deg            DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    yaw_deg             DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    fx                  DOUBLE PRECISION NOT NULL DEFAULT 425.0 CHECK (fx > 1.0),
    fy                  DOUBLE PRECISION NOT NULL DEFAULT 425.0 CHECK (fy > 1.0),
    cx                  DOUBLE PRECISION NOT NULL DEFAULT 320.0,
    cy                  DOUBLE PRECISION NOT NULL DEFAULT 180.0,
    image_width         INTEGER NOT NULL DEFAULT 640 CHECK (image_width >= 32),
    image_height        INTEGER NOT NULL DEFAULT 360 CHECK (image_height >= 32),

    -- Derived BEV planar homography diagnostics & VoConfig overrides
    horizon_v           DOUBLE PRECISION,
    h_img_to_gnd        DOUBLE PRECISION[9],
    vo_config           JSONB,

    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 4. Survey Sessions (storage.worker.ts `sessions`, uploader.ts metadata,
--    camera.ts CameraResolutionInfo, kinematics.rs GeoOrigin, geojson.rs)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sessions (
    id                      TEXT PRIMARY KEY,
    config_id               BIGINT REFERENCES engine_configs(id) ON DELETE SET NULL,
    created_at_ms           BIGINT NOT NULL,
    ended_at_ms             BIGINT,
    time_origin_ms          DOUBLE PRECISION,
    status                  session_status NOT NULL DEFAULT 'recording',

    -- Video capture & OPFS / SAB runtime characteristics
    video_file              TEXT NOT NULL,
    video_mime              TEXT NOT NULL,
    video_bytes             BIGINT NOT NULL DEFAULT 0 CHECK (video_bytes >= 0),
    capture_width           INTEGER CHECK (capture_width IS NULL OR capture_width > 0),
    capture_height          INTEGER CHECK (capture_height IS NULL OR capture_height > 0),
    capture_fps             DOUBLE PRECISION CHECK (capture_fps IS NULL OR capture_fps >= 0.0),
    analysis_width          INTEGER NOT NULL DEFAULT 640 CHECK (analysis_width >= 32),
    analysis_height         INTEGER NOT NULL DEFAULT 360 CHECK (analysis_height >= 32),
    analysis_fps            DOUBLE PRECISION NOT NULL DEFAULT 10.0 CHECK (analysis_fps > 0.0),
    sab_enabled             BOOLEAN NOT NULL DEFAULT FALSE,
    opfs_enabled            BOOLEAN NOT NULL DEFAULT FALSE,
    rtree_enabled           BOOLEAN NOT NULL DEFAULT FALSE,
    sqlite_version          TEXT,

    -- Trace summary & GeoJSON route properties
    distance_m              DOUBLE PRECISION NOT NULL DEFAULT 0.0 CHECK (distance_m >= 0.0),
    point_count             INTEGER NOT NULL DEFAULT 0 CHECK (point_count >= 0),
    simplified_point_count  INTEGER CHECK (simplified_point_count IS NULL OR simplified_point_count >= 0),
    simplify_epsilon_m      DOUBLE PRECISION CHECK (simplify_epsilon_m IS NULL OR simplify_epsilon_m >= 0.0),
    start_timestamp_ms      DOUBLE PRECISION,
    end_timestamp_ms        DOUBLE PRECISION,

    -- EKF local tangent ENU origin (GeoOrigin) & simplified PostGIS route LineString
    origin_lat              DOUBLE PRECISION CHECK (origin_lat IS NULL OR (origin_lat BETWEEN -90.0 AND 90.0)),
    origin_lon              DOUBLE PRECISION CHECK (origin_lon IS NULL OR (origin_lon BETWEEN -180.0 AND 180.0)),
    origin_geom             GEOMETRY(Point, 4326),
    route_geom              GEOMETRY(LineString, 4326),

    -- Full JSON payloads from EngineConfig, export_geojson(), export_valhalla_trace()
    engine_config           JSONB,
    geojson                 JSONB,
    valhalla_trace          JSONB,

    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_created_at_ms
    ON sessions (created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_status
    ON sessions (status);

CREATE INDEX IF NOT EXISTS idx_sessions_origin_geom
    ON sessions USING GIST (origin_geom);

CREATE INDEX IF NOT EXISTS idx_sessions_route_geom
    ON sessions USING GIST (route_geom);

CREATE INDEX IF NOT EXISTS idx_sessions_geojson_gin
    ON sessions USING GIN (geojson);

CREATE INDEX IF NOT EXISTS idx_sessions_valhalla_gin
    ON sessions USING GIN (valhalla_trace);

-- ---------------------------------------------------------------------------
-- 5. Trace Points (storage.worker.ts `trace_points` + `trace_points_rtree`
--    replaced natively by PostGIS GEOMETRY(Point, 4326) + GiST spatial index)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS trace_points (
    id                  BIGSERIAL PRIMARY KEY,
    session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq                 BIGINT NOT NULL CHECK (seq >= 0),
    timestamp_ms        DOUBLE PRECISION NOT NULL,
    epoch_ms            DOUBLE PRECISION NOT NULL,
    lat                 DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lon                 DOUBLE PRECISION NOT NULL CHECK (lon BETWEEN -180.0 AND 180.0),
    geom                GEOMETRY(Point, 4326) NOT NULL,
    east_m              DOUBLE PRECISION NOT NULL,
    north_m             DOUBLE PRECISION NOT NULL,
    heading_deg         DOUBLE PRECISION NOT NULL,
    speed_mps           DOUBLE PRECISION NOT NULL,
    gps_accuracy_m      DOUBLE PRECISION NOT NULL,
    odometry_state      odometry_state NOT NULL,
    video_byte_offset   DOUBLE PRECISION NOT NULL DEFAULT 0.0 CHECK (video_byte_offset >= 0.0),
    vo_inliers          INTEGER NOT NULL DEFAULT 0 CHECK (vo_inliers >= 0),

    UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_trace_points_session_seq
    ON trace_points (session_id, seq);

CREATE INDEX IF NOT EXISTS idx_trace_points_timestamp
    ON trace_points (timestamp_ms);

CREATE INDEX IF NOT EXISTS idx_trace_points_epoch
    ON trace_points (epoch_ms);

CREATE INDEX IF NOT EXISTS idx_trace_points_geom
    ON trace_points USING GIST (geom);

-- ---------------------------------------------------------------------------
-- 6. Sync Queue & Resumable Chunked Video Upload State
--    (storage.worker.ts `sync_queue` & sync/uploader.ts endpoints)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sync_queue (
    id              BIGSERIAL PRIMARY KEY,
    session_id      TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
    target_url      TEXT NOT NULL,
    status          sync_status NOT NULL DEFAULT 'queued',
    uploaded_bytes  BIGINT NOT NULL DEFAULT 0 CHECK (uploaded_bytes >= 0),
    total_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    last_error      TEXT,
    updated_at_ms   BIGINT NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sync_queue_status
    ON sync_queue (status);

CREATE TABLE IF NOT EXISTS survey_videos (
    session_id      TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    video_file      TEXT NOT NULL,
    video_mime      TEXT NOT NULL,
    total_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    uploaded_offset BIGINT NOT NULL DEFAULT 0 CHECK (uploaded_offset >= 0),
    storage_uri     TEXT,
    checksum_sha256 TEXT,
    committed       BOOLEAN NOT NULL DEFAULT FALSE,
    committed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS survey_video_chunks (
    id              BIGSERIAL PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES survey_videos(session_id) ON DELETE CASCADE,
    range_start     BIGINT NOT NULL CHECK (range_start >= 0),
    range_end       BIGINT NOT NULL CHECK (range_end >= range_start),
    total_bytes     BIGINT NOT NULL CHECK (total_bytes > 0),
    chunk_bytes     BIGINT GENERATED ALWAYS AS (range_end - range_start + 1) STORED,
    chunk_data      BYTEA,
    storage_uri     TEXT,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (session_id, range_start, range_end)
);

CREATE INDEX IF NOT EXISTS idx_survey_video_chunks_session_range
    ON survey_video_chunks (session_id, range_start);

-- ---------------------------------------------------------------------------
-- 7. Valhalla Map-Matching Request & Matched Road Geometry
--    (survey_core/src/geojson.rs `ValhallaTraceRequest` & `ValhallaShapePoint`)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS valhalla_traces (
    session_id          TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    costing             TEXT NOT NULL DEFAULT 'auto',
    shape_match         TEXT NOT NULL DEFAULT 'map_snap',
    gps_accuracy        DOUBLE PRECISION NOT NULL DEFAULT 10.0 CHECK (gps_accuracy > 0.0),
    search_radius       DOUBLE PRECISION NOT NULL DEFAULT 25.0 CHECK (search_radius > 0.0),
    turn_penalty_factor DOUBLE PRECISION NOT NULL DEFAULT 500.0,
    shape               JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_payload         JSONB,
    matched_geom        GEOMETRY(LineString, 4326),
    matched_response    JSONB,
    matched_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_valhalla_traces_matched_geom
    ON valhalla_traces USING GIST (matched_geom);

CREATE TABLE IF NOT EXISTS valhalla_shape_points (
    id          BIGSERIAL PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES valhalla_traces(session_id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL CHECK (seq >= 0),
    lat         DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lon         DOUBLE PRECISION NOT NULL CHECK (lon BETWEEN -180.0 AND 180.0),
    geom        GEOMETRY(Point, 4326) NOT NULL,
    time_sec    DOUBLE PRECISION NOT NULL CHECK (time_sec >= 0.0),
    point_type  valhalla_point_type NOT NULL,

    UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_valhalla_shape_points_geom
    ON valhalla_shape_points USING GIST (geom);

-- ---------------------------------------------------------------------------
-- 8. Raw Sensor, Visual Odometry & Engine Telemetry Streams
--    (sensors.ts, kinematics.rs, homography.rs, lib.rs EngineTelemetry)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS gps_samples (
    id              BIGSERIAL PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    timestamp_ms    DOUBLE PRECISION NOT NULL,
    epoch_ms        DOUBLE PRECISION,
    lat             DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lon             DOUBLE PRECISION NOT NULL CHECK (lon BETWEEN -180.0 AND 180.0),
    geom            GEOMETRY(Point, 4326) NOT NULL,
    accuracy_m      DOUBLE PRECISION NOT NULL,
    speed_mps       DOUBLE PRECISION NOT NULL DEFAULT -1.0,
    heading_deg     DOUBLE PRECISION NOT NULL DEFAULT -1.0,
    accepted_by_ekf BOOLEAN
);

CREATE INDEX IF NOT EXISTS idx_gps_samples_session_ts
    ON gps_samples (session_id, timestamp_ms);

CREATE INDEX IF NOT EXISTS idx_gps_samples_geom
    ON gps_samples USING GIST (geom);

CREATE TABLE IF NOT EXISTS imu_samples (
    id              BIGSERIAL PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    timestamp_ms    DOUBLE PRECISION NOT NULL,
    epoch_ms        DOUBLE PRECISION,
    ax              DOUBLE PRECISION NOT NULL,
    ay              DOUBLE PRECISION NOT NULL,
    az              DOUBLE PRECISION NOT NULL,
    gx              DOUBLE PRECISION NOT NULL,
    gy              DOUBLE PRECISION NOT NULL,
    gz              DOUBLE PRECISION NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_imu_samples_session_ts
    ON imu_samples (session_id, timestamp_ms);

CREATE TABLE IF NOT EXISTS vo_measurements (
    id                  BIGSERIAL PRIMARY KEY,
    session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    frame_seq           BIGINT,
    timestamp_ms        DOUBLE PRECISION NOT NULL,
    frame_width         INTEGER NOT NULL DEFAULT 640 CHECK (frame_width >= 32),
    frame_height        INTEGER NOT NULL DEFAULT 360 CHECK (frame_height >= 32),
    video_byte_offset   DOUBLE PRECISION NOT NULL DEFAULT 0.0 CHECK (video_byte_offset >= 0.0),
    dx_fwd_m            DOUBLE PRECISION NOT NULL,
    dy_lat_m            DOUBLE PRECISION NOT NULL,
    d_yaw_rad           DOUBLE PRECISION NOT NULL,
    tracked_count       INTEGER NOT NULL CHECK (tracked_count >= 0),
    inlier_count        INTEGER NOT NULL CHECK (inlier_count >= 0),
    residual_m          DOUBLE PRECISION NOT NULL,
    confidence          DOUBLE PRECISION NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0)
);

CREATE INDEX IF NOT EXISTS idx_vo_measurements_session_ts
    ON vo_measurements (session_id, timestamp_ms);

CREATE TABLE IF NOT EXISTS engine_telemetry_snapshots (
    id                  BIGSERIAL PRIMARY KEY,
    session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    timestamp_ms        DOUBLE PRECISION NOT NULL,
    epoch_ms            DOUBLE PRECISION NOT NULL,
    has_gps_origin      BOOLEAN NOT NULL,
    lat                 DOUBLE PRECISION CHECK (lat IS NULL OR (lat BETWEEN -90.0 AND 90.0)),
    lon                 DOUBLE PRECISION CHECK (lon IS NULL OR (lon BETWEEN -180.0 AND 180.0)),
    geom                GEOMETRY(Point, 4326),
    east_m              DOUBLE PRECISION NOT NULL,
    north_m             DOUBLE PRECISION NOT NULL,
    heading_deg         DOUBLE PRECISION NOT NULL,
    speed_mps           DOUBLE PRECISION NOT NULL,
    gps_accuracy_m      DOUBLE PRECISION NOT NULL,
    imu_hz              DOUBLE PRECISION NOT NULL,
    total_distance_m    DOUBLE PRECISION NOT NULL,
    odometry_state      odometry_state NOT NULL,
    horizon_v           DOUBLE PRECISION NOT NULL,
    trace_point_count   INTEGER NOT NULL CHECK (trace_point_count >= 0),
    vo_dx_fwd_m         DOUBLE PRECISION,
    vo_dy_lat_m         DOUBLE PRECISION,
    vo_d_yaw_rad        DOUBLE PRECISION,
    vo_tracked_count    INTEGER,
    vo_inlier_count     INTEGER,
    vo_residual_m       DOUBLE PRECISION,
    vo_confidence       DOUBLE PRECISION,
    emitted_point_seq   BIGINT
);

CREATE INDEX IF NOT EXISTS idx_engine_telemetry_session_ts
    ON engine_telemetry_snapshots (session_id, timestamp_ms);

CREATE INDEX IF NOT EXISTS idx_engine_telemetry_geom
    ON engine_telemetry_snapshots USING GIST (geom);

CREATE TABLE IF NOT EXISTS device_storage_snapshots (
    id              BIGSERIAL PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    recorded_at_ms  BIGINT NOT NULL,
    usage_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (usage_bytes >= 0),
    quota_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (quota_bytes >= 0),
    free_bytes      BIGINT NOT NULL DEFAULT 0 CHECK (free_bytes >= 0),
    opfs_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
    rtree_enabled   BOOLEAN NOT NULL DEFAULT FALSE,
    sab_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
    sqlite_version  TEXT,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_storage_snapshots_session
    ON device_storage_snapshots (session_id, recorded_at_ms DESC);

-- ---------------------------------------------------------------------------
-- 9. Spatial Triggers & Helper Functions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION sync_session_spatial_fields()
RETURNS TRIGGER AS $$
DECLARE
    route_feature JSONB;
    geom_json JSONB;
BEGIN
    -- Keep origin_lat / origin_lon synchronized with origin_geom (Point, 4326)
    IF TG_OP = 'INSERT' THEN
        IF NEW.origin_geom IS NULL AND NEW.origin_lat IS NOT NULL AND NEW.origin_lon IS NOT NULL THEN
            NEW.origin_geom := ST_SetSRID(ST_MakePoint(NEW.origin_lon, NEW.origin_lat), 4326);
        ELSIF NEW.origin_geom IS NOT NULL AND (NEW.origin_lat IS NULL OR NEW.origin_lon IS NULL) THEN
            NEW.origin_lon := ST_X(NEW.origin_geom);
            NEW.origin_lat := ST_Y(NEW.origin_geom);
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF (NEW.origin_lat IS DISTINCT FROM OLD.origin_lat OR NEW.origin_lon IS DISTINCT FROM OLD.origin_lon)
           AND NEW.origin_geom IS NOT DISTINCT FROM OLD.origin_geom
           AND NEW.origin_lat IS NOT NULL
           AND NEW.origin_lon IS NOT NULL THEN
            NEW.origin_geom := ST_SetSRID(ST_MakePoint(NEW.origin_lon, NEW.origin_lat), 4326);
        ELSIF NEW.origin_geom IS DISTINCT FROM OLD.origin_geom
           AND NEW.origin_lat IS NOT DISTINCT FROM OLD.origin_lat
           AND NEW.origin_lon IS NOT DISTINCT FROM OLD.origin_lon
           AND NEW.origin_geom IS NOT NULL THEN
            NEW.origin_lon := ST_X(NEW.origin_geom);
            NEW.origin_lat := ST_Y(NEW.origin_geom);
        END IF;
    END IF;

    -- Extract simplified LineString route_geom and trace properties from GeoJSON FeatureCollection
    IF NEW.geojson IS NOT NULL AND jsonb_typeof(NEW.geojson->'features') = 'array' THEN
        SELECT feat
        INTO route_feature
        FROM jsonb_array_elements(NEW.geojson->'features') AS feat
        WHERE feat->'properties'->>'feature_type' = 'survey_trace'
        LIMIT 1;

        IF route_feature IS NOT NULL THEN
            IF NEW.simplified_point_count IS NULL
               AND (route_feature->'properties'->>'simplified_point_count') IS NOT NULL THEN
                NEW.simplified_point_count := (route_feature->'properties'->>'simplified_point_count')::INTEGER;
            END IF;
            IF NEW.simplify_epsilon_m IS NULL
               AND (route_feature->'properties'->>'simplify_epsilon_m') IS NOT NULL THEN
                NEW.simplify_epsilon_m := (route_feature->'properties'->>'simplify_epsilon_m')::DOUBLE PRECISION;
            END IF;
            IF NEW.start_timestamp_ms IS NULL
               AND (route_feature->'properties'->>'start_timestamp_ms') IS NOT NULL THEN
                NEW.start_timestamp_ms := (route_feature->'properties'->>'start_timestamp_ms')::DOUBLE PRECISION;
            END IF;
            IF NEW.end_timestamp_ms IS NULL
               AND (route_feature->'properties'->>'end_timestamp_ms') IS NOT NULL THEN
                NEW.end_timestamp_ms := (route_feature->'properties'->>'end_timestamp_ms')::DOUBLE PRECISION;
            END IF;

            geom_json := route_feature->'geometry';
            IF geom_json IS NOT NULL
               AND geom_json->>'type' = 'LineString'
               AND jsonb_typeof(geom_json->'coordinates') = 'array'
               AND jsonb_array_length(geom_json->'coordinates') >= 2 THEN
                IF TG_OP = 'INSERT' THEN
                    IF NEW.route_geom IS NULL THEN
                        NEW.route_geom := ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(geom_json::text)), 4326);
                    END IF;
                ELSIF TG_OP = 'UPDATE' THEN
                    IF (NEW.route_geom IS NULL OR NEW.geojson IS DISTINCT FROM OLD.geojson)
                       AND NEW.route_geom IS NOT DISTINCT FROM OLD.route_geom THEN
                        NEW.route_geom := ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(geom_json::text)), 4326);
                    END IF;
                END IF;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_valhalla_trace_fields()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.raw_payload IS NOT NULL THEN
        IF NEW.costing = 'auto' AND (NEW.raw_payload->>'costing') IS NOT NULL THEN
            NEW.costing := NEW.raw_payload->>'costing';
        END IF;
        IF NEW.shape_match = 'map_snap' AND (NEW.raw_payload->>'shape_match') IS NOT NULL THEN
            NEW.shape_match := NEW.raw_payload->>'shape_match';
        END IF;
        IF (NEW.raw_payload->'trace_options'->>'gps_accuracy') IS NOT NULL
           AND NEW.gps_accuracy = 10.0 THEN
            NEW.gps_accuracy := (NEW.raw_payload->'trace_options'->>'gps_accuracy')::DOUBLE PRECISION;
        END IF;
        IF (NEW.raw_payload->'trace_options'->>'search_radius') IS NOT NULL
           AND NEW.search_radius = 25.0 THEN
            NEW.search_radius := (NEW.raw_payload->'trace_options'->>'search_radius')::DOUBLE PRECISION;
        END IF;
        IF (NEW.raw_payload->'trace_options'->>'turn_penalty_factor') IS NOT NULL
           AND NEW.turn_penalty_factor = 500.0 THEN
            NEW.turn_penalty_factor := (NEW.raw_payload->'trace_options'->>'turn_penalty_factor')::DOUBLE PRECISION;
        END IF;
        IF NEW.shape = '[]'::jsonb AND jsonb_typeof(NEW.raw_payload->'shape') = 'array' THEN
            NEW.shape := NEW.raw_payload->'shape';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION rebuild_session_route_geom(p_session_id TEXT)
RETURNS GEOMETRY(LineString, 4326) AS $$
DECLARE
    rebuilt GEOMETRY(LineString, 4326);
    pt_count INTEGER;
    dist_m DOUBLE PRECISION;
BEGIN
    SELECT
        COUNT(*)::INTEGER,
        CASE
            WHEN COUNT(*) >= 2 THEN ST_MakeLine(geom ORDER BY seq)::GEOMETRY(LineString, 4326)
            ELSE NULL
        END
    INTO pt_count, rebuilt
    FROM trace_points
    WHERE session_id = p_session_id;

    dist_m := COALESCE(ST_Length(rebuilt::geography), 0.0);

    UPDATE sessions
    SET
        route_geom = COALESCE(rebuilt, route_geom),
        point_count = CASE WHEN pt_count > 0 THEN pt_count ELSE point_count END,
        distance_m = CASE WHEN dist_m > 0.0 AND distance_m = 0.0 THEN dist_m ELSE distance_m END
    WHERE id = p_session_id;

    RETURN rebuilt;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_engine_configs_updated_at ON engine_configs;
CREATE TRIGGER trg_engine_configs_updated_at
    BEFORE UPDATE ON engine_configs
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS trg_sessions_spatial ON sessions;
CREATE TRIGGER trg_sessions_spatial
    BEFORE INSERT OR UPDATE ON sessions
    FOR EACH ROW EXECUTE FUNCTION sync_session_spatial_fields();

DROP TRIGGER IF EXISTS trg_sessions_updated_at ON sessions;
CREATE TRIGGER trg_sessions_updated_at
    BEFORE UPDATE ON sessions
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS trg_trace_points_geom ON trace_points;
CREATE TRIGGER trg_trace_points_geom
    BEFORE INSERT OR UPDATE ON trace_points
    FOR EACH ROW EXECUTE FUNCTION sync_point_latlon_geom();

DROP TRIGGER IF EXISTS trg_sync_queue_updated_at ON sync_queue;
CREATE TRIGGER trg_sync_queue_updated_at
    BEFORE UPDATE ON sync_queue
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS trg_survey_videos_updated_at ON survey_videos;
CREATE TRIGGER trg_survey_videos_updated_at
    BEFORE UPDATE ON survey_videos
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS trg_valhalla_traces_payload ON valhalla_traces;
CREATE TRIGGER trg_valhalla_traces_payload
    BEFORE INSERT OR UPDATE ON valhalla_traces
    FOR EACH ROW EXECUTE FUNCTION sync_valhalla_trace_fields();

DROP TRIGGER IF EXISTS trg_valhalla_traces_updated_at ON valhalla_traces;
CREATE TRIGGER trg_valhalla_traces_updated_at
    BEFORE UPDATE ON valhalla_traces
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS trg_valhalla_shape_points_geom ON valhalla_shape_points;
CREATE TRIGGER trg_valhalla_shape_points_geom
    BEFORE INSERT OR UPDATE ON valhalla_shape_points
    FOR EACH ROW EXECUTE FUNCTION sync_point_latlon_geom();

DROP TRIGGER IF EXISTS trg_gps_samples_geom ON gps_samples;
CREATE TRIGGER trg_gps_samples_geom
    BEFORE INSERT OR UPDATE ON gps_samples
    FOR EACH ROW EXECUTE FUNCTION sync_point_latlon_geom();

DROP TRIGGER IF EXISTS trg_engine_telemetry_geom ON engine_telemetry_snapshots;
CREATE TRIGGER trg_engine_telemetry_geom
    BEFORE INSERT OR UPDATE ON engine_telemetry_snapshots
    FOR EACH ROW EXECUTE FUNCTION sync_point_latlon_geom();

-- ---------------------------------------------------------------------------
-- 10. Views for Application Queries & GIS Inspection
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW session_overview AS
SELECT
    s.id,
    s.created_at_ms,
    s.ended_at_ms,
    s.status,
    s.video_file,
    s.video_mime,
    s.video_bytes,
    s.distance_m,
    s.point_count,
    s.simplified_point_count,
    s.route_geom,
    s.geojson,
    s.valhalla_trace,
    q.status AS sync_status,
    q.uploaded_bytes,
    q.target_url,
    q.last_error,
    v.uploaded_offset AS server_upload_offset,
    v.committed AS video_committed
FROM sessions s
LEFT JOIN sync_queue q ON q.session_id = s.id
LEFT JOIN survey_videos v ON v.session_id = s.id
ORDER BY s.created_at_ms DESC;

CREATE OR REPLACE VIEW session_trajectories AS
SELECT
    s.id AS session_id,
    s.status,
    s.created_at_ms,
    s.ended_at_ms,
    COUNT(tp.id)::INTEGER AS stored_point_count,
    COUNT(*) FILTER (WHERE tp.odometry_state = 'DEAD_RECKONING')::INTEGER AS dead_reckoning_points,
    AVG(tp.gps_accuracy_m) AS mean_gps_accuracy_m,
    AVG(tp.vo_inliers) AS mean_vo_inliers,
    MIN(tp.timestamp_ms) AS first_timestamp_ms,
    MAX(tp.timestamp_ms) AS last_timestamp_ms,
    CASE
        WHEN COUNT(tp.id) >= 2 THEN ST_MakeLine(tp.geom ORDER BY tp.seq)::GEOMETRY(LineString, 4326)
        ELSE NULL
    END AS raw_route_geom,
    CASE
        WHEN COUNT(tp.id) >= 2 THEN ST_Length(ST_MakeLine(tp.geom ORDER BY tp.seq)::geography)
        ELSE 0.0
    END AS geodesic_length_m,
    ST_Envelope(ST_Collect(tp.geom))::GEOMETRY(Geometry, 4326) AS bbox_geom
FROM sessions s
LEFT JOIN trace_points tp ON tp.session_id = s.id
GROUP BY s.id, s.status, s.created_at_ms, s.ended_at_ms;

CREATE OR REPLACE VIEW geojson_features_view AS
SELECT
    s.id || ':route' AS feature_id,
    'survey_trace'::TEXT AS feature_type,
    s.id AS session_id,
    NULL::BIGINT AS seq,
    jsonb_build_object(
        'feature_type', 'survey_trace',
        'session_id', s.id,
        'distance_m', s.distance_m,
        'point_count', s.point_count,
        'simplified_point_count', s.simplified_point_count,
        'simplify_epsilon_m', s.simplify_epsilon_m,
        'start_timestamp_ms', s.start_timestamp_ms,
        'end_timestamp_ms', s.end_timestamp_ms
    ) AS properties,
    s.route_geom::GEOMETRY(Geometry, 4326) AS geom
FROM sessions s
WHERE s.route_geom IS NOT NULL
UNION ALL
SELECT
    tp.session_id || ':pt:' || tp.seq AS feature_id,
    'sensor_checkpoint'::TEXT AS feature_type,
    tp.session_id,
    tp.seq,
    jsonb_build_object(
        'feature_type', 'sensor_checkpoint',
        'session_id', tp.session_id,
        'seq', tp.seq,
        'timestamp_ms', tp.timestamp_ms,
        'epoch_ms', tp.epoch_ms,
        'heading_deg', tp.heading_deg,
        'speed_mps', tp.speed_mps,
        'gps_accuracy_m', tp.gps_accuracy_m,
        'odometry_state', tp.odometry_state::text,
        'video_byte_offset', tp.video_byte_offset,
        'vo_inliers', tp.vo_inliers
    ) AS properties,
    tp.geom::GEOMETRY(Geometry, 4326) AS geom
FROM trace_points tp;
