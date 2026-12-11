/**
 * Garmin Toybox.Position.Quality enum values:
 * 0 = NOT_AVAILABLE, 1 = LAST_KNOWN, 2 = POOR, 3 = USABLE, 4 = GOOD
 */
export type GarminPositionQuality = 0 | 1 | 2 | 3 | 4;

export interface GarminWaypoint {
	id: number;
	lat: number;
	lon: number;
	alt: number;
	acc: GarminPositionQuality | number;
	ts: number;
}

export interface GarminWaypointIngestPayload {
	device: string;
	batchId: string;
	points: GarminWaypoint[];
}

export interface GarminPendingBatch {
	device?: string;
	batchId: string;
	receivedAt: number;
	points: GarminWaypoint[];
}

export interface GarminGetBatchesResponse {
	batches: GarminPendingBatch[];
}

export interface GarminIngestPostResponse {
	ok: boolean;
	batchId: string;
	accepted: number;
	duplicate: boolean;
	receivedAt: number;
}

export interface GarminDeleteBatchResponse {
	ok: boolean;
	batchId: string;
	deleted: boolean;
	remaining: number;
}

export interface PersistedGarminWaypoint extends GarminWaypoint {
	batchId: string;
	device: string;
	receivedAt: number;
	ingestedAt: number;
}

export interface GarminIngestedIdsIndex {
	batchIds: string[];
	pointKeys: string[];
	totalCount: number;
	updatedAt: number;
}

export interface GarminOpfsStats {
	totalCount: number;
	batchCount: number;
	ndjsonBytes: number;
	persistedGranted: boolean;
	opfsSupported: boolean;
	lastIngestedAt: number | null;
}

export interface GarminSyncState {
	polling: boolean;
	online: boolean;
	syncing: boolean;
	opfsCount: number;
	pendingServerBatches: number;
	lastSyncAt: number | null;
	lastBatchId: string | null;
	lastError: string | null;
	opfsSupported: boolean;
	persistedGranted: boolean;
	bridgeStatus?: string;
}
