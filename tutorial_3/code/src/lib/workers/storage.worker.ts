/// <reference lib="webworker" />

import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type {
	OdometryState,
	SessionExportBundle,
	SessionStatus,
	StorageQuotaInfo,
	StorageWorkerRequest,
	StorageWorkerResponse,
	SurveySessionRecord,
	SyncStatus,
	TracePoint
} from '../types';

let db: Database | null = null;
let sqlite: Sqlite3Static | null = null;
let opfsEnabled = false;
let rtreeEnabled = false;

function respond(msg: StorageWorkerResponse): void {
	self.postMessage(msg);
}

async function queryStorageQuota(): Promise<StorageQuotaInfo> {
	if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
		const est = await navigator.storage.estimate();
		const usageBytes = est.usage ?? 0;
		const quotaBytes = est.quota ?? 0;
		return {
			usageBytes,
			quotaBytes,
			freeBytes: Math.max(0, quotaBytes - usageBytes)
		};
	}
	return { usageBytes: 0, quotaBytes: 0, freeBytes: 0 };
}

async function openDatabase(): Promise<void> {
	if (db) return;
	sqlite = await sqlite3InitModule();

	if ('opfs' in sqlite && sqlite.oo1.OpfsDb) {
		try {
			db = new sqlite.oo1.OpfsDb('/surveyos.sqlite3');
			opfsEnabled = true;
		} catch (opfsErr) {
			console.warn('[storage.worker] OpfsDb unavailable, trying OpfsSAHPoolVfs:', opfsErr);
		}
	}

	if (!db && typeof sqlite.installOpfsSAHPoolVfs === 'function') {
		try {
			const pool = await sqlite.installOpfsSAHPoolVfs({
				name: 'opfs-sahpool',
				directory: '/surveyos-sah'
			});
			db = new pool.OpfsSAHPoolDb('/surveyos.sqlite3');
			opfsEnabled = true;
		} catch (poolErr) {
			console.warn('[storage.worker] OpfsSAHPoolVfs unavailable, using transient DB:', poolErr);
		}
	}

	if (!db) {
		db = new sqlite.oo1.DB('/surveyos.sqlite3', 'ct');
		opfsEnabled = false;
	}

	db.exec(`
		PRAGMA foreign_keys = ON;
		PRAGMA temp_store = MEMORY;

		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			created_at_ms INTEGER NOT NULL,
			ended_at_ms INTEGER,
			status TEXT NOT NULL,
			video_file TEXT NOT NULL,
			video_mime TEXT NOT NULL,
			video_bytes INTEGER NOT NULL DEFAULT 0,
			distance_m REAL NOT NULL DEFAULT 0,
			point_count INTEGER NOT NULL DEFAULT 0,
			geojson TEXT,
			valhalla_trace TEXT
		);

		CREATE TABLE IF NOT EXISTS trace_points (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			timestamp_ms REAL NOT NULL,
			epoch_ms REAL NOT NULL,
			lat REAL NOT NULL,
			lon REAL NOT NULL,
			east_m REAL NOT NULL,
			north_m REAL NOT NULL,
			heading_deg REAL NOT NULL,
			speed_mps REAL NOT NULL,
			gps_accuracy_m REAL NOT NULL,
			odometry_state TEXT NOT NULL,
			video_byte_offset REAL NOT NULL,
			vo_inliers INTEGER NOT NULL,
			FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
		);

		CREATE INDEX IF NOT EXISTS idx_trace_points_session_seq
			ON trace_points(session_id, seq);

		CREATE TABLE IF NOT EXISTS sync_queue (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL UNIQUE,
			target_url TEXT NOT NULL,
			status TEXT NOT NULL,
			uploaded_bytes INTEGER NOT NULL DEFAULT 0,
			total_bytes INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			updated_at_ms INTEGER NOT NULL,
			FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
		);
	`);

	try {
		db.exec(`
			CREATE VIRTUAL TABLE IF NOT EXISTS trace_points_rtree USING rtree(
				id, min_lon, max_lon, min_lat, max_lat
			);
		`);
		rtreeEnabled = true;
	} catch (err) {
		console.warn('[storage.worker] R-Tree virtual table unavailable:', err);
		rtreeEnabled = false;
	}
}

function requireDb(): Database {
	if (!db) {
		throw new Error('SQLite database not initialized');
	}
	return db;
}

function insertPoints(sessionId: string, points: TracePoint[]): void {
	if (points.length === 0) return;
	const conn = requireDb();

	conn.transaction(() => {
		const insertPt = conn.prepare(`
			INSERT INTO trace_points (
				session_id, seq, timestamp_ms, epoch_ms, lat, lon,
				east_m, north_m, heading_deg, speed_mps, gps_accuracy_m,
				odometry_state, video_byte_offset, vo_inliers
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const insertRtree = rtreeEnabled
			? conn.prepare(
					'INSERT OR REPLACE INTO trace_points_rtree (id, min_lon, max_lon, min_lat, max_lat) VALUES (?, ?, ?, ?, ?)'
				)
			: null;

		try {
			for (const p of points) {
				insertPt.bind([
					sessionId,
					p.seq,
					p.timestamp_ms,
					p.epoch_ms,
					p.lat,
					p.lon,
					p.east_m,
					p.north_m,
					p.heading_deg,
					p.speed_mps,
					p.gps_accuracy_m,
					p.odometry_state,
					p.video_byte_offset,
					p.vo_inliers
				]);
				insertPt.stepReset();

				if (insertRtree) {
					const rowId = conn.selectValue('SELECT last_insert_rowid()') as number;
					insertRtree.bind([rowId, p.lon, p.lon, p.lat, p.lat]);
					insertRtree.stepReset();
				}
			}
		} finally {
			insertPt.finalize();
			insertRtree?.finalize();
		}
	});
}

function mapSessionRow(row: Record<string, unknown>): SurveySessionRecord {
	return {
		id: String(row.id),
		created_at_ms: Number(row.created_at_ms),
		ended_at_ms: row.ended_at_ms === null ? null : Number(row.ended_at_ms),
		status: String(row.status) as SessionStatus,
		video_file: String(row.video_file),
		video_mime: String(row.video_mime),
		video_bytes: Number(row.video_bytes ?? 0),
		distance_m: Number(row.distance_m ?? 0),
		point_count: Number(row.point_count ?? 0),
		geojson: row.geojson === null ? null : String(row.geojson),
		valhalla_trace: row.valhalla_trace === null ? null : String(row.valhalla_trace),
		sync_status: row.sync_status ? (String(row.sync_status) as SyncStatus) : null,
		uploaded_bytes: row.uploaded_bytes !== undefined ? Number(row.uploaded_bytes) : 0,
		target_url: row.target_url ? String(row.target_url) : null,
		last_error: row.last_error ? String(row.last_error) : null
	};
}

function mapTraceRow(row: Record<string, unknown>): TracePoint {
	return {
		seq: Number(row.seq),
		timestamp_ms: Number(row.timestamp_ms),
		epoch_ms: Number(row.epoch_ms),
		lat: Number(row.lat),
		lon: Number(row.lon),
		east_m: Number(row.east_m),
		north_m: Number(row.north_m),
		heading_deg: Number(row.heading_deg),
		speed_mps: Number(row.speed_mps),
		gps_accuracy_m: Number(row.gps_accuracy_m),
		odometry_state: String(row.odometry_state) as OdometryState,
		video_byte_offset: Number(row.video_byte_offset),
		vo_inliers: Number(row.vo_inliers)
	};
}

async function resolveOpfsVideoFile(fileName: string): Promise<File | null> {
	if (!fileName || typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
		return null;
	}
	try {
		const root = await navigator.storage.getDirectory();
		const handle = await root.getFileHandle(fileName);
		return await handle.getFile();
	} catch {
		return null;
	}
}

async function removeOpfsVideoFile(fileName: string): Promise<void> {
	if (!fileName || typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
		return;
	}
	try {
		const root = await navigator.storage.getDirectory();
		await root.removeEntry(fileName);
	} catch {
		// File may already be absent if session ended before chunks were written.
	}
}

self.onmessage = async (event: MessageEvent<StorageWorkerRequest>) => {
	const msg = event.data;
	try {
		switch (msg.type) {
			case 'init': {
				await openDatabase();
				const quota = await queryStorageQuota();
				respond({
					type: 'ready',
					requestId: msg.requestId,
					opfsEnabled,
					sqliteVersion: sqlite?.version.libVersion ?? 'unknown',
					rtreeEnabled,
					quota
				});
				break;
			}

			case 'create_session': {
				const conn = requireDb();
				conn.exec({
					sql: `INSERT OR REPLACE INTO sessions
						(id, created_at_ms, status, video_file, video_mime, video_bytes, distance_m, point_count)
						VALUES (?, ?, 'recording', ?, ?, 0, 0, 0)`,
					bind: [msg.sessionId, msg.createdAtMs, msg.videoFile, msg.videoMime]
				});
				respond({ type: 'ok', requestId: msg.requestId });
				break;
			}

			case 'append_trace_points': {
				insertPoints(msg.sessionId, msg.points);
				if (msg.requestId) {
					respond({ type: 'ok', requestId: msg.requestId });
				}
				break;
			}

			case 'finalize_session': {
				const conn = requireDb();
				conn.transaction(() => {
					conn.exec({
						sql: `UPDATE sessions
							SET ended_at_ms = ?, status = 'completed', video_bytes = ?,
								distance_m = ?, point_count = ?, geojson = ?, valhalla_trace = ?
							WHERE id = ?`,
						bind: [
							msg.endedAtMs,
							msg.videoBytes,
							msg.distanceM,
							msg.pointCount,
							msg.geojson,
							msg.valhallaTrace,
							msg.sessionId
						]
					});
					conn.exec({
						sql: `INSERT INTO sync_queue
							(session_id, target_url, status, uploaded_bytes, total_bytes, last_error, updated_at_ms)
							VALUES (?, ?, 'queued', 0, ?, NULL, ?)
							ON CONFLICT(session_id) DO UPDATE SET
								target_url = excluded.target_url,
								status = 'queued',
								total_bytes = excluded.total_bytes,
								updated_at_ms = excluded.updated_at_ms`,
						bind: [msg.sessionId, msg.targetUrl, msg.videoBytes, msg.endedAtMs]
					});
				});
				respond({ type: 'ok', requestId: msg.requestId });
				break;
			}

			case 'list_sessions': {
				const conn = requireDb();
				const rows = conn.selectObjects(`
					SELECT s.*, q.status AS sync_status, q.uploaded_bytes, q.target_url, q.last_error
					FROM sessions s
					LEFT JOIN sync_queue q ON q.session_id = s.id
					ORDER BY s.created_at_ms DESC
				`);
				respond({
					type: 'sessions',
					requestId: msg.requestId,
					sessions: rows.map(mapSessionRow)
				});
				break;
			}

			case 'query_bbox': {
				const conn = requireDb();
				const limit = msg.limit ?? 2000;
				const rows = rtreeEnabled
					? conn.selectObjects(
							`SELECT tp.* FROM trace_points tp
							 INNER JOIN trace_points_rtree rt ON rt.id = tp.id
							 WHERE rt.min_lon >= ? AND rt.max_lon <= ?
							   AND rt.min_lat >= ? AND rt.max_lat <= ?
							 ORDER BY tp.timestamp_ms ASC
							 LIMIT ?`,
							[msg.minLon, msg.maxLon, msg.minLat, msg.maxLat, limit]
						)
					: conn.selectObjects(
							`SELECT * FROM trace_points
							 WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ?
							 ORDER BY timestamp_ms ASC
							 LIMIT ?`,
							[msg.minLon, msg.maxLon, msg.minLat, msg.maxLat, limit]
						);
				respond({
					type: 'bbox_points',
					requestId: msg.requestId,
					points: rows.map(mapTraceRow)
				});
				break;
			}

			case 'export_session_bundle': {
				const conn = requireDb();
				const row = conn.selectObject(
					`SELECT s.*, q.status AS sync_status, q.uploaded_bytes, q.target_url, q.last_error
					 FROM sessions s
					 LEFT JOIN sync_queue q ON q.session_id = s.id
					 WHERE s.id = ?`,
					[msg.sessionId]
				);
				if (!row) {
					throw new Error(`Session not found: ${msg.sessionId}`);
				}
				const session = mapSessionRow(row);
				const countRow = conn.selectValue(
					'SELECT COUNT(*) FROM trace_points WHERE session_id = ?',
					[msg.sessionId]
				);
				const videoFile = await resolveOpfsVideoFile(session.video_file);
				const bundle: SessionExportBundle = {
					session,
					geojson: session.geojson ?? '{"type":"FeatureCollection","features":[]}',
					valhallaTrace: session.valhalla_trace ?? '{"shape":[]}',
					pointCount: Number(countRow ?? session.point_count),
					videoFile
				};
				respond({
					type: 'export_bundle',
					requestId: msg.requestId,
					bundle
				});
				break;
			}

			case 'update_sync_progress': {
				const conn = requireDb();
				const now = Date.now();
				conn.transaction(() => {
					conn.exec({
						sql: `UPDATE sync_queue
							SET status = ?, uploaded_bytes = ?, total_bytes = ?, last_error = ?, updated_at_ms = ?
							WHERE session_id = ?`,
						bind: [
							msg.status,
							msg.uploadedBytes,
							msg.totalBytes,
							msg.lastError ?? null,
							now,
							msg.sessionId
						]
					});
					if (msg.status === 'synced') {
						conn.exec({
							sql: `UPDATE sessions SET status = 'synced' WHERE id = ?`,
							bind: [msg.sessionId]
						});
					}
				});
				respond({ type: 'ok', requestId: msg.requestId });
				break;
			}

			case 'get_quota': {
				const quota = await queryStorageQuota();
				respond({ type: 'quota', requestId: msg.requestId, quota });
				break;
			}

			case 'delete_session': {
				const conn = requireDb();
				const row = conn.selectObject('SELECT video_file FROM sessions WHERE id = ?', [
					msg.sessionId
				]);
				conn.transaction(() => {
					if (rtreeEnabled) {
						conn.exec({
							sql: `DELETE FROM trace_points_rtree
								WHERE id IN (SELECT id FROM trace_points WHERE session_id = ?)`,
							bind: [msg.sessionId]
						});
					}
					conn.exec({
						sql: 'DELETE FROM trace_points WHERE session_id = ?',
						bind: [msg.sessionId]
					});
					conn.exec({
						sql: 'DELETE FROM sync_queue WHERE session_id = ?',
						bind: [msg.sessionId]
					});
					conn.exec({
						sql: 'DELETE FROM sessions WHERE id = ?',
						bind: [msg.sessionId]
					});
				});
				if (row?.video_file) {
					await removeOpfsVideoFile(String(row.video_file));
				}
				respond({ type: 'ok', requestId: msg.requestId });
				break;
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		respond({
			type: 'error',
			requestId: 'requestId' in msg ? msg.requestId : undefined,
			message
		});
	}
};
