<script lang="ts">
	import { Capacitor } from '@capacitor/core';
	import { onDestroy, onMount } from 'svelte';
	import GarminSyncBadge from '../lib/components/GarminSyncBadge.svelte';
	import MobileOnlyModal from '../lib/components/MobileOnlyModal.svelte';
	import { isMobileDevice } from '../lib/device';
	import { triggerLocalDownload } from '../lib/download';
	import { GarminSync } from '../lib/garmin/plugins';
	import { createGarminSyncPoller, type GarminSyncPoller } from '../lib/garmin/syncPoller';
	import type { GarminSyncState, PersistedGarminWaypoint } from '../lib/garmin/types';

	const isNativeConnector = Capacitor.isNativePlatform();
	let isMobileAllowed = $state(isNativeConnector || isMobileDevice());
	let isOnline = $state(true);
	let runtimeStarted = false;

	let statusMessage = $state<string>('Initializing Garmin watch waypoint sync...');
	let errorMessage = $state<string | null>(null);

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

		isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

		garminPoller = createGarminSyncPoller();
		unsubscribeGarmin = garminPoller.subscribe((s) => {
			const countChanged = s.opfsCount !== garminSyncState.opfsCount;
			garminSyncState = s;
			if (countChanged) {
				void refreshGarminWaypoints();
			}
		});

		void (async () => {
			try {
				await garminPoller?.start();
				if (typeof window !== 'undefined' && window.location.hash.startsWith('#garmin_import=')) {
					const handoff = await garminPoller?.importFromHandoffHash(window.location.hash);
					window.history.replaceState(null, '', window.location.pathname + window.location.search);
					if (handoff) {
						statusMessage = `Imported ${handoff.newlyWrittenPoints} watch waypoints into PWA OPFS (${handoff.state.opfsCount} total)`;
					}
				}
				await refreshGarminWaypoints();
			} catch (err) {
				errorMessage = err instanceof Error ? err.message : String(err);
			}
		})();

		statusMessage = isNativeConnector
			? 'Garmin Watch BLE Connector (Offline OPFS)'
			: 'Garmin Watch Waypoint Sync (OPFS)';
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
		unsubscribeGarmin?.();
		unsubscribeGarmin = null;
		garminPoller?.stop();
	});
</script>

<svelte:head>
	<title>{isNativeConnector ? 'SurveyOS Garmin Connector' : 'SurveyOS Garmin Sync'}</title>
</svelte:head>

{#if !isMobileAllowed}
	<MobileOnlyModal />
{:else}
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
								{isNativeConnector ? 'GARMIN BLE' : 'WATCH SYNC'}
							</span>
							{#if !isNativeConnector}
								<span
									class={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
										isOnline ? 'bg-emerald-500/20 text-emerald-300' : 'bg-zinc-800 text-zinc-400'
									}`}
								>
									{isOnline ? 'ONLINE' : 'OFFLINE'}
								</span>
							{/if}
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
				{isNativeConnector}
				onSyncNow={handleGarminSyncNow}
				onExportGeoJson={handleExportGarminGeoJson}
				onImportFile={handleImportGarminFile}
				onSendToPwa={isNativeConnector ? handleSendGarminToPwa : undefined}
			/>
		</main>
	</div>
{/if}
