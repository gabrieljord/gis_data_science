export type ImuMountMode =
	| 'vehicle_aligned'
	| 'portrait'
	| 'landscape_left'
	| 'landscape_right';

export type OdometryState =
	| 'INITIALIZING'
	| 'WAITING_FOR_GPS'
	| 'LOCKED'
	| 'DEAD_RECKONING'
	| 'STATIONARY';

export interface CameraCalibration {
	mounting_height_m: number;
	pitch_deg: number;
	roll_deg: number;
	yaw_deg: number;
	fx: number;
	fy: number;
	cx: number;
	cy: number;
	image_width: number;
	image_height: number;
}

export interface EngineConfig {
	camera: CameraCalibration;
	imu_mount: ImuMountMode;
	time_origin_ms: number;
}

export interface VoMeasurement {
	dx_fwd_m: number;
	dy_lat_m: number;
	d_yaw_rad: number;
	tracked_count: number;
	inlier_count: number;
	residual_m: number;
	confidence: number;
}

export interface TracePoint {
	seq: number;
	timestamp_ms: number;
	epoch_ms: number;
	lat: number;
	lon: number;
	east_m: number;
	north_m: number;
	heading_deg: number;
	speed_mps: number;
	gps_accuracy_m: number;
	odometry_state: OdometryState;
	video_byte_offset: number;
	vo_inliers: number;
}

export interface EngineTelemetry {
	timestamp_ms: number;
	epoch_ms: number;
	has_gps_origin: boolean;
	lat: number | null;
	lon: number | null;
	east_m: number;
	north_m: number;
	heading_deg: number;
	speed_mps: number;
	gps_accuracy_m: number;
	imu_hz: number;
	total_distance_m: number;
	odometry_state: OdometryState;
	last_vo: VoMeasurement;
	horizon_v: number;
	trace_point_count: number;
	emitted_point: TracePoint | null;
}

export type SessionStatus = 'recording' | 'completed' | 'synced' | 'error';
export type SyncStatus = 'queued' | 'uploading' | 'synced' | 'failed';

export interface SurveySessionRecord {
	id: string;
	created_at_ms: number;
	ended_at_ms: number | null;
	status: SessionStatus;
	video_file: string;
	video_mime: string;
	video_bytes: number;
	distance_m: number;
	point_count: number;
	geojson: string | null;
	valhalla_trace: string | null;
	sync_status?: SyncStatus | null;
	uploaded_bytes?: number;
	target_url?: string | null;
	last_error?: string | null;
}

export interface StorageQuotaInfo {
	usageBytes: number;
	quotaBytes: number;
	freeBytes: number;
}

export interface SessionExportBundle {
	session: SurveySessionRecord;
	geojson: string;
	valhallaTrace: string;
	pointCount: number;
	videoFile: File | null;
}

export type ComputeWorkerRequest =
	| {
			type: 'init';
			config: EngineConfig;
			sab?: SharedArrayBuffer;
			slotCount?: number;
			slotBytes?: number;
	  }
	| { type: 'update_config'; config: EngineConfig }
	| {
			type: 'imu';
			timestampMs: number;
			ax: number;
			ay: number;
			az: number;
			gx: number;
			gy: number;
			gz: number;
	  }
	| {
			type: 'gps';
			timestampMs: number;
			lat: number;
			lon: number;
			accuracyM: number;
			speedMps: number;
			headingDeg: number;
	  }
	| {
			type: 'frame_sab';
			slotIndex: number;
			byteLength: number;
			timestampMs: number;
			width: number;
			height: number;
			videoByteOffset: number;
	  }
	| {
			type: 'frame_buffer';
			buffer: ArrayBuffer;
			timestampMs: number;
			width: number;
			height: number;
			videoByteOffset: number;
	  }
	| { type: 'export'; requestId: string; sessionId: string; simplifyEpsilonM?: number }
	| { type: 'reset' };

export type ComputeWorkerResponse =
	| { type: 'ready'; sabEnabled: boolean; horizonV: number }
	| { type: 'telemetry'; telemetry: EngineTelemetry }
	| { type: 'export_result'; requestId: string; sessionId: string; geojson: string; valhallaTrace: string }
	| { type: 'error'; message: string };

export type StorageWorkerRequest =
	| { type: 'init'; requestId: string }
	| {
			type: 'create_session';
			requestId: string;
			sessionId: string;
			createdAtMs: number;
			videoFile: string;
			videoMime: string;
	  }
	| {
			type: 'append_trace_points';
			requestId?: string;
			sessionId: string;
			points: TracePoint[];
	  }
	| {
			type: 'finalize_session';
			requestId: string;
			sessionId: string;
			endedAtMs: number;
			videoBytes: number;
			distanceM: number;
			pointCount: number;
			geojson: string;
			valhallaTrace: string;
			targetUrl: string;
	  }
	| { type: 'list_sessions'; requestId: string }
	| {
			type: 'query_bbox';
			requestId: string;
			minLon: number;
			maxLon: number;
			minLat: number;
			maxLat: number;
			limit?: number;
	  }
	| { type: 'export_session_bundle'; requestId: string; sessionId: string }
	| {
			type: 'update_sync_progress';
			requestId: string;
			sessionId: string;
			status: SyncStatus;
			uploadedBytes: number;
			totalBytes: number;
			lastError?: string | null;
	  }
	| { type: 'get_quota'; requestId: string }
	| { type: 'delete_session'; requestId: string; sessionId: string };

export type StorageWorkerResponse =
	| {
			type: 'ready';
			requestId: string;
			opfsEnabled: boolean;
			sqliteVersion: string;
			rtreeEnabled: boolean;
			quota: StorageQuotaInfo;
	  }
	| { type: 'ok'; requestId?: string }
	| { type: 'sessions'; requestId: string; sessions: SurveySessionRecord[] }
	| { type: 'bbox_points'; requestId: string; points: TracePoint[] }
	| { type: 'export_bundle'; requestId: string; bundle: SessionExportBundle }
	| { type: 'quota'; requestId: string; quota: StorageQuotaInfo }
	| { type: 'error'; requestId?: string; message: string };
