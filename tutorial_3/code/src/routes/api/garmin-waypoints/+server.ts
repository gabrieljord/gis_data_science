import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
	GarminDeleteBatchResponse,
	GarminGetBatchesResponse,
	GarminIngestPostResponse,
	GarminPendingBatch,
	GarminWaypoint
} from '../../../lib/garmin/types';
import type { RequestHandler } from './$types';

export const prerender = false;

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Authorization',
	'Access-Control-Max-Age': '86400',
	'Cross-Origin-Resource-Policy': 'cross-origin',
	'Cache-Control': 'no-store'
};

const batchStore = new Map<string, GarminPendingBatch>();
let loadedStoreFile: string | null = null;

function getStoreFilePath(): string {
	return (
		process.env.GARMIN_QUEUE_FILE?.trim() ||
		path.join(tmpdir(), 'surveyos-garmin-waypoints-queue.json')
	);
}

function ensureStoreLoaded(): void {
	const filePath = getStoreFilePath();
	if (loadedStoreFile === filePath) return;

	batchStore.clear();
	loadedStoreFile = filePath;

	if (!existsSync(filePath)) return;
	try {
		const raw = readFileSync(filePath, 'utf8');
		const parsed = JSON.parse(raw) as { batches?: GarminPendingBatch[] };
		if (Array.isArray(parsed.batches)) {
			for (const b of parsed.batches) {
				if (b && typeof b.batchId === 'string' && Array.isArray(b.points)) {
					batchStore.set(b.batchId, b);
				}
			}
		}
	} catch (err) {
		console.warn('[garmin-waypoints] Failed to load persisted queue file:', err);
	}
}

function persistStore(): void {
	const filePath = getStoreFilePath();
	const dir = path.dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	const payload: GarminGetBatchesResponse = {
		batches: Array.from(batchStore.values()).sort((a, b) => a.receivedAt - b.receivedAt)
	};
	writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
	renameSync(tmpPath, filePath);
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			...CORS_HEADERS
		}
	});
}

function parseWaypoint(raw: unknown): GarminWaypoint | null {
	if (!raw || typeof raw !== 'object') return null;
	const item = raw as Record<string, unknown>;
	const id = Number(item.id);
	const lat = Number(item.lat);
	const lon = Number(item.lon);
	const alt = item.alt === null || item.alt === undefined ? 0 : Number(item.alt);
	const acc = Number(item.acc);
	const ts = Number(item.ts);

	if (
		!Number.isFinite(id) ||
		!Number.isFinite(lat) ||
		lat < -90 ||
		lat > 90 ||
		!Number.isFinite(lon) ||
		lon < -180 ||
		lon > 180 ||
		!Number.isFinite(alt) ||
		!Number.isFinite(acc) ||
		!Number.isFinite(ts)
	) {
		return null;
	}

	return { id, lat, lon, alt, acc, ts };
}

export const OPTIONS: RequestHandler = async () => {
	return new Response(null, {
		status: 204,
		headers: CORS_HEADERS
	});
};

export const GET: RequestHandler = async () => {
	ensureStoreLoaded();
	const body: GarminGetBatchesResponse = {
		batches: Array.from(batchStore.values()).sort((a, b) => a.receivedAt - b.receivedAt)
	};
	return jsonResponse(body, 200);
};

export const POST: RequestHandler = async ({ request }) => {
	ensureStoreLoaded();

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400);
	}

	if (!body || typeof body !== 'object') {
		return jsonResponse({ ok: false, error: 'Request body must be a JSON object' }, 400);
	}

	const payload = body as Record<string, unknown>;
	const batchId = typeof payload.batchId === 'string' ? payload.batchId.trim() : '';
	if (!batchId) {
		return jsonResponse({ ok: false, error: 'Missing non-empty batchId' }, 400);
	}

	if (!Array.isArray(payload.points)) {
		return jsonResponse({ ok: false, error: 'Missing points array' }, 400);
	}

	const device =
		typeof payload.device === 'string' && payload.device.trim().length > 0
			? payload.device.trim()
			: 'instinct2_solar';

	const existing = batchStore.get(batchId);
	if (existing) {
		const dupRes: GarminIngestPostResponse = {
			ok: true,
			batchId,
			accepted: 0,
			duplicate: true,
			receivedAt: existing.receivedAt
		};
		return jsonResponse(dupRes, 200);
	}

	const validPoints: GarminWaypoint[] = [];
	for (let i = 0; i < payload.points.length; i++) {
		const pt = parseWaypoint(payload.points[i]);
		if (!pt) {
			return jsonResponse({ ok: false, error: `Invalid waypoint at points[${i}]` }, 400);
		}
		validPoints.push(pt);
	}

	const receivedAt = Date.now();
	batchStore.set(batchId, {
		device,
		batchId,
		receivedAt,
		points: validPoints
	});
	persistStore();

	const res: GarminIngestPostResponse = {
		ok: true,
		batchId,
		accepted: validPoints.length,
		duplicate: false,
		receivedAt
	};
	return jsonResponse(res, 201);
};

export const DELETE: RequestHandler = async ({ url }) => {
	ensureStoreLoaded();

	const batchId = url.searchParams.get('batchId')?.trim() ?? '';
	if (!batchId) {
		return jsonResponse({ ok: false, error: 'Missing batchId query parameter' }, 400);
	}

	const deleted = batchStore.delete(batchId);
	if (deleted) {
		persistStore();
	}

	const res: GarminDeleteBatchResponse = {
		ok: true,
		batchId,
		deleted,
		remaining: batchStore.size
	};
	return jsonResponse(res, 200);
};
