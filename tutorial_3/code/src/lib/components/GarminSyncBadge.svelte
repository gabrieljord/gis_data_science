<script lang="ts">
	import type { GarminSyncState, PersistedGarminWaypoint } from '../garmin/types';

	interface Props {
		syncState: GarminSyncState;
		waypoints?: PersistedGarminWaypoint[];
		isNativeConnector?: boolean;
		onSyncNow: () => void | Promise<void>;
		onExportGeoJson: () => void | Promise<void>;
		onImportFile?: (file: File) => void | Promise<void>;
		onSendToPwa?: () => void | Promise<void>;
	}

	let {
		syncState,
		waypoints = [],
		isNativeConnector = false,
		onSyncNow,
		onExportGeoJson,
		onImportFile,
		onSendToPwa
	}: Props = $props();

	let showPoints = $state(false);
	let fileInputEl = $state<HTMLInputElement | null>(null);

	function formatSyncTime(tsMs: number | null): string {
		if (!tsMs) return 'Never';
		return new Date(tsMs).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
	}

	function formatPointTime(tsSec: number): string {
		if (!Number.isFinite(tsSec) || tsSec <= 0) return '--';
		return new Date(tsSec * 1000).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
	}

	function formatQuality(acc: number): string {
		if (acc >= 4) return 'GOOD';
		if (acc === 3) return 'USABLE';
		if (acc === 2) return 'POOR';
		if (acc === 1) return 'LAST';
		return 'NONE';
	}

	async function handleFileSelect(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file || !onImportFile) return;
		try {
			await onImportFile(file);
			showPoints = true;
		} finally {
			input.value = '';
		}
	}

	const statusDotClass = $derived(
		syncState.lastError
			? 'bg-rose-400'
			: syncState.syncing
				? 'animate-pulse bg-amber-400'
				: syncState.online
					? 'bg-emerald-400'
					: 'bg-zinc-500'
	);

	const statusText = $derived(
		syncState.lastError
			? 'BRIDGE ERR'
			: syncState.syncing
				? 'SYNCING'
				: syncState.online
					? 'BRIDGE LIVE'
					: 'OFFLINE PAUSED'
	);

	const sortedWaypoints = $derived([...waypoints].reverse());
</script>

<section
	aria-label="Garmin Watch Waypoint Sync"
	class="rounded-2xl border border-zinc-800 bg-zinc-900/80 px-3 py-2.5 font-mono text-xs"
>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div class="flex flex-wrap items-center gap-2">
			<span class={`h-2.5 w-2.5 rounded-full ${statusDotClass}`}></span>
			<span class="font-extrabold tracking-wide text-zinc-100 uppercase">
				Watch Marks: {syncState.opfsCount}
			</span>
			<span
				class={`rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase ${
					syncState.lastError
						? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
						: syncState.online
							? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
							: 'border-zinc-700 bg-zinc-800 text-zinc-400'
				}`}
			>
				{statusText}
			</span>
			{#if syncState.bridgeStatus}
				<span
					class="rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-bold text-sky-200 uppercase"
				>
					{syncState.bridgeStatus}
				</span>
			{/if}
			{#if syncState.pendingServerBatches > 0}
				<span
					class="rounded border border-amber-400/50 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-200 uppercase"
				>
					{syncState.pendingServerBatches} queued
				</span>
			{/if}
			<span class="text-[11px] text-zinc-400">
				Last sync: {formatSyncTime(syncState.lastSyncAt)}
			</span>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<button
				type="button"
				disabled={syncState.syncing}
				onclick={() => void onSyncNow()}
				class="min-h-10 rounded-xl border border-amber-400/60 bg-amber-400/15 px-3 text-[11px] font-extrabold text-amber-200 uppercase transition active:scale-[0.98] disabled:opacity-50"
			>
				{syncState.syncing ? 'Syncing...' : 'Sync Now'}
			</button>
			{#if isNativeConnector && onSendToPwa}
				<button
					type="button"
					disabled={syncState.opfsCount === 0}
					onclick={() => void onSendToPwa()}
					class="min-h-10 rounded-xl border border-emerald-400/60 bg-emerald-500/20 px-3 text-[11px] font-extrabold text-emerald-200 uppercase transition active:scale-[0.98] disabled:opacity-40"
				>
					Send to PWA
				</button>
			{/if}
			{#if onImportFile}
				<input
					bind:this={fileInputEl}
					type="file"
					accept=".geojson,.json,.ndjson,application/geo+json,application/json"
					onchange={handleFileSelect}
					class="hidden"
				/>
				<button
					type="button"
					onclick={() => fileInputEl?.click()}
					class="min-h-10 rounded-xl border border-sky-400/50 bg-sky-500/15 px-3 text-[11px] font-extrabold text-sky-200 uppercase transition active:scale-[0.98]"
				>
					Import File
				</button>
			{/if}
			<button
				type="button"
				disabled={syncState.opfsCount === 0}
				onclick={() => void onExportGeoJson()}
				class="min-h-10 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-[11px] font-extrabold text-zinc-200 uppercase transition active:scale-[0.98] disabled:opacity-40"
			>
				Export GeoJSON
			</button>
			<button
				type="button"
				disabled={syncState.opfsCount === 0}
				onclick={() => (showPoints = !showPoints)}
				class="min-h-10 rounded-xl border border-zinc-700 bg-zinc-900 px-3 text-[11px] font-extrabold text-zinc-300 uppercase transition active:scale-[0.98] disabled:opacity-40"
			>
				{showPoints ? 'Hide Points' : `View Points (${syncState.opfsCount})`}
			</button>
		</div>
	</div>

	{#if syncState.lastError}
		<p class="mt-1.5 truncate text-[11px] text-rose-300">{syncState.lastError}</p>
	{/if}

	{#if showPoints && sortedWaypoints.length > 0}
		<div class="mt-2.5 max-h-64 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/90">
			<div class="divide-y divide-zinc-800/80">
				{#each sortedWaypoints as wp (`${wp.device}:${wp.id}:${wp.ts}`)}
					<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px]">
						<div class="flex items-center gap-2">
							<span class="rounded bg-amber-500/15 px-1.5 py-0.5 font-bold text-amber-300">
								#{wp.id}
							</span>
							<span class="font-bold text-zinc-100">
								{wp.lat.toFixed(6)}, {wp.lon.toFixed(6)}
							</span>
						</div>
						<div class="flex items-center gap-2 text-zinc-400">
							<span>{Number.isFinite(wp.alt) ? `${wp.alt.toFixed(1)}m` : '--'}</span>
							<span class="rounded border border-zinc-700 px-1 py-0.2 text-[10px] text-zinc-300">
								{formatQuality(wp.acc)}
							</span>
							<span>{formatPointTime(wp.ts)}</span>
						</div>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</section>
