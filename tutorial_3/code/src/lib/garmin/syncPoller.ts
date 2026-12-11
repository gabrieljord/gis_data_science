import {
	exportGarminWaypointsGeoJson,
	getGarminOpfsStats,
	ingestGarminBatches,
	initGarminOpfsSink
} from './opfsSink';
import type { GarminGetBatchesResponse, GarminSyncState } from './types';

export const DEFAULT_GARMIN_ENDPOINT = '/api/garmin-waypoints';
export const DEFAULT_POLL_INTERVAL_MS = 5000;

export interface GarminSyncPollerOptions {
	endpoint?: string;
	pollIntervalMs?: number;
	fetchFn?: typeof fetch;
	rootDirOverride?: FileSystemDirectoryHandle;
}

export interface GarminSyncPoller {
	start: () => Promise<void>;
	stop: () => void;
	syncNow: () => Promise<GarminSyncState>;
	refreshStats: () => Promise<GarminSyncState>;
	exportGeoJson: () => Promise<{ geojson: string; count: number }>;
	getState: () => GarminSyncState;
	subscribe: (listener: (state: GarminSyncState) => void) => () => void;
}

export function createGarminSyncPoller(options: GarminSyncPollerOptions = {}): GarminSyncPoller {
	const endpoint = options.endpoint ?? DEFAULT_GARMIN_ENDPOINT;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const fetchImpl = options.fetchFn ?? globalThis.fetch.bind(globalThis);
	const rootDirOverride = options.rootDirOverride;

	let state: GarminSyncState = {
		polling: false,
		online: typeof navigator !== 'undefined' ? navigator.onLine : true,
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

	function emit(patch: Partial<GarminSyncState>): GarminSyncState {
		state = { ...state, ...patch };
		for (const listener of listeners) {
			listener(state);
		}
		return state;
	}

	async function runPollCycle(forceNetwork: boolean): Promise<GarminSyncState> {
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
		if (started) {
			startTimer();
			void runPollCycle(false);
		}
	};

	const onOffline = () => {
		emit({ online: false });
		stopTimer();
	};

	return {
		async start() {
			if (started) return;
			started = true;

			const stats = await initGarminOpfsSink(rootDirOverride);
			const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
			emit({
				polling: true,
				online: isOnline,
				opfsCount: stats.totalCount,
				opfsSupported: stats.opfsSupported,
				persistedGranted: stats.persistedGranted,
				lastSyncAt: stats.lastIngestedAt
			});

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
			if (typeof window !== 'undefined') {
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
