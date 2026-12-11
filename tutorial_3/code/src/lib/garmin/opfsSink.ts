import type {
	GarminIngestedIdsIndex,
	GarminOpfsStats,
	GarminPendingBatch,
	PersistedGarminWaypoint
} from './types';

const SURVEYOS_OPFS_DIR = 'surveyos';
const NDJSON_FILE = 'garmin_waypoints.ndjson';
const GEOJSON_FILE = 'garmin_waypoints.geojson';
const INDEX_FILE = 'garmin_ingested_ids.json';

let writeChain: Promise<unknown> = Promise.resolve();
let persistedGrantedCache = false;

function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
	const run = writeChain.then(task, task);
	writeChain = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}

export function isOpfsAvailable(rootDirOverride?: FileSystemDirectoryHandle): boolean {
	if (rootDirOverride) return true;
	return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

async function resolveSurveyDir(
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<FileSystemDirectoryHandle> {
	const root =
		rootDirOverride ??
		(typeof navigator !== 'undefined' && navigator.storage?.getDirectory
			? await navigator.storage.getDirectory()
			: null);
	if (!root) {
		throw new Error('Origin Private File System (OPFS) is unavailable in this browser context.');
	}
	return await root.getDirectoryHandle(SURVEYOS_OPFS_DIR, { create: true });
}

async function readIndexFile(dir: FileSystemDirectoryHandle): Promise<GarminIngestedIdsIndex> {
	try {
		const handle = await dir.getFileHandle(INDEX_FILE, { create: true });
		const file = await handle.getFile();
		if (file.size === 0) {
			return { batchIds: [], pointKeys: [], totalCount: 0, updatedAt: 0 };
		}
		const text = await file.text();
		const parsed = JSON.parse(text) as Partial<GarminIngestedIdsIndex>;
		return {
			batchIds: Array.isArray(parsed.batchIds) ? parsed.batchIds.map(String) : [],
			pointKeys: Array.isArray(parsed.pointKeys) ? parsed.pointKeys.map(String) : [],
			totalCount: typeof parsed.totalCount === 'number' ? parsed.totalCount : 0,
			updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
		};
	} catch {
		return { batchIds: [], pointKeys: [], totalCount: 0, updatedAt: 0 };
	}
}

async function writeTextFileReplace(
	dir: FileSystemDirectoryHandle,
	fileName: string,
	content: string
): Promise<void> {
	const handle = await dir.getFileHandle(fileName, { create: true });
	const writable = await handle.createWritable({ keepExistingData: false });
	try {
		await writable.write(new TextEncoder().encode(content));
		await writable.close();
	} catch (err) {
		await writable.abort().catch(() => {});
		throw err;
	}
}

async function appendTextWithByteOffset(
	dir: FileSystemDirectoryHandle,
	fileName: string,
	content: string
): Promise<number> {
	const handle = await dir.getFileHandle(fileName, { create: true });
	const existingFile = await handle.getFile();
	const byteOffset = existingFile.size;
	const encoded = new TextEncoder().encode(content);
	const writable = await handle.createWritable({ keepExistingData: true });
	try {
		await writable.seek(byteOffset);
		await writable.write(encoded);
		await writable.close();
		return byteOffset + encoded.byteLength;
	} catch (err) {
		await writable.abort().catch(() => {});
		throw err;
	}
}

function makePointKey(device: string, id: number, ts: number): string {
	return `${device}:${id}:${ts}`;
}

export function buildGarminWaypointsGeoJson(waypoints: PersistedGarminWaypoint[]): string {
	const features = waypoints.map((wp) => ({
		type: 'Feature' as const,
		id: makePointKey(wp.device, wp.id, wp.ts),
		geometry: {
			type: 'Point' as const,
			coordinates: Number.isFinite(wp.alt) ? [wp.lon, wp.lat, wp.alt] : [wp.lon, wp.lat]
		},
		properties: {
			feature_type: 'garmin_waypoint',
			id: wp.id,
			device: wp.device,
			batch_id: wp.batchId,
			alt_m: wp.alt,
			acc_quality: wp.acc,
			ts: wp.ts,
			iso_time: new Date(wp.ts * 1000).toISOString(),
			received_at_ms: wp.receivedAt,
			ingested_at_ms: wp.ingestedAt
		}
	}));

	return JSON.stringify(
		{
			type: 'FeatureCollection',
			features
		},
		null,
		2
	);
}

async function readNdjsonFromDir(dir: FileSystemDirectoryHandle): Promise<{
	waypoints: PersistedGarminWaypoint[];
	bytes: number;
}> {
	try {
		const handle = await dir.getFileHandle(NDJSON_FILE, { create: true });
		const file = await handle.getFile();
		if (file.size === 0) {
			return { waypoints: [], bytes: 0 };
		}
		const text = await file.text();
		const waypoints: PersistedGarminWaypoint[] = [];
		for (const rawLine of text.split('\n')) {
			const line = rawLine.trim();
			if (!line) continue;
			try {
				const parsed = JSON.parse(line) as PersistedGarminWaypoint;
				if (
					parsed &&
					typeof parsed.lat === 'number' &&
					typeof parsed.lon === 'number' &&
					typeof parsed.id === 'number'
				) {
					waypoints.push(parsed);
				}
			} catch {
				// Skip malformed partial lines if any
			}
		}
		return { waypoints, bytes: file.size };
	} catch {
		return { waypoints: [], bytes: 0 };
	}
}

export async function initGarminOpfsSink(
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<GarminOpfsStats> {
	if (!isOpfsAvailable(rootDirOverride)) {
		return {
			totalCount: 0,
			batchCount: 0,
			ndjsonBytes: 0,
			persistedGranted: false,
			opfsSupported: false,
			lastIngestedAt: null
		};
	}

	if (!rootDirOverride && typeof navigator !== 'undefined' && navigator.storage?.persist) {
		try {
			persistedGrantedCache = await navigator.storage.persist();
		} catch {
			persistedGrantedCache = false;
		}
	}

	return withWriteLock(async () => {
		const dir = await resolveSurveyDir(rootDirOverride);
		await dir.getFileHandle(NDJSON_FILE, { create: true });
		const index = await readIndexFile(dir);
		const { waypoints, bytes } = await readNdjsonFromDir(dir);
		const totalCount = Math.max(waypoints.length, index.totalCount);

		return {
			totalCount,
			batchCount: index.batchIds.length,
			ndjsonBytes: bytes,
			persistedGranted: persistedGrantedCache,
			opfsSupported: true,
			lastIngestedAt: index.updatedAt > 0 ? index.updatedAt : null
		};
	});
}

export async function getGarminOpfsStats(
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<GarminOpfsStats> {
	if (!isOpfsAvailable(rootDirOverride)) {
		return {
			totalCount: 0,
			batchCount: 0,
			ndjsonBytes: 0,
			persistedGranted: persistedGrantedCache,
			opfsSupported: false,
			lastIngestedAt: null
		};
	}

	const dir = await resolveSurveyDir(rootDirOverride);
	const index = await readIndexFile(dir);
	const { waypoints, bytes } = await readNdjsonFromDir(dir);

	return {
		totalCount: waypoints.length || index.totalCount,
		batchCount: index.batchIds.length,
		ndjsonBytes: bytes,
		persistedGranted: persistedGrantedCache,
		opfsSupported: true,
		lastIngestedAt: index.updatedAt > 0 ? index.updatedAt : null
	};
}

export interface IngestGarminBatchesResult {
	acknowledgedBatchIds: string[];
	newlyWrittenPoints: number;
	stats: GarminOpfsStats;
}

export async function ingestGarminBatches(
	batches: GarminPendingBatch[],
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<IngestGarminBatchesResult> {
	return withWriteLock(async () => {
		const dir = await resolveSurveyDir(rootDirOverride);
		const index = await readIndexFile(dir);
		const batchIdSet = new Set<string>(index.batchIds);
		const pointKeySet = new Set<string>(index.pointKeys);

		const now = Date.now();
		const linesToAppend: string[] = [];
		const acknowledgedBatchIds: string[] = [];
		let indexDirty = false;

		for (const batch of batches) {
			if (!batch || typeof batch.batchId !== 'string') continue;
			const device = batch.device?.trim() || 'instinct2_solar';

			if (batchIdSet.has(batch.batchId)) {
				// Already written to OPFS in an earlier cycle; safe for caller to DELETE on bridge.
				acknowledgedBatchIds.push(batch.batchId);
				continue;
			}

			for (const pt of batch.points) {
				const key = makePointKey(device, pt.id, pt.ts);
				if (pointKeySet.has(key)) {
					continue;
				}
				pointKeySet.add(key);
				const record: PersistedGarminWaypoint = {
					...pt,
					batchId: batch.batchId,
					device,
					receivedAt: batch.receivedAt,
					ingestedAt: now
				};
				linesToAppend.push(`${JSON.stringify(record)}\n`);
			}

			batchIdSet.add(batch.batchId);
			acknowledgedBatchIds.push(batch.batchId);
			indexDirty = true;
		}

		let ndjsonBytes = 0;
		if (linesToAppend.length > 0) {
			ndjsonBytes = await appendTextWithByteOffset(dir, NDJSON_FILE, linesToAppend.join(''));
		} else {
			const handle = await dir.getFileHandle(NDJSON_FILE, { create: true });
			const file = await handle.getFile();
			ndjsonBytes = file.size;
		}

		const { waypoints } = await readNdjsonFromDir(dir);
		if (linesToAppend.length > 0) {
			const geojson = buildGarminWaypointsGeoJson(waypoints);
			await writeTextFileReplace(dir, GEOJSON_FILE, geojson);
		}

		const updatedAt = indexDirty ? now : index.updatedAt;
		if (indexDirty) {
			const nextIndex: GarminIngestedIdsIndex = {
				batchIds: Array.from(batchIdSet),
				pointKeys: Array.from(pointKeySet),
				totalCount: waypoints.length,
				updatedAt
			};
			await writeTextFileReplace(dir, INDEX_FILE, JSON.stringify(nextIndex));
		}

		return {
			acknowledgedBatchIds,
			newlyWrittenPoints: linesToAppend.length,
			stats: {
				totalCount: waypoints.length,
				batchCount: batchIdSet.size,
				ndjsonBytes,
				persistedGranted: persistedGrantedCache,
				opfsSupported: true,
				lastIngestedAt: updatedAt > 0 ? updatedAt : null
			}
		};
	});
}

export async function readGarminWaypoints(
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<PersistedGarminWaypoint[]> {
	if (!isOpfsAvailable(rootDirOverride)) return [];
	const dir = await resolveSurveyDir(rootDirOverride);
	const { waypoints } = await readNdjsonFromDir(dir);
	return waypoints;
}

export async function exportGarminWaypointsGeoJson(
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<{ geojson: string; count: number }> {
	return withWriteLock(async () => {
		if (!isOpfsAvailable(rootDirOverride)) {
			return {
				geojson: buildGarminWaypointsGeoJson([]),
				count: 0
			};
		}
		const dir = await resolveSurveyDir(rootDirOverride);
		const { waypoints } = await readNdjsonFromDir(dir);
		const geojson = buildGarminWaypointsGeoJson(waypoints);
		await writeTextFileReplace(dir, GEOJSON_FILE, geojson);
		return {
			geojson,
			count: waypoints.length
		};
	});
}

function toFiniteNumber(val: unknown): number | null {
	const num = typeof val === 'number' ? val : Number(val);
	return Number.isFinite(num) ? num : null;
}

/**
 * Parses GeoJSON FeatureCollection, NDJSON, or Garmin ingest JSON into pending batches
 * and persists them into OPFS via ingestGarminBatches (with deduplication).
 */
export async function importGarminWaypointsFromText(
	rawText: string,
	rootDirOverride?: FileSystemDirectoryHandle
): Promise<IngestGarminBatchesResult> {
	const trimmed = rawText.trim();
	if (!trimmed) {
		throw new Error('Empty waypoint file');
	}

	const fallbackBatchId = `import-${Date.now()}`;
	const batchMap = new Map<string, GarminPendingBatch>();

	const pushPoint = (
		batchId: string,
		device: string,
		receivedAt: number,
		point: PersistedGarminWaypoint | GarminPendingBatch['points'][number]
	) => {
		let batch = batchMap.get(batchId);
		if (!batch) {
			batch = {
				device,
				batchId,
				receivedAt,
				points: []
			};
			batchMap.set(batchId, batch);
		}
		batch.points.push({
			id: point.id,
			lat: point.lat,
			lon: point.lon,
			alt: point.alt,
			acc: point.acc,
			ts: point.ts
		});
	};

	let parsedJson: unknown = null;
	let isWholeJson = false;
	try {
		parsedJson = JSON.parse(trimmed);
		isWholeJson = true;
	} catch {
		// Fall through to NDJSON line parsing
	}

	if (isWholeJson && parsedJson && typeof parsedJson === 'object') {
		const obj = parsedJson as Record<string, unknown>;

		if (obj.type === 'FeatureCollection' && Array.isArray(obj.features)) {
			obj.features.forEach((rawFeature, idx) => {
				if (!rawFeature || typeof rawFeature !== 'object') return;
				const feat = rawFeature as Record<string, unknown>;
				const geom = feat.geometry as Record<string, unknown> | undefined;
				if (!geom || geom.type !== 'Point' || !Array.isArray(geom.coordinates)) return;

				const lon = toFiniteNumber(geom.coordinates[0]);
				const lat = toFiniteNumber(geom.coordinates[1]);
				const coordAlt = geom.coordinates.length > 2 ? toFiniteNumber(geom.coordinates[2]) : null;
				if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
					return;
				}

				const props = (feat.properties && typeof feat.properties === 'object'
					? feat.properties
					: {}) as Record<string, unknown>;
				const id = toFiniteNumber(props.id) ?? idx + 1;
				const alt = toFiniteNumber(props.alt_m) ?? toFiniteNumber(props.alt) ?? coordAlt ?? 0;
				const acc = toFiniteNumber(props.acc_quality) ?? toFiniteNumber(props.acc) ?? 3;
				const ts = toFiniteNumber(props.ts) ?? Math.floor(Date.now() / 1000);
				const device =
					typeof props.device === 'string' && props.device.trim().length > 0
						? props.device.trim()
						: 'instinct2_solar';
				const batchId =
					typeof props.batch_id === 'string' && props.batch_id.trim().length > 0
						? props.batch_id.trim()
						: typeof props.batchId === 'string' && props.batchId.trim().length > 0
							? props.batchId.trim()
							: fallbackBatchId;
				const receivedAt =
					toFiniteNumber(props.received_at_ms) ?? toFiniteNumber(props.receivedAt) ?? Date.now();

				pushPoint(batchId, device, receivedAt, { id, lat, lon, alt, acc, ts });
			});
		} else if (Array.isArray(obj.batches)) {
			for (const b of obj.batches) {
				if (!b || typeof b !== 'object') continue;
				const rec = b as Record<string, unknown>;
				const batchId =
					typeof rec.batchId === 'string' && rec.batchId.trim().length > 0
						? rec.batchId.trim()
						: fallbackBatchId;
				const device =
					typeof rec.device === 'string' && rec.device.trim().length > 0
						? rec.device.trim()
						: 'instinct2_solar';
				const receivedAt = toFiniteNumber(rec.receivedAt) ?? Date.now();
				if (!Array.isArray(rec.points)) continue;
				for (const rawPt of rec.points) {
					if (!rawPt || typeof rawPt !== 'object') continue;
					const pt = rawPt as Record<string, unknown>;
					const id = toFiniteNumber(pt.id);
					const lat = toFiniteNumber(pt.lat);
					const lon = toFiniteNumber(pt.lon);
					const alt = toFiniteNumber(pt.alt) ?? 0;
					const acc = toFiniteNumber(pt.acc) ?? 3;
					const ts = toFiniteNumber(pt.ts) ?? Math.floor(Date.now() / 1000);
					if (id === null || lat === null || lon === null) continue;
					pushPoint(batchId, device, receivedAt, { id, lat, lon, alt, acc, ts });
				}
			}
		} else if (Array.isArray(obj.points)) {
			const batchId =
				typeof obj.batchId === 'string' && obj.batchId.trim().length > 0
					? obj.batchId.trim()
					: fallbackBatchId;
			const device =
				typeof obj.device === 'string' && obj.device.trim().length > 0
					? obj.device.trim()
					: 'instinct2_solar';
			const receivedAt = toFiniteNumber(obj.receivedAt) ?? Date.now();
			for (const rawPt of obj.points) {
				if (!rawPt || typeof rawPt !== 'object') continue;
				const pt = rawPt as Record<string, unknown>;
				const id = toFiniteNumber(pt.id);
				const lat = toFiniteNumber(pt.lat);
				const lon = toFiniteNumber(pt.lon);
				const alt = toFiniteNumber(pt.alt) ?? 0;
				const acc = toFiniteNumber(pt.acc) ?? 3;
				const ts = toFiniteNumber(pt.ts) ?? Math.floor(Date.now() / 1000);
				if (id === null || lat === null || lon === null) continue;
				pushPoint(batchId, device, receivedAt, { id, lat, lon, alt, acc, ts });
			}
		}
	} else {
		const lines = trimmed.split('\n');
		lines.forEach((rawLine, idx) => {
			const line = rawLine.trim();
			if (!line) return;
			try {
				const pt = JSON.parse(line) as Record<string, unknown>;
				const id = toFiniteNumber(pt.id) ?? idx + 1;
				const lat = toFiniteNumber(pt.lat);
				const lon = toFiniteNumber(pt.lon);
				const alt = toFiniteNumber(pt.alt) ?? 0;
				const acc = toFiniteNumber(pt.acc) ?? 3;
				const ts = toFiniteNumber(pt.ts) ?? Math.floor(Date.now() / 1000);
				if (lat === null || lon === null) return;
				const device =
					typeof pt.device === 'string' && pt.device.trim().length > 0
						? pt.device.trim()
						: 'instinct2_solar';
				const batchId =
					typeof pt.batchId === 'string' && pt.batchId.trim().length > 0
						? pt.batchId.trim()
						: fallbackBatchId;
				const receivedAt = toFiniteNumber(pt.receivedAt) ?? Date.now();
				pushPoint(batchId, device, receivedAt, { id, lat, lon, alt, acc, ts });
			} catch {
				// Skip invalid NDJSON lines
			}
		});
	}

	const batches = Array.from(batchMap.values()).filter((b) => b.points.length > 0);
	if (batches.length === 0) {
		throw new Error('No valid Garmin waypoints found in file');
	}

	return ingestGarminBatches(batches, rootDirOverride);
}

const HASH_PREFIX = 'garmin_import=';

function toBase64Url(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): string {
	const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new TextDecoder().decode(bytes);
}

/** Encodes OPFS waypoints into a compact URL hash fragment for offline Android -> PWA handoff. */
export function encodeGarminHandoffUrl(
	basePwaUrl: string,
	waypoints: PersistedGarminWaypoint[]
): string {
	const compact = waypoints.map((wp) => [
		wp.id,
		wp.lat,
		wp.lon,
		wp.alt,
		wp.acc,
		wp.ts,
		wp.device,
		wp.batchId,
		wp.receivedAt
	]);
	const encoded = toBase64Url(JSON.stringify(compact));
	const cleanBase = basePwaUrl.split('#')[0];
	return `${cleanBase}#${HASH_PREFIX}${encoded}`;
}

/** Decodes a #garmin_import=... hash fragment into GarminPendingBatch[] for OPFS ingestion. */
export function decodeGarminHandoffHash(hash: string): GarminPendingBatch[] | null {
	const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
	if (!rawHash.startsWith(HASH_PREFIX)) {
		return null;
	}
	const payload = rawHash.slice(HASH_PREFIX.length);
	if (!payload) return null;

	const decoded = JSON.parse(fromBase64Url(payload)) as unknown;
	if (!Array.isArray(decoded)) {
		throw new Error('Invalid Garmin handoff payload');
	}

	const batchMap = new Map<string, GarminPendingBatch>();
	for (const row of decoded) {
		if (!Array.isArray(row) || row.length < 6) continue;
		const id = toFiniteNumber(row[0]);
		const lat = toFiniteNumber(row[1]);
		const lon = toFiniteNumber(row[2]);
		const alt = toFiniteNumber(row[3]) ?? 0;
		const acc = toFiniteNumber(row[4]) ?? 3;
		const ts = toFiniteNumber(row[5]);
		if (id === null || lat === null || lon === null || ts === null) continue;
		const device = typeof row[6] === 'string' && row[6].trim() ? row[6].trim() : 'instinct2_solar';
		const batchId =
			typeof row[7] === 'string' && row[7].trim() ? row[7].trim() : `handoff-${Date.now()}`;
		const receivedAt = toFiniteNumber(row[8]) ?? Date.now();

		let batch = batchMap.get(batchId);
		if (!batch) {
			batch = { device, batchId, receivedAt, points: [] };
			batchMap.set(batchId, batch);
		}
		batch.points.push({ id, lat, lon, alt, acc, ts });
	}

	return Array.from(batchMap.values()).filter((b) => b.points.length > 0);
}
