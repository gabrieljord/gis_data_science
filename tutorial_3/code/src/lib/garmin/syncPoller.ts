import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import {
	decodeGarminHandoffHash,
	encodeGarminHandoffUrl,
	exportGarminWaypointsGeoJson,
	getGarminOpfsStats,
	importGarminWaypointsFromText,
	ingestGarminBatches,
	initGarminOpfsSink,
	readGarminWaypoints
} from './opfsSink';
import {
	GarminSync,
	type GarminBridgeStatusEvent,
	type GarminSyncPluginInterface,
	type GarminWaypointReceivedEvent
} from './plugins';
import type {
	GarminGetBatchesResponse,
	GarminPendingBatch,
	GarminSyncState,
	GarminWaypoint,
	PersistedGarminWaypoint
} from './types';

export const DEFAULT_GARMIN_ENDPOINT = '/api/garmin-waypoints';
export const DEFAULT_PWA_URL = 'https://surveyos.finkegabriel.com/';
export const DEFAULT_POLL_INTERVAL_MS = 5000;

export interface GarminSyncPollerOptions {
	endpoint?: string;
	pollIntervalMs?: number;
	fetchFn?: typeof fetch;
	rootDirOverride?: FileSystemDirectoryHandle;
	isNativePlatform?: boolean;
	nativePlugin?: GarminSyncPluginInterface;
}

export interface GarminSyncPoller {
	start: () => Promise<void>;
	stop: () => void;
	syncNow: () => Promise<GarminSyncState>;
	refreshStats: () => Promise<GarminSyncState>;
	exportGeoJson: () => Promise<{ geojson: string; count: number }>;
	listWaypoints: () => Promise<PersistedGarminWaypoint[]>;
	importFromText: (rawText: string) => Promise<{ newlyWrittenPoints: number; state: GarminSyncState }>;
	importFromHandoffHash: (hash: string) => Promise<{ newlyWrittenPoints: number; state: GarminSyncState } | null>;
	buildPwaHandoffUrl: (basePwaUrl?: string) => Promise<{ url: string; count: number }>;
	getState: () => GarminSyncState;
	subscribe: (listener: (state: GarminSyncState) => void) => () => void;
}

function normalizeNativeWaypoint(raw: unknown): GarminWaypoint | null {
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

function normalizeNativeBatch(data: GarminWaypointReceivedEvent): GarminPendingBatch | null {
	const batchId = typeof data?.batchId === 'string' ? data.batchId.trim() : '';
	if (!batchId || !Array.isArray(data.points)) {
		return null;
	}

	const points: GarminWaypoint[] = [];
	for (const rawPt of data.points) {
		const pt = normalizeNativeWaypoint(rawPt);
		if (pt) {
			points.push(pt);
		}
	}

	const device =
		typeof data.device === 'string' && data.device.trim().length > 0
			? data.device.trim()
			: 'instinct2_solar';
	const receivedAt =
		typeof data.receivedAt === 'number' && Number.isFinite(data.receivedAt)
			? data.receivedAt
			: Date.now();

	return {
		device,
		batchId,
		receivedAt,
		points
	};
}

export function createGarminSyncPoller(options: GarminSyncPollerOptions = {}): GarminSyncPoller {
	const endpoint = options.endpoint ?? DEFAULT_GARMIN_ENDPOINT;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const fetchImpl = options.fetchFn ?? globalThis.fetch.bind(globalThis);
	const rootDirOverride = options.rootDirOverride;
	const nativeMode = options.isNativePlatform ?? Capacitor.isNativePlatform();
	const nativePlugin = options.nativePlugin ?? GarminSync;

	let state: GarminSyncState = {
		polling: false,
		online: nativeMode ? true : typeof navigator !== 'undefined' ? navigator.onLine : true,
		syncing: false,
		opfsCount: 0,
		pendingServerBatches: 0,
		lastSyncAt: null,
		lastBatchId: null,
		lastError: null,
		opfsSupported: false,
		persistedGranted: false
	};

	const listeners = new Set<(s: GarminSyncState) => void>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let inFlight: Promise<GarminSyncState> | null = null;
	let started = false;
	let nativeHandles: PluginListenerHandle[] = [];
	let nativeIngestChain: Promise<GarminSyncState> = Promise.resolve(state);

	function emit(patch: Partial<GarminSyncState>): GarminSyncState {
		state = { ...state, ...patch };
		for (const listener of listeners) {
			listener(state);
		}
		return state;
	}

	function handleNativeConnectionState(status: GarminBridgeStatusEvent): void {
		if (!started) return;
		const bridgeStatus =
			status.registeredDevices > 0
				? `${status.status} (${status.registeredDevices} watch)`
				: status.status;
		if (status.error) {
			emit({ bridgeStatus, lastError: status.error });
		} else if (status.sdkReady) {
			emit({ online: true, bridgeStatus, lastError: null });
		} else {
			emit({ bridgeStatus });
		}
	}

	function handleNativeWaypointEvent(data: GarminWaypointReceivedEvent): Promise<GarminSyncState> {
		const run = nativeIngestChain.then(async () => {
			const batch = normalizeNativeBatch(data);
			if (!batch) {
				return emit({
					syncing: false,
					lastError: 'Invalid Garmin BLE waypoint payload'
				});
			}

			emit({ syncing: true, lastError: null });
			try {
				const ingestResult = await ingestGarminBatches([batch], rootDirOverride);
				return emit({
					syncing: false,
					online: true,
					opfsCount: ingestResult.stats.totalCount,
					opfsSupported: ingestResult.stats.opfsSupported,
					persistedGranted: ingestResult.stats.persistedGranted,
					pendingServerBatches: 0,
					lastSyncAt: Date.now(),
					lastBatchId: batch.batchId,
					lastError: null
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return emit({
					syncing: false,
					lastError: message
				});
			}
		});

		nativeIngestChain = run.catch(() => state);
		return run;
	}

	async function runPollCycle(forceNetwork: boolean): Promise<GarminSyncState> {
		if (nativeMode) {
			emit({ syncing: true, lastError: null });
			try {
				const status = await nativePlugin.reconnect();
				const stats = await getGarminOpfsStats(rootDirOverride);
				const bridgeStatus =
					status.registeredDevices > 0
						? `${status.status} (${status.registeredDevices} watch)`
						: status.status;
				return emit({
					syncing: false,
					online: true,
					opfsCount: stats.totalCount,
					opfsSupported: stats.opfsSupported,
					persistedGranted: stats.persistedGranted,
					pendingServerBatches: 0,
					bridgeStatus,
					lastError: status.error ?? null
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return emit({
					syncing: false,
					lastError: message
				});
			}
		}

		if (inFlight) {
			return inFlight;
		}

		if (!forceNetwork && !state.online) {
			return state;
		}

		inFlight = (async () => {
			emit({ syncing: true, lastError: null });

			try {
				const res = await fetchImpl(endpoint, {
					method: 'GET',
					cache: 'no-store'
				});
				if (!res.ok) {
					throw new Error(`Garmin bridge GET failed (${res.status})`);
				}

				const payload = (await res.json()) as Partial<GarminGetBatchesResponse>;
				const batches = Array.isArray(payload.batches) ? payload.batches : [];
				emit({ pendingServerBatches: batches.length });

				if (batches.length === 0) {
					const stats = await getGarminOpfsStats(rootDirOverride);
					return emit({
						syncing: false,
						online: true,
						opfsCount: stats.totalCount,
						opfsSupported: stats.opfsSupported,
						persistedGranted: stats.persistedGranted,
						pendingServerBatches: 0,
						lastSyncAt: Date.now(),
						lastError: null
					});
				}

				const ingestResult = await ingestGarminBatches(batches, rootDirOverride);

				let remaining = batches.length;
				let lastBatchId = state.lastBatchId;
				for (const batchId of ingestResult.acknowledgedBatchIds) {
					const delRes = await fetchImpl(
						`${endpoint}?batchId=${encodeURIComponent(batchId)}`,
						{
							method: 'DELETE',
							headers: { 'Content-Type': 'application/json' },
							cache: 'no-store'
						}
					);
					if (!delRes.ok) {
						throw new Error(`Garmin bridge DELETE failed for ${batchId} (${delRes.status})`);
					}
					remaining = Math.max(0, remaining - 1);
					lastBatchId = batchId;
				}

				return emit({
					syncing: false,
					online: true,
					opfsCount: ingestResult.stats.totalCount,
					opfsSupported: ingestResult.stats.opfsSupported,
					persistedGranted: ingestResult.stats.persistedGranted,
					pendingServerBatches: remaining,
					lastSyncAt: Date.now(),
					lastBatchId,
					lastError: null
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return emit({
					syncing: false,
					lastError: message
				});
			} finally {
				inFlight = null;
			}
		})();

		return inFlight;
	}

	function startTimer(): void {
		if (timer !== null) return;
		timer = setInterval(() => {
			if (state.online) {
				void runPollCycle(false);
			}
		}, pollIntervalMs);
	}

	function stopTimer(): void {
		if (timer !== null) {
			clearInterval(timer);
			timer = null;
		}
	}

	const onOnline = () => {
		emit({ online: true });
		if (started && !nativeMode) {
			startTimer();
			void runPollCycle(false);
		}
	};

	const onOffline = () => {
		if (nativeMode) return;
		emit({ online: false });
		stopTimer();
	};

	return {
		async start() {
			if (started) return;
			started = true;

			const stats = await initGarminOpfsSink(rootDirOverride);
			const isOnline = nativeMode
				? true
				: typeof navigator !== 'undefined'
					? navigator.onLine
					: true;
			emit({
				polling: true,
				online: isOnline,
				opfsCount: stats.totalCount,
				opfsSupported: stats.opfsSupported,
				persistedGranted: stats.persistedGranted,
				lastSyncAt: stats.lastIngestedAt
			});

			if (nativeMode) {
				const waypointHandle = await nativePlugin.addListener(
					'garminWaypointReceived',
					(data) => {
						void handleNativeWaypointEvent(data);
					}
				);
				const statusHandle = await nativePlugin.addListener('garminConnectionState', (status) => {
					handleNativeConnectionState(status);
				});
				nativeHandles.push(waypointHandle, statusHandle);

				try {
					const status = await nativePlugin.reconnect();
					handleNativeConnectionState(status);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					emit({ lastError: message });
				}
				return;
			}

			if (typeof window !== 'undefined') {
				window.addEventListener('online', onOnline);
				window.addEventListener('offline', onOffline);
			}

			if (isOnline) {
				startTimer();
				await runPollCycle(false);
			}
		},

		stop() {
			if (!started) return;
			started = false;
			stopTimer();
			for (const handle of nativeHandles) {
				void handle.remove();
			}
			nativeHandles = [];
			if (!nativeMode && typeof window !== 'undefined') {
				window.removeEventListener('online', onOnline);
				window.removeEventListener('offline', onOffline);
			}
			emit({ polling: false });
		},

		async syncNow() {
			return runPollCycle(true);
		},

		async refreshStats() {
			const stats = await getGarminOpfsStats(rootDirOverride);
			return emit({
				opfsCount: stats.totalCount,
				opfsSupported: stats.opfsSupported,
				persistedGranted: stats.persistedGranted
			});
		},

		async exportGeoJson() {
			return exportGarminWaypointsGeoJson(rootDirOverride);
		},

		async listWaypoints() {
			return readGarminWaypoints(rootDirOverride);
		},

		async importFromText(rawText: string) {
			const res = await importGarminWaypointsFromText(rawText, rootDirOverride);
			const nextState = emit({
				opfsCount: res.stats.totalCount,
				opfsSupported: res.stats.opfsSupported,
				persistedGranted: res.stats.persistedGranted,
				lastSyncAt: Date.now(),
				lastBatchId: res.acknowledgedBatchIds[res.acknowledgedBatchIds.length - 1] ?? state.lastBatchId,
				lastError: null
			});
			return {
				newlyWrittenPoints: res.newlyWrittenPoints,
				state: nextState
			};
		},

		async importFromHandoffHash(hash: string) {
			const batches = decodeGarminHandoffHash(hash);
			if (!batches || batches.length === 0) {
				return null;
			}
			const res = await ingestGarminBatches(batches, rootDirOverride);
			const nextState = emit({
				opfsCount: res.stats.totalCount,
				opfsSupported: res.stats.opfsSupported,
				persistedGranted: res.stats.persistedGranted,
				lastSyncAt: Date.now(),
				lastBatchId: res.acknowledgedBatchIds[res.acknowledgedBatchIds.length - 1] ?? state.lastBatchId,
				lastError: null
			});
			return {
				newlyWrittenPoints: res.newlyWrittenPoints,
				state: nextState
			};
		},

		async buildPwaHandoffUrl(basePwaUrl = DEFAULT_PWA_URL) {
			const waypoints = await readGarminWaypoints(rootDirOverride);
			return {
				url: encodeGarminHandoffUrl(basePwaUrl, waypoints),
				count: waypoints.length
			};
		},

		getState() {
			return state;
		},

		subscribe(listener) {
			listeners.add(listener);
			listener(state);
			return () => listeners.delete(listener);
		}
	};
}
