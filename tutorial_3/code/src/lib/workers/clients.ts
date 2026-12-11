import type {
	ComputeWorkerRequest,
	ComputeWorkerResponse,
	EngineConfig,
	EngineTelemetry,
	SessionExportBundle,
	StorageQuotaInfo,
	StorageWorkerRequest,
	StorageWorkerResponse,
	SurveySessionRecord,
	SyncStatus,
	TracePoint
} from '../types';

export interface ComputeClient {
	init: (config: EngineConfig, sab?: SharedArrayBuffer, slotCount?: number, slotBytes?: number) => Promise<{ sabEnabled: boolean; horizonV: number }>;
	updateConfig: (config: EngineConfig) => void;
	pushImu: (timestampMs: number, ax: number, ay: number, az: number, gx: number, gy: number, gz: number) => void;
	pushGps: (timestampMs: number, lat: number, lon: number, accuracyM: number, speedMps: number, headingDeg: number) => void;
	pushFrameSab: (slotIndex: number, byteLength: number, timestampMs: number, width: number, height: number, videoByteOffset: number) => void;
	pushFrameBuffer: (buffer: ArrayBuffer, timestampMs: number, width: number, height: number, videoByteOffset: number) => void;
	exportTrace: (sessionId: string, simplifyEpsilonM?: number) => Promise<{ geojson: string; valhallaTrace: string }>;
	reset: () => void;
	onTelemetry: (cb: (t: EngineTelemetry) => void) => () => void;
	onError: (cb: (msg: string) => void) => () => void;
	dispose: () => void;
}

export function createComputeClient(): ComputeClient {
	const worker = new Worker(new URL('./compute.worker.ts', import.meta.url), { type: 'module' });
	const telemetryListeners = new Set<(t: EngineTelemetry) => void>();
	const errorListeners = new Set<(msg: string) => void>();
	const pendingExports = new Map<
		string,
		{ resolve: (v: { geojson: string; valhallaTrace: string }) => void; reject: (e: Error) => void }
	>();
	let readyPromise: { resolve: (v: { sabEnabled: boolean; horizonV: number }) => void; reject: (e: Error) => void } | null = null;
	let reqCounter = 0;

	worker.onmessage = (ev: MessageEvent<ComputeWorkerResponse>) => {
		const msg = ev.data;
		switch (msg.type) {
			case 'ready':
				readyPromise?.resolve({ sabEnabled: msg.sabEnabled, horizonV: msg.horizonV });
				readyPromise = null;
				break;
			case 'telemetry':
				for (const cb of telemetryListeners) cb(msg.telemetry);
				break;
			case 'export_result': {
				const pending = pendingExports.get(msg.requestId);
				if (pending) {
					pendingExports.delete(msg.requestId);
					pending.resolve({ geojson: msg.geojson, valhallaTrace: msg.valhallaTrace });
				}
				break;
			}
			case 'error':
				if (readyPromise) {
					readyPromise.reject(new Error(msg.message));
					readyPromise = null;
				}
				for (const [id, pending] of pendingExports.entries()) {
					pending.reject(new Error(msg.message));
					pendingExports.delete(id);
				}
				for (const cb of errorListeners) cb(msg.message);
				break;
		}
	};

	worker.onerror = (ev) => {
		const err = new Error(ev.message || 'Compute worker crashed');
		readyPromise?.reject(err);
		readyPromise = null;
		for (const cb of errorListeners) cb(err.message);
	};

	const post = (req: ComputeWorkerRequest, transfer?: Transferable[]) => {
		if (transfer && transfer.length > 0) {
			worker.postMessage(req, transfer);
		} else {
			worker.postMessage(req);
		}
	};

	return {
		init(config, sab, slotCount, slotBytes) {
			return new Promise((resolve, reject) => {
				readyPromise = { resolve, reject };
				post({ type: 'init', config, sab, slotCount, slotBytes });
			});
		},
		updateConfig(config) {
			post({ type: 'update_config', config });
		},
		pushImu(timestampMs, ax, ay, az, gx, gy, gz) {
			post({ type: 'imu', timestampMs, ax, ay, az, gx, gy, gz });
		},
		pushGps(timestampMs, lat, lon, accuracyM, speedMps, headingDeg) {
			post({ type: 'gps', timestampMs, lat, lon, accuracyM, speedMps, headingDeg });
		},
		pushFrameSab(slotIndex, byteLength, timestampMs, width, height, videoByteOffset) {
			post({
				type: 'frame_sab',
				slotIndex,
				byteLength,
				timestampMs,
				width,
				height,
				videoByteOffset
			});
		},
		pushFrameBuffer(buffer, timestampMs, width, height, videoByteOffset) {
			post(
				{
					type: 'frame_buffer',
					buffer,
					timestampMs,
					width,
					height,
					videoByteOffset
				},
				[buffer]
			);
		},
		exportTrace(sessionId, simplifyEpsilonM = 0.75) {
			const requestId = `exp-${++reqCounter}`;
			return new Promise((resolve, reject) => {
				pendingExports.set(requestId, { resolve, reject });
				post({ type: 'export', requestId, sessionId, simplifyEpsilonM });
			});
		},
		reset() {
			post({ type: 'reset' });
		},
		onTelemetry(cb) {
			telemetryListeners.add(cb);
			return () => telemetryListeners.delete(cb);
		},
		onError(cb) {
			errorListeners.add(cb);
			return () => errorListeners.delete(cb);
		},
		dispose() {
			telemetryListeners.clear();
			errorListeners.clear();
			pendingExports.clear();
			worker.terminate();
		}
	};
}

export interface StorageInitResult {
	opfsEnabled: boolean;
	sqliteVersion: string;
	rtreeEnabled: boolean;
	quota: StorageQuotaInfo;
}

export interface StorageClient {
	init: () => Promise<StorageInitResult>;
	createSession: (sessionId: string, createdAtMs: number, videoFile: string, videoMime: string) => Promise<void>;
	appendTracePoints: (sessionId: string, points: TracePoint[]) => void;
	finalizeSession: (args: {
		sessionId: string;
		endedAtMs: number;
		videoBytes: number;
		distanceM: number;
		pointCount: number;
		geojson: string;
		valhallaTrace: string;
		targetUrl: string;
	}) => Promise<void>;
	listSessions: () => Promise<SurveySessionRecord[]>;
	queryBbox: (minLon: number, maxLon: number, minLat: number, maxLat: number, limit?: number) => Promise<TracePoint[]>;
	exportSessionBundle: (sessionId: string) => Promise<SessionExportBundle>;
	updateSyncProgress: (
		sessionId: string,
		status: SyncStatus,
		uploadedBytes: number,
		totalBytes: number,
		lastError?: string | null
	) => Promise<void>;
	getQuota: () => Promise<StorageQuotaInfo>;
	deleteSession: (sessionId: string) => Promise<void>;
	dispose: () => void;
}

export function createStorageClient(): StorageClient {
	const worker = new Worker(new URL('./storage.worker.ts', import.meta.url), { type: 'module' });
	const pending = new Map<
		string,
		{ resolve: (val: StorageWorkerResponse) => void; reject: (err: Error) => void }
	>();
	let counter = 0;

	worker.onmessage = (ev: MessageEvent<StorageWorkerResponse>) => {
		const msg = ev.data;
		if (!msg.requestId) return;
		const entry = pending.get(msg.requestId);
		if (!entry) return;
		pending.delete(msg.requestId);
		if (msg.type === 'error') {
			entry.reject(new Error(msg.message));
		} else {
			entry.resolve(msg);
		}
	};

	worker.onerror = (ev) => {
		const err = new Error(ev.message || 'Storage worker crashed');
		for (const [id, entry] of pending.entries()) {
			entry.reject(err);
			pending.delete(id);
		}
	};

	function call<T extends StorageWorkerResponse>(
		build: (requestId: string) => StorageWorkerRequest
	): Promise<T> {
		const requestId = `st-${++counter}`;
		return new Promise((resolve, reject) => {
			pending.set(requestId, {
				resolve: (res) => resolve(res as T),
				reject
			});
			worker.postMessage(build(requestId));
		});
	}

	return {
		async init() {
			const res = await call<Extract<StorageWorkerResponse, { type: 'ready' }>>((requestId) => ({
				type: 'init',
				requestId
			}));
			return {
				opfsEnabled: res.opfsEnabled,
				sqliteVersion: res.sqliteVersion,
				rtreeEnabled: res.rtreeEnabled,
				quota: res.quota
			};
		},
		async createSession(sessionId, createdAtMs, videoFile, videoMime) {
			await call((requestId) => ({
				type: 'create_session',
				requestId,
				sessionId,
				createdAtMs,
				videoFile,
				videoMime
			}));
		},
		appendTracePoints(sessionId, points) {
			if (points.length === 0) return;
			worker.postMessage({
				type: 'append_trace_points',
				sessionId,
				points
			} satisfies StorageWorkerRequest);
		},
		async finalizeSession(args) {
			await call((requestId) => ({
				type: 'finalize_session',
				requestId,
				...args
			}));
		},
		async listSessions() {
			const res = await call<Extract<StorageWorkerResponse, { type: 'sessions' }>>(
				(requestId) => ({ type: 'list_sessions', requestId })
			);
			return res.sessions;
		},
		async queryBbox(minLon, maxLon, minLat, maxLat, limit) {
			const res = await call<Extract<StorageWorkerResponse, { type: 'bbox_points' }>>(
				(requestId) => ({
					type: 'query_bbox',
					requestId,
					minLon,
					maxLon,
					minLat,
					maxLat,
					limit
				})
			);
			return res.points;
		},
		async exportSessionBundle(sessionId) {
			const res = await call<Extract<StorageWorkerResponse, { type: 'export_bundle' }>>(
				(requestId) => ({ type: 'export_session_bundle', requestId, sessionId })
			);
			return res.bundle;
		},
		async updateSyncProgress(sessionId, status, uploadedBytes, totalBytes, lastError = null) {
			await call((requestId) => ({
				type: 'update_sync_progress',
				requestId,
				sessionId,
				status,
				uploadedBytes,
				totalBytes,
				lastError
			}));
		},
		async getQuota() {
			const res = await call<Extract<StorageWorkerResponse, { type: 'quota' }>>((requestId) => ({
				type: 'get_quota',
				requestId
			}));
			return res.quota;
		},
		async deleteSession(sessionId) {
			await call((requestId) => ({
				type: 'delete_session',
				requestId,
				sessionId
			}));
		},
		dispose() {
			pending.clear();
			worker.terminate();
		}
	};
}
