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
