<script lang="ts">
	import type { GarminSyncState } from '../garmin/types';

	interface Props {
		syncState: GarminSyncState;
		onSyncNow: () => void | Promise<void>;
		onExportGeoJson: () => void | Promise<void>;
	}

	let { syncState, onSyncNow, onExportGeoJson }: Props = $props();

	function formatSyncTime(tsMs: number | null): string {
		if (!tsMs) return 'Never';
		return new Date(tsMs).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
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

		<div class="flex items-center gap-2">
			<button
				type="button"
				disabled={syncState.syncing}
				onclick={() => void onSyncNow()}
				class="min-h-10 rounded-xl border border-amber-400/60 bg-amber-400/15 px-3 text-[11px] font-extrabold text-amber-200 uppercase transition active:scale-[0.98] disabled:opacity-50"
			>
				{syncState.syncing ? 'Syncing...' : 'Sync Now'}
			</button>
			<button
				type="button"
				disabled={syncState.opfsCount === 0}
				onclick={() => void onExportGeoJson()}
				class="min-h-10 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-[11px] font-extrabold text-zinc-200 uppercase transition active:scale-[0.98] disabled:opacity-40"
			>
				Export GeoJSON
			</button>
		</div>
	</div>

	{#if syncState.lastError}
		<p class="mt-1.5 truncate text-[11px] text-rose-300">{syncState.lastError}</p>
	{/if}
</section>
