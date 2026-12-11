<script lang="ts">
	import { Capacitor } from '@capacitor/core';
	import { onDestroy, onMount } from 'svelte';
	import {
		ANALYSIS_HEIGHT,
		ANALYSIS_WIDTH,
		startCameraPipeline,
		type CameraPipelineHandle
	} from '../lib/capture/camera';
	import { isSharedArrayBufferAvailable } from '../lib/capture/frameRing';
	import {
		createWakeLockController,
		requestSensorPermissions,
		startSensorCapture,
		type SensorCaptureHandle,
		type WakeLockController
	} from '../lib/capture/sensors';
	import GarminSyncBadge from '../lib/components/GarminSyncBadge.svelte';
	import MobileOnlyModal from '../lib/components/MobileOnlyModal.svelte';
	import { isMobileDevice } from '../lib/device';
	import { GarminSync } from '../lib/garmin/plugins';
	import {
		formatBytes,
		formatDistance,
		formatDurationMs,
		gpsAccuracyClasses,
		odometryBadgeClasses
	} from '../lib/format';
	import { createGarminSyncPoller, type GarminSyncPoller } from '../lib/garmin/syncPoller';
	import type { GarminSyncState, PersistedGarminWaypoint } from '../lib/garmin/types';
	import {
		DEFAULT_BACKEND_ORIGIN,
		normalizeBackendOrigin,
		syncSessionToBackend,
		triggerLocalDownload,
		type UploadProgress
	} from '../lib/sync/uploader';
	import type {
		EngineConfig,
		EngineTelemetry,
		ImuMountMode,
		OdometryState,
		StorageQuotaInfo,
		SurveySessionRecord
	} from '../lib/types';
	import {
		createComputeClient,
		createStorageClient,
		type ComputeClient,
		type StorageClient
	} from '../lib/workers/clients';

	interface PathVertex {
		east: number;
		north: number;
		state: OdometryState;
	}

	const CONFIG_STORAGE_KEY = 'surveyos.config.v1';
	const BACKEND_STORAGE_KEY = 'surveyos.backend.v1';

	const DEFAULT_ENGINE_CONFIG: EngineConfig = {
		camera: {
			mounting_height_m: 1.35,
			pitch_deg: 8.5,
			roll_deg: 0.0,
			yaw_deg: 0.0,
			fx: 425.0,
			fy: 425.0,
			cx: 320.0,
			cy: 180.0,
			image_width: ANALYSIS_WIDTH,
			image_height: ANALYSIS_HEIGHT
		},
		imu_mount: 'landscape_left',
		time_origin_ms: 0
	};

	let config = $state<EngineConfig>(structuredClone(DEFAULT_ENGINE_CONFIG));
	let backendOrigin = $state<string>(DEFAULT_BACKEND_ORIGIN);

	let computeClient: ComputeClient | null = null;
	let storageClient: StorageClient | null = null;
	let cameraHandle: CameraPipelineHandle | null = null;
	let sensorHandle: SensorCaptureHandle | null = null;
	let wakeLock: WakeLockController | null = null;

	let videoEl = $state<HTMLVideoElement | null>(null);
	let miniMapCanvas = $state<HTMLCanvasElement | null>(null);

	let workerReady = $state(false);
	let storageReady = $state(false);
	let sabActive = $state(false);
	let opfsDbActive = $state(false);
	let rtreeActive = $state(false);
	let isOnline = $state(true);
	let wakeLockActive = $state(false);
	const isNativeConnector = Capacitor.isNativePlatform();
	let isMobileAllowed = $state(isNativeConnector || isMobileDevice());
	let runtimeStarted = false;

	let isRecording = $state(false);
	let isBusy = $state(false);
	let activeSessionId = $state<string | null>(null);
	let recordingStartMs = $state<number>(0);
	let elapsedMs = $state<number>(0);
	let recordedVideoBytes = $state<number>(0);
	let cameraLabel = $state<string>('4K / 30fps Standby');
	let statusMessage = $state<string>('Initializing Wasm compute & OPFS storage...');
	let errorMessage = $state<string | null>(null);

	let quota = $state<StorageQuotaInfo>({ usageBytes: 0, quotaBytes: 0, freeBytes: 0 });
	let sessions = $state<SurveySessionRecord[]>([]);
	let activeTab = $state<'hud' | 'sessions' | 'calibrate'>('hud');
	let uploadProgressMap = $state<Record<string, UploadProgress>>({});

	let garminPoller: GarminSyncPoller | null = null;
	let unsubscribeGarmin: (() => void) | null = null;
	let garminWaypoints = $state<PersistedGarminWaypoint[]>([]);
	let garminSyncState = $state<GarminSyncState>({
		polling: false,
		online: true,
		syncing: false,
		opfsCount: 0,
		pendingServerBatches: 0,
		lastSyncAt: null,
		lastBatchId: null,
		lastError: null,
		opfsSupported: false,
		persistedGranted: false
	});

	let telemetry = $state<EngineTelemetry>({
		timestamp_ms: 0,
		epoch_ms: 0,
		has_gps_origin: false,
		lat: null,
		lon: null,
		east_m: 0,
		north_m: 0,
		heading_deg: 0,
		speed_mps: 0,
		gps_accuracy_m: 999,
		imu_hz: 0,
		total_distance_m: 0,
		odometry_state: 'INITIALIZING',
		last_vo: {
			dx_fwd_m: 0,
			dy_lat_m: 0,
			d_yaw_rad: 0,
			tracked_count: 0,
			inlier_count: 0,
			residual_m: 0,
			confidence: 0
		},
		horizon_v: 120,
		trace_point_count: 0,
		emitted_point: null
	});

	let pathHistory = $state<PathVertex[]>([]);
	let elapsedTimer: ReturnType<typeof setInterval> | null = null;

	function loadSavedSettings(): void {
		try {
			const rawCfg = localStorage.getItem(CONFIG_STORAGE_KEY);
			if (rawCfg) {
				const parsed = JSON.parse(rawCfg) as Partial<EngineConfig>;
				config = {
					...DEFAULT_ENGINE_CONFIG,
					...parsed,
					camera: {
						...DEFAULT_ENGINE_CONFIG.camera,
						...(parsed.camera ?? {})
					}
				};
			}
			const savedBackend = localStorage.getItem(BACKEND_STORAGE_KEY);
			if (savedBackend) {
				backendOrigin = normalizeBackendOrigin(savedBackend);
			}
		} catch {
			// Ignore malformed storage entries
		}
	}

	function saveSettings(): void {
		try {
			localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
			localStorage.setItem(BACKEND_STORAGE_KEY, normalizeBackendOrigin(backendOrigin));
			computeClient?.updateConfig($state.snapshot(config));
		} catch {
			// Ignore quota errors on localStorage
		}
	}

	function drawMiniMap(): void {
		const canvas = miniMapCanvas;
		if (!canvas) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const rect = canvas.getBoundingClientRect();
		const targetW = Math.max(120, Math.floor(rect.width * dpr));
		const targetH = Math.max(120, Math.floor(rect.height * dpr));
		if (canvas.width !== targetW || canvas.height !== targetH) {
			canvas.width = targetW;
			canvas.height = targetH;
		}

		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		const w = rect.width;
		const h = rect.height;

		ctx.fillStyle = '#09090b';
		ctx.fillRect(0, 0, w, h);

		// Subtle metric grid
		ctx.strokeStyle = '#18181b';
		ctx.lineWidth = 1;
		for (let x = 24; x < w; x += 24) {
			ctx.beginPath();
			ctx.moveTo(x, 0);
			ctx.lineTo(x, h);
			ctx.stroke();
		}
		for (let y = 24; y < h; y += 24) {
			ctx.beginPath();
			ctx.moveTo(0, y);
			ctx.lineTo(w, y);
			ctx.stroke();
		}

		if (pathHistory.length === 0) {
			ctx.fillStyle = '#71717a';
			ctx.font = '12px ui-monospace, monospace';
			ctx.textAlign = 'center';
			ctx.fillText('AWAITING ODOMETRY TRACE', w / 2, h / 2);
			return;
		}

		let minE = pathHistory[0].east;
		let maxE = pathHistory[0].east;
		let minN = pathHistory[0].north;
		let maxN = pathHistory[0].north;
		for (const pt of pathHistory) {
			if (pt.east < minE) minE = pt.east;
			if (pt.east > maxE) maxE = pt.east;
			if (pt.north < minN) minN = pt.north;
			if (pt.north > maxN) maxN = pt.north;
		}
		const span = Math.max(maxE - minE, maxN - minN, 20);
		const pad = 22;
		const scale = Math.min(w - pad * 2, h - pad * 2) / span;
		const midE = (minE + maxE) * 0.5;
		const midN = (minN + maxN) * 0.5;
		const toX = (e: number) => w * 0.5 + (e - midE) * scale;
		const toY = (n: number) => h * 0.5 - (n - midN) * scale;

		// Draw path colored by GPS lock vs dead reckoning
		ctx.lineWidth = 3;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		for (let i = 1; i < pathHistory.length; i++) {
			const prev = pathHistory[i - 1];
			const curr = pathHistory[i];
			ctx.strokeStyle = curr.state === 'DEAD_RECKONING' ? '#f59e0b' : '#10b981';
			ctx.beginPath();
			ctx.moveTo(toX(prev.east), toY(prev.north));
			ctx.lineTo(toX(curr.east), toY(curr.north));
			ctx.stroke();
		}

		// Start beacon
		const start = pathHistory[0];
		ctx.fillStyle = '#10b981';
		ctx.beginPath();
		ctx.arc(toX(start.east), toY(start.north), 4.5, 0, Math.PI * 2);
		ctx.fill();

		// Current vehicle arrow
		const head = pathHistory[pathHistory.length - 1];
		const hx = toX(head.east);
		const hy = toY(head.north);
		const rad = ((telemetry.heading_deg - 90) * Math.PI) / 180;
		ctx.save();
		ctx.translate(hx, hy);
		ctx.rotate(rad);
		ctx.fillStyle = telemetry.odometry_state === 'DEAD_RECKONING' ? '#f59e0b' : '#f43f5e';
		ctx.beginPath();
		ctx.moveTo(9, 0);
		ctx.lineTo(-6, -5);
		ctx.lineTo(-3, 0);
		ctx.lineTo(-6, 5);
		ctx.closePath();
		ctx.fill();
		ctx.restore();

		// Scale bar legend
		ctx.fillStyle = '#a1a1aa';
		ctx.font = '10px ui-monospace, monospace';
		ctx.textAlign = 'left';
		ctx.fillText(`SPAN ${span.toFixed(0)}m`, 8, h - 8);
		ctx.textAlign = 'right';
		ctx.fillText('N ↑', w - 8, 14);
	}

	async function refreshStorageOverview(): Promise<void> {
		if (!storageClient) return;
		const [q, list] = await Promise.all([
			storageClient.getQuota(),
			storageClient.listSessions()
		]);
		quota = q;
		sessions = list;
	}

	async function handleStartRecording(): Promise<void> {
		if (isRecording || isBusy || !computeClient || !storageClient) return;
		isBusy = true;
		errorMessage = null;

		try {
			statusMessage = 'Requesting camera, GPS & motion sensors...';
			const perms = await requestSensorPermissions();
			if (perms.motion === 'denied') {
				throw new Error('Motion sensor permission denied by device.');
			}

			const sessionId = `srv_${new Date().toISOString().replace(/[:.]/g, '-')}`;
			const timeOriginMs = typeof performance !== 'undefined' ? performance.timeOrigin : Date.now();
			config.time_origin_ms = timeOriginMs;

			// Reset trace buffer for the upcoming survey run (engine is re-initialized below)
			pathHistory = [];
			recordedVideoBytes = 0;

			statusMessage = 'Locking rear 4K/30fps camera & OPFS stream...';
			cameraHandle = await startCameraPipeline({
				sessionId,
				previewElement: videoEl,
				onFrameSab: (meta) => {
					computeClient?.pushFrameSab(
						meta.slotIndex,
						meta.byteLength,
						meta.timestampMs,
						meta.width,
						meta.height,
						meta.videoByteOffset
					);
				},
				onFrameBuffer: (meta) => {
					computeClient?.pushFrameBuffer(
						meta.buffer,
						meta.timestampMs,
						meta.width,
						meta.height,
						meta.videoByteOffset
					);
				},
				onChunkWritten: (meta) => {
					recordedVideoBytes = meta.totalBytes;
				},
				onError: (err) => {
					errorMessage = err.message;
				}
			});

			const initCfg = $state.snapshot(config);
			const initRes = await computeClient.init(
				initCfg,
				cameraHandle.frameRing?.sab,
				cameraHandle.frameRing?.slotCount,
				cameraHandle.frameRing?.slotBytes
			);
			sabActive = initRes.sabEnabled;

			await storageClient.createSession(
				sessionId,
				Date.now(),
				cameraHandle.info.opfsFileName,
				cameraHandle.info.mimeType
			);

			sensorHandle = startSensorCapture({
				onImu: (imu) => {
					computeClient?.pushImu(imu.timestampMs, imu.ax, imu.ay, imu.az, imu.gx, imu.gy, imu.gz);
				},
				onGps: (gps) => {
					computeClient?.pushGps(
						gps.timestampMs,
						gps.lat,
						gps.lon,
						gps.accuracyM,
						gps.speedMps,
						gps.headingDeg
					);
				},
				onError: (err) => {
					errorMessage = err.message;
				}
			});

			await wakeLock?.acquire();

			activeSessionId = sessionId;
			recordingStartMs = performance.now();
			elapsedMs = 0;
			elapsedTimer = setInterval(() => {
				elapsedMs = performance.now() - recordingStartMs;
			}, 250);

			const resW = cameraHandle.info.width || '?';
			const resH = cameraHandle.info.height || '?';
			const fps = cameraHandle.info.frameRate ? Math.round(cameraHandle.info.frameRate) : '?';
			cameraLabel = `${resW}x${resH} @ ${fps}fps (${cameraHandle.info.mimeType.split(';')[0]})`;
			isRecording = true;
			statusMessage = `Recording to OPFS: ${cameraHandle.info.opfsFileName}`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
			await cleanupCaptureHandles();
		} finally {
			isBusy = false;
		}
	}

	async function cleanupCaptureHandles(): Promise<number> {
		if (elapsedTimer !== null) {
			clearInterval(elapsedTimer);
			elapsedTimer = null;
		}
		sensorHandle?.stop();
		sensorHandle = null;

		let finalBytes = recordedVideoBytes;
		if (cameraHandle) {
			const stopped = await cameraHandle.stop();
			finalBytes = stopped.totalBytes;
			cameraHandle = null;
		}
		await wakeLock?.release();
		return finalBytes;
	}

	async function handleStopRecording(): Promise<void> {
		if (!isRecording || isBusy) return;
		isBusy = true;
		statusMessage = 'Flushing OPFS video & simplifying GeoJSON trace...';

		try {
			const sessionId = activeSessionId;
			const finalBytes = await cleanupCaptureHandles();
			isRecording = false;
			activeSessionId = null;

			if (sessionId && computeClient && storageClient) {
				const exported = await computeClient.exportTrace(sessionId, 0.75);
				await storageClient.finalizeSession({
					sessionId,
					endedAtMs: Date.now(),
					videoBytes: finalBytes,
					distanceM: telemetry.total_distance_m,
					pointCount: telemetry.trace_point_count,
					geojson: exported.geojson,
					valhallaTrace: exported.valhallaTrace,
					targetUrl: normalizeBackendOrigin(backendOrigin)
				});
				await refreshStorageOverview();
				statusMessage = `Saved ${sessionId} (${formatBytes(finalBytes)})`;
			}
			cameraLabel = '4K / 30fps Standby';
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		} finally {
			isBusy = false;
		}
	}

	async function handleSyncSession(sessionId: string): Promise<void> {
		if (!storageClient) return;
		errorMessage = null;
		try {
			const bundle = await storageClient.exportSessionBundle(sessionId);
			await syncSessionToBackend({
				bundle,
				backendOrigin,
				onProgress: (p) => {
					uploadProgressMap = { ...uploadProgressMap, [sessionId]: p };
				},
				persistProgress: async (sid, status, uploadedBytes, totalBytes, lastError) => {
					await storageClient?.updateSyncProgress(sid, status, uploadedBytes, totalBytes, lastError);
				}
			});
			await refreshStorageOverview();
			statusMessage = `Synced ${sessionId} to ${normalizeBackendOrigin(backendOrigin)}`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
			await refreshStorageOverview();
		}
	}

	async function handleDownloadBundle(
		sessionId: string,
		kind: 'geojson' | 'valhalla' | 'video'
	): Promise<void> {
		if (!storageClient) return;
		try {
			const bundle = await storageClient.exportSessionBundle(sessionId);
			if (kind === 'geojson') {
				triggerLocalDownload(bundle.geojson, `${sessionId}.geojson`, 'application/geo+json');
			} else if (kind === 'valhalla') {
				triggerLocalDownload(bundle.valhallaTrace, `${sessionId}.valhalla.json`, 'application/json');
			} else if (bundle.videoFile) {
				triggerLocalDownload(bundle.videoFile, bundle.session.video_file, bundle.session.video_mime);
			} else {
				errorMessage = 'No OPFS video file found for this session.';
			}
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		}
	}

	async function handleDeleteSession(sessionId: string): Promise<void> {
		if (!storageClient) return;
		await storageClient.deleteSession(sessionId);
		await refreshStorageOverview();
	}

	async function refreshGarminWaypoints(): Promise<void> {
		if (!garminPoller) return;
		garminWaypoints = await garminPoller.listWaypoints();
	}

	async function handleGarminSyncNow(): Promise<void> {
		if (!garminPoller) return;
		await garminPoller.syncNow();
		await refreshGarminWaypoints();
	}

	async function handleImportGarminFile(file: File): Promise<void> {
		if (!garminPoller) return;
		try {
			const text = await file.text();
			const { newlyWrittenPoints, state: nextState } = await garminPoller.importFromText(text);
			await refreshGarminWaypoints();
			statusMessage = `Imported ${newlyWrittenPoints} new waypoints into OPFS (${nextState.opfsCount} total)`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		}
	}

	async function handleSendGarminToPwa(): Promise<void> {
		if (!garminPoller) return;
		try {
			const { url, count } = await garminPoller.buildPwaHandoffUrl();
			if (count === 0) return;
			if (url.length > 32000) {
				statusMessage =
					'Batch exceeds URL handoff size; exporting GeoJSON file for Import File in PWA.';
				await handleExportGarminGeoJson();
				return;
			}
			await GarminSync.openPwaImport({ url });
			statusMessage = `Sent ${count} waypoints to SurveyOS PWA`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		}
	}

	async function handleExportGarminGeoJson(): Promise<void> {
		if (!garminPoller) return;
		try {
			const { geojson, count } = await garminPoller.exportGeoJson();
			if (isNativeConnector) {
				await GarminSync.exportGeoJson({
					filename: 'garmin_waypoints.geojson',
					geojson
				});
			} else {
				triggerLocalDownload(geojson, 'garmin_waypoints.geojson', 'application/geo+json');
			}
			statusMessage = `Exported ${count} Garmin watch waypoints as GeoJSON`;
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		}
	}

	function startRuntime(): void {
		if (runtimeStarted) return;
		runtimeStarted = true;

		loadSavedSettings();
		isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
		sabActive = isSharedArrayBufferAvailable();

		garminPoller = createGarminSyncPoller();
		unsubscribeGarmin = garminPoller.subscribe((s) => {
			const countChanged = s.opfsCount !== garminSyncState.opfsCount;
			garminSyncState = s;
			if (countChanged) {
				void refreshGarminWaypoints();
			}
		});
		void (async () => {
			await garminPoller?.start();
			if (typeof window !== 'undefined' && window.location.hash.startsWith('#garmin_import=')) {
				try {
					const handoff = await garminPoller?.importFromHandoffHash(window.location.hash);
					window.history.replaceState(
						null,
						'',
						window.location.pathname + window.location.search
					);
					if (handoff) {
						statusMessage = `Imported ${handoff.newlyWrittenPoints} watch waypoints into PWA OPFS (${handoff.state.opfsCount} total)`;
					}
				} catch (err) {
					errorMessage = err instanceof Error ? err.message : String(err);
				}
			}
			await refreshGarminWaypoints();
		})();

		if (isNativeConnector) {
			statusMessage = 'Garmin Watch BLE Connector (Offline OPFS)';
			return;
		}

		wakeLock = createWakeLockController((locked) => {
			wakeLockActive = locked;
		});

		void (async () => {
			try {
				storageClient = createStorageClient();
				const st = await storageClient.init();
				opfsDbActive = st.opfsEnabled;
				rtreeActive = st.rtreeEnabled;
				quota = st.quota;
				storageReady = true;
				sessions = await storageClient.listSessions();

				computeClient = createComputeClient();
				computeClient.onTelemetry((t) => {
					telemetry = t;
					if (t.emitted_point != null && activeSessionId) {
						const pt = t.emitted_point;
						storageClient?.appendTracePoints(activeSessionId, [pt]);
						pathHistory.push({
							east: pt.east_m,
							north: pt.north_m,
							state: pt.odometry_state
						});
						drawMiniMap();
					}
				});
				computeClient.onError((msg) => {
					errorMessage = `Compute Engine: ${msg}`;
				});

				const res = await computeClient.init($state.snapshot(config));
				telemetry.horizon_v = res.horizonV;
				workerReady = true;
				statusMessage = st.opfsEnabled
					? `Ready (SQLite ${st.sqliteVersion} OPFS${st.rtreeEnabled ? ' + R-Tree' : ''})`
					: `Ready (SQLite ${st.sqliteVersion} transient fallback)`;
				drawMiniMap();
			} catch (err) {
				errorMessage = err instanceof Error ? err.message : String(err);
				statusMessage = 'Initialization failed';
			}
		})();
	}

	onMount(() => {
		const updateDeviceGate = () => {
			isMobileAllowed = isNativeConnector || isMobileDevice();
			if (isMobileAllowed) {
				startRuntime();
			}
		};

		const onOnlineChange = () => {
			isOnline = navigator.onLine;
		};

		window.addEventListener('online', onOnlineChange);
		window.addEventListener('offline', onOnlineChange);
		window.addEventListener('resize', updateDeviceGate);

		updateDeviceGate();

		return () => {
			window.removeEventListener('online', onOnlineChange);
			window.removeEventListener('offline', onOnlineChange);
			window.removeEventListener('resize', updateDeviceGate);
		};
	});

	onDestroy(() => {
		void cleanupCaptureHandles();
		unsubscribeGarmin?.();
		unsubscribeGarmin = null;
		garminPoller?.stop();
		computeClient?.dispose();
		storageClient?.dispose();
	});

	$effect(() => {
		// Redraw mini-map whenever tab switches back to HUD
		if (activeTab === 'hud' && miniMapCanvas) {
			drawMiniMap();
		}
	});

	const speedKmh = $derived(
		typeof telemetry.speed_mps === 'number' && Number.isFinite(telemetry.speed_mps)
			? Math.max(0, telemetry.speed_mps) * 3.6
			: 0
	);
	const headingDeg = $derived(
		typeof telemetry.heading_deg === 'number' && Number.isFinite(telemetry.heading_deg)
			? telemetry.heading_deg
			: 0
	);
	const gpsAccuracyText = $derived(
		telemetry.has_gps_origin &&
			typeof telemetry.gps_accuracy_m === 'number' &&
			Number.isFinite(telemetry.gps_accuracy_m)
			? `±${telemetry.gps_accuracy_m.toFixed(1)}m`
			: 'WAIT'
	);
	const imuHzText = $derived(
		typeof telemetry.imu_hz === 'number' && Number.isFinite(telemetry.imu_hz) && telemetry.imu_hz > 0
			? `${telemetry.imu_hz.toFixed(0)} Hz`
			: '-- Hz'
	);
	const horizonPct = $derived(
		Math.max(
			5,
			Math.min(
				85,
				((typeof telemetry.horizon_v === 'number' && Number.isFinite(telemetry.horizon_v)
					? telemetry.horizon_v
					: 120) /
					ANALYSIS_HEIGHT) *
					100
			)
		)
	);
</script>

<svelte:head>
	<title>{isNativeConnector ? 'SurveyOS Garmin Connector' : 'SurveyOS Field Capture'}</title>
</svelte:head>

{#if !isMobileAllowed}
	<MobileOnlyModal />
{:else if isNativeConnector}
	<div
		class="flex min-h-dvh flex-col bg-zinc-950 px-4 pt-[max(env(safe-area-inset-top),12dvh)] pb-[max(env(safe-area-inset-bottom),2rem)] text-zinc-100 select-none"
	>
		<main class="mx-auto flex w-full max-w-md flex-col gap-3">
			<header class="rounded-2xl border border-zinc-800 bg-zinc-900/90 px-4 py-3">
				<div class="flex items-center gap-3">
					<div
						class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber-400/50 bg-amber-500/15 font-mono text-sm font-black text-amber-300"
					>
						SØ
					</div>
					<div class="min-w-0">
						<div class="flex items-center gap-2">
							<h1 class="text-sm font-extrabold tracking-wider text-zinc-100 uppercase">
								SurveyOS
							</h1>
							<span
								class="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-sky-300 uppercase"
							>
								GARMIN BLE
							</span>
						</div>
						<p class="truncate font-mono text-[11px] text-zinc-400">{statusMessage}</p>
					</div>
				</div>
			</header>

			{#if errorMessage}
				<div
					role="alert"
					class="flex items-center justify-between gap-3 rounded-2xl border border-rose-500/50 bg-rose-950/90 px-4 py-2.5 text-sm font-semibold text-rose-200"
				>
					<span>{errorMessage}</span>
					<button
						type="button"
						onclick={() => (errorMessage = null)}
						class="min-h-10 shrink-0 rounded-lg border border-rose-400/50 bg-rose-900/60 px-3 py-1 text-xs font-bold uppercase"
					>
						Dismiss
					</button>
				</div>
			{/if}

			<GarminSyncBadge
				syncState={garminSyncState}
				waypoints={garminWaypoints}
				isNativeConnector={true}
				onSyncNow={handleGarminSyncNow}
				onExportGeoJson={handleExportGarminGeoJson}
				onImportFile={handleImportGarminFile}
				onSendToPwa={handleSendGarminToPwa}
			/>
		</main>
	</div>
{:else}
<div class="flex min-h-dvh flex-col bg-zinc-950 text-zinc-100 select-none">
	<!-- Top Field Telemetry Bar -->
	<header class="border-b border-zinc-800 bg-zinc-900/95 px-3 py-2.5">
		<div class="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
			<div class="flex items-center gap-2.5">
				<div
					class="flex h-9 w-9 items-center justify-center rounded-lg border border-amber-400/50 bg-amber-500/15 font-mono text-sm font-black text-amber-300"
				>
					SØ
				</div>
				<div>
					<div class="flex items-center gap-2">
						<h1 class="text-sm font-extrabold tracking-wider text-zinc-100 uppercase">
							SurveyOS
						</h1>
						<span
							class={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
								sabActive
									? 'bg-emerald-500/20 text-emerald-300'
									: 'bg-amber-500/20 text-amber-300'
							}`}
						>
							{sabActive ? 'SAB 0-COPY' : 'FALLBACK BUF'}
						</span>
						<span
							class={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
								isOnline ? 'bg-sky-500/20 text-sky-300' : 'bg-zinc-800 text-zinc-400'
							}`}
						>
							{isOnline ? 'WIFI/NET' : 'OFFLINE'}
						</span>
					</div>
					<p class="truncate font-mono text-[11px] text-zinc-400">{statusMessage}</p>
				</div>
			</div>

			<!-- Live Telemetry Badges -->
			<div class="flex flex-wrap items-center gap-1.5 font-mono text-xs">
				<div
					class={`rounded-md border px-2.5 py-1 font-bold ${gpsAccuracyClasses(
						telemetry.gps_accuracy_m,
						telemetry.has_gps_origin
					)}`}
				>
					GPS {gpsAccuracyText}
				</div>
				<div class="rounded-md border border-zinc-700 bg-zinc-800/90 px-2.5 py-1 font-bold text-zinc-200">
					IMU {imuHzText}
				</div>
				<div
					class={`rounded-md border px-2.5 py-1 font-bold ${odometryBadgeClasses(
						telemetry.odometry_state
					)}`}
				>
					{telemetry.odometry_state}
				</div>
				<div class="rounded-md border border-zinc-700 bg-zinc-800/90 px-2.5 py-1 font-bold text-zinc-200">
					OPFS {quota.freeBytes > 0 ? `${formatBytes(quota.freeBytes)} FREE` : 'READY'}
				</div>
				{#if wakeLockActive}
					<div
						class="rounded-md border border-amber-400/60 bg-amber-500/20 px-2 py-1 font-bold text-amber-200"
					>
						WAKE LOCK
					</div>
				{/if}
			</div>
		</div>
	</header>

	{#if errorMessage}
		<div
			role="alert"
			class="border-b border-rose-500/50 bg-rose-950/90 px-4 py-2.5 text-sm font-semibold text-rose-200"
		>
			<div class="mx-auto flex max-w-6xl items-center justify-between gap-3">
				<span>{errorMessage}</span>
				<button
					type="button"
					onclick={() => (errorMessage = null)}
					class="min-h-10 rounded-lg border border-rose-400/50 bg-rose-900/60 px-3 py-1 text-xs font-bold uppercase"
				>
					Dismiss
				</button>
			</div>
		</div>
	{/if}

	<!-- Glove-Friendly View Switcher -->
	<nav class="border-b border-zinc-800 bg-zinc-900/60 px-3 py-2">
		<div class="mx-auto grid max-w-6xl grid-cols-3 gap-2">
			<button
				type="button"
				onclick={() => (activeTab = 'hud')}
				class={`min-h-12 rounded-xl border text-sm font-extrabold tracking-wide uppercase transition ${
					activeTab === 'hud'
						? 'border-amber-400 bg-amber-400 text-zinc-950'
						: 'border-zinc-700 bg-zinc-900 text-zinc-300'
				}`}
			>
				Capture HUD
			</button>
			<button
				type="button"
				onclick={() => {
					activeTab = 'sessions';
					void refreshStorageOverview();
				}}
				class={`min-h-12 rounded-xl border text-sm font-extrabold tracking-wide uppercase transition ${
					activeTab === 'sessions'
						? 'border-amber-400 bg-amber-400 text-zinc-950'
						: 'border-zinc-700 bg-zinc-900 text-zinc-300'
				}`}
			>
				Sync ({sessions.length})
			</button>
			<button
				type="button"
				onclick={() => (activeTab = 'calibrate')}
				class={`min-h-12 rounded-xl border text-sm font-extrabold tracking-wide uppercase transition ${
					activeTab === 'calibrate'
						? 'border-amber-400 bg-amber-400 text-zinc-950'
						: 'border-zinc-700 bg-zinc-900 text-zinc-300'
				}`}
			>
				Mount / Config
			</button>
		</div>
	</nav>

	<main class="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-3 p-3">
		{#if activeTab === 'hud'}
			<div class="grid flex-1 gap-3 lg:grid-cols-12">
				<!-- Rear 4K Dashcam Feed + Horizon Overlay -->
				<section
					class="relative flex min-h-[260px] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-black lg:col-span-7"
				>
					<video
						bind:this={videoEl}
						autoplay
						muted
						playsinline
						class="h-full min-h-[260px] w-full object-cover"
					></video>

					<!-- BEV Horizon Guide Line -->
					<div
						class="pointer-events-none absolute inset-x-0 border-t border-dashed border-amber-400/60"
						style={`top: ${horizonPct}%;`}
					>
						<span
							class="ml-2 inline-block rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300"
						>
							HORIZON BEV ROI
						</span>
					</div>

					<!-- Top-Left Camera Stream Overlay -->
					<div
						class="pointer-events-none absolute top-3 left-3 flex flex-col gap-1 rounded-xl border border-zinc-700/80 bg-zinc-950/80 px-3 py-2 font-mono text-xs backdrop-blur-sm"
					>
						<div class="flex items-center gap-2 font-bold">
							<span
								class={`h-2.5 w-2.5 rounded-full ${
									isRecording ? 'animate-pulse bg-rose-500' : 'bg-zinc-500'
								}`}
							></span>
							<span>{isRecording ? formatDurationMs(elapsedMs) : 'STANDBY'}</span>
							<span class="text-zinc-400">|</span>
							<span class="text-amber-300">{formatBytes(recordedVideoBytes)}</span>
						</div>
						<div class="text-[11px] text-zinc-400">{cameraLabel}</div>
					</div>

					<!-- Bottom Metric Bar -->
					<div
						class="pointer-events-none absolute inset-x-3 bottom-3 grid grid-cols-4 gap-2 rounded-xl border border-zinc-700/80 bg-zinc-950/85 p-2.5 font-mono backdrop-blur-sm"
					>
						<div>
							<div class="text-[10px] text-zinc-400 uppercase">Speed</div>
							<div class="text-lg font-black text-zinc-100">
								{speedKmh.toFixed(0)} <span class="text-xs font-normal text-zinc-400">km/h</span>
							</div>
						</div>
						<div>
							<div class="text-[10px] text-zinc-400 uppercase">Distance</div>
							<div class="text-lg font-black text-emerald-300">
								{formatDistance(telemetry.total_distance_m)}
							</div>
						</div>
						<div>
							<div class="text-[10px] text-zinc-400 uppercase">Heading</div>
							<div class="text-lg font-black text-zinc-100">
								{headingDeg.toFixed(0)}°
							</div>
						</div>
						<div>
							<div class="text-[10px] text-zinc-400 uppercase">VO Inliers</div>
							<div class="text-lg font-black text-amber-300">
								{telemetry.last_vo.inlier_count}/{telemetry.last_vo.tracked_count}
							</div>
						</div>
					</div>
				</section>

				<!-- Live Rust-Traced 2D Path Canvas & Coordinates -->
				<section
					class="flex flex-col gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3 lg:col-span-5"
				>
					<div class="flex items-center justify-between font-mono text-xs">
						<span class="font-bold tracking-wider text-zinc-300 uppercase">
							Live Rust VIO Trace
						</span>
						<span class="text-zinc-400">
							{telemetry.trace_point_count} pts
						</span>
					</div>

					<canvas
						bind:this={miniMapCanvas}
						class="h-56 w-full flex-1 rounded-xl border border-zinc-800 bg-zinc-950"
					></canvas>

					<div class="grid grid-cols-2 gap-2 font-mono text-xs">
						<div class="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
							<div class="text-[10px] text-zinc-400 uppercase">WGS84 Position</div>
							<div class="mt-0.5 truncate font-bold text-zinc-100">
								{#if typeof telemetry.lat === 'number' && Number.isFinite(telemetry.lat) && typeof telemetry.lon === 'number' && Number.isFinite(telemetry.lon)}
									{telemetry.lat.toFixed(6)}, {telemetry.lon.toFixed(6)}
								{:else}
									Waiting for GPS fix...
								{/if}
							</div>
						</div>
						<div class="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
							<div class="text-[10px] text-zinc-400 uppercase">OPFS Engine</div>
							<div class="mt-0.5 truncate font-bold text-zinc-100">
								{opfsDbActive ? 'OPFS SQLite' : 'Transient DB'} · {rtreeActive ? 'R-Tree' : 'B-Tree'}
							</div>
						</div>
					</div>
				</section>
			</div>

			<GarminSyncBadge
				syncState={garminSyncState}
				waypoints={garminWaypoints}
				onSyncNow={handleGarminSyncNow}
				onExportGeoJson={handleExportGarminGeoJson}
				onImportFile={handleImportGarminFile}
			/>

			<!-- Massive Glove-Friendly Record / Stop Trigger -->
			<div class="pt-1">
				{#if !isRecording}
					<button
						type="button"
						disabled={!workerReady || !storageReady || isBusy}
						onclick={handleStartRecording}
						class="flex min-h-20 w-full items-center justify-center gap-3 rounded-2xl border-2 border-emerald-400 bg-emerald-500 px-6 text-xl font-black tracking-wider text-zinc-950 uppercase shadow-lg shadow-emerald-500/20 active:scale-[0.99] disabled:opacity-50"
					>
						<span class="h-4 w-4 rounded-full bg-zinc-950"></span>
						{isBusy ? 'Starting Capture...' : 'Start 4K Survey Capture'}
					</button>
				{:else}
					<button
						type="button"
						disabled={isBusy}
						onclick={handleStopRecording}
						class="flex min-h-20 w-full items-center justify-center gap-3 rounded-2xl border-2 border-rose-300 bg-rose-600 px-6 text-xl font-black tracking-wider text-white uppercase shadow-lg shadow-rose-600/30 active:scale-[0.99] disabled:opacity-50"
					>
						<span class="h-4 w-4 rounded-sm bg-white"></span>
						{isBusy ? 'Finalizing OPFS & GeoJSON...' : 'Stop & Save Survey'}
					</button>
				{/if}
			</div>
		{:else if activeTab === 'sessions'}
			<section class="flex flex-col gap-3">
				<div
					class="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-3"
				>
					<div>
						<div class="text-sm font-extrabold uppercase">Local OPFS Sessions</div>
						<div class="font-mono text-xs text-zinc-400">
							Backend Target: {normalizeBackendOrigin(backendOrigin)}
						</div>
					</div>
					<button
						type="button"
						onclick={refreshStorageOverview}
						class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-800 px-4 text-xs font-extrabold uppercase"
					>
						Refresh Quota
					</button>
				</div>

				{#if sessions.length === 0}
					<div
						class="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center font-mono text-sm text-zinc-400"
					>
						No captured sessions stored in OPFS yet.
					</div>
				{:else}
					<div class="flex flex-col gap-3">
						{#each sessions as s (s.id)}
							{@const prog = uploadProgressMap[s.id]}
							<article class="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-4">
								<div class="flex flex-wrap items-start justify-between gap-2">
									<div>
										<h2 class="font-mono text-sm font-extrabold text-zinc-100">{s.id}</h2>
										<p class="font-mono text-xs text-zinc-400">
											{formatDistance(s.distance_m)} · {s.point_count} trace pts ·
											{formatBytes(s.video_bytes)} · {s.video_mime}
										</p>
									</div>
									<span
										class={`rounded-md border px-2.5 py-1 font-mono text-xs font-bold uppercase ${
											s.sync_status === 'synced'
												? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-300'
												: s.sync_status === 'failed'
													? 'border-rose-500/60 bg-rose-500/20 text-rose-200'
													: 'border-amber-400/60 bg-amber-500/20 text-amber-200'
										}`}
									>
										{s.sync_status ?? s.status}
									</span>
								</div>

								{#if prog}
									<div class="mt-3">
										<div class="mb-1 flex justify-between font-mono text-[11px] text-zinc-300">
											<span>SYNC {prog.phase.toUpperCase()}</span>
											<span>{prog.percent}% ({formatBytes(prog.uploadedBytes)})</span>
										</div>
										<div class="h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
											<div
												class="h-full bg-emerald-400 transition-all"
												style={`width: ${prog.percent}%`}
											></div>
										</div>
									</div>
								{/if}

								{#if s.last_error}
									<p class="mt-2 font-mono text-xs text-rose-300">{s.last_error}</p>
								{/if}

								<div class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
									<button
										type="button"
										onclick={() => handleSyncSession(s.id)}
										class="min-h-12 rounded-xl bg-amber-400 px-3 text-xs font-black text-zinc-950 uppercase"
									>
										Sync pul53
									</button>
									<button
										type="button"
										onclick={() => handleDownloadBundle(s.id, 'geojson')}
										class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-xs font-bold uppercase"
									>
										GeoJSON
									</button>
									<button
										type="button"
										onclick={() => handleDownloadBundle(s.id, 'valhalla')}
										class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-xs font-bold uppercase"
									>
										Valhalla
									</button>
									<button
										type="button"
										onclick={() => handleDownloadBundle(s.id, 'video')}
										class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-xs font-bold uppercase"
									>
										Video
									</button>
									<button
										type="button"
										onclick={() => handleDeleteSession(s.id)}
										class="min-h-12 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 text-xs font-bold text-rose-200 uppercase"
									>
										Delete
									</button>
								</div>
							</article>
						{/each}
					</div>
				{/if}
			</section>
		{:else}
			<section class="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-4">
				<h2 class="mb-3 text-sm font-extrabold tracking-wider text-amber-300 uppercase">
					Pixel 7 Camera Extrinsics & Backend Endpoint
				</h2>
				<div class="grid gap-4 sm:grid-cols-2">
					<label class="flex flex-col gap-1.5 text-xs font-bold text-zinc-300 uppercase">
						Mounting Height (m)
						<input
							type="number"
							step="0.05"
							min="0.3"
							max="4.0"
							bind:value={config.camera.mounting_height_m}
							onchange={saveSettings}
							class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-950 px-3 font-mono text-base text-zinc-100"
						/>
					</label>

					<label class="flex flex-col gap-1.5 text-xs font-bold text-zinc-300 uppercase">
						Downward Pitch (deg)
						<input
							type="number"
							step="0.5"
							min="1"
							max="45"
							bind:value={config.camera.pitch_deg}
							onchange={saveSettings}
							class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-950 px-3 font-mono text-base text-zinc-100"
						/>
					</label>

					<label class="flex flex-col gap-1.5 text-xs font-bold text-zinc-300 uppercase">
						Focal Length fx / fy (640x360 px)
						<input
							type="number"
							step="1"
							min="100"
							max="1500"
							value={config.camera.fx}
							onchange={(e) => {
								const v = Number((e.currentTarget as HTMLInputElement).value) || 425;
								config.camera.fx = v;
								config.camera.fy = v;
								saveSettings();
							}}
							class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-950 px-3 font-mono text-base text-zinc-100"
						/>
					</label>

					<label class="flex flex-col gap-1.5 text-xs font-bold text-zinc-300 uppercase">
						IMU Dash Mount Orientation
						<select
							value={config.imu_mount}
							onchange={(e) => {
								config.imu_mount = (e.currentTarget as HTMLSelectElement).value as ImuMountMode;
								saveSettings();
							}}
							class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-950 px-3 font-mono text-base text-zinc-100"
						>
							<option value="landscape_left">Landscape Left (Standard Dash)</option>
							<option value="landscape_right">Landscape Right</option>
							<option value="portrait">Portrait Upright</option>
							<option value="vehicle_aligned">Vehicle ISO 8855</option>
						</select>
					</label>

					<label class="flex flex-col gap-1.5 text-xs font-bold text-zinc-300 uppercase sm:col-span-2">
						Self-Hosted Backend URL (pul53.local)
						<input
							type="url"
							bind:value={backendOrigin}
							onchange={saveSettings}
							placeholder="https://pul53.local"
							class="min-h-12 rounded-xl border border-zinc-700 bg-zinc-950 px-3 font-mono text-base text-zinc-100"
						/>
					</label>
				</div>
			</section>
		{/if}
	</main>
</div>
{/if}
