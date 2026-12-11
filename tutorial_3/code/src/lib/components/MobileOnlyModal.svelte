<script lang="ts">
	let copied = $state(false);

	async function copyMobileUrl(): Promise<void> {
		if (typeof window === 'undefined' || !navigator.clipboard?.writeText) return;
		try {
			await navigator.clipboard.writeText(window.location.href);
			copied = true;
			setTimeout(() => {
				copied = false;
			}, 2000);
		} catch {
			// Ignore clipboard permission errors
		}
	}
</script>

<div class="flex min-h-dvh items-center justify-center bg-zinc-950 p-4 text-zinc-100 select-none">
	<div
		role="dialog"
		aria-modal="true"
		aria-labelledby="mobile-only-title"
		class="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/95 p-6 shadow-2xl shadow-black/60"
	>
		<div class="mb-4 flex items-center justify-between gap-3">
			<div class="flex items-center gap-2.5">
				<div
					class="flex h-10 w-10 items-center justify-center rounded-xl border border-amber-400/50 bg-amber-500/15 font-mono text-sm font-black text-amber-300"
				>
					SØ
				</div>
				<span class="font-mono text-sm font-extrabold tracking-wider text-zinc-100 uppercase">
					SurveyOS
				</span>
			</div>
			<span
				class="rounded-md border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-300 uppercase"
			>
				Mobile Only
			</span>
		</div>

		<h1 id="mobile-only-title" class="text-lg font-extrabold tracking-tight text-zinc-100">
			This webapp works best on mobile
		</h1>

		<p class="mt-2 text-sm leading-relaxed text-zinc-300">
			SurveyOS is restricted to mobile devices (phones and tablets) for field GPS/IMU capture,
			camera logging, and Garmin watch sync. Please open this app on a mobile device or use the
			SurveyOS Android app.
		</p>

		<div class="mt-5 flex flex-col gap-2">
			<button
				type="button"
				onclick={() => void copyMobileUrl()}
				class="min-h-11 w-full rounded-xl border border-amber-400/60 bg-amber-400/15 px-4 font-mono text-xs font-extrabold text-amber-200 uppercase transition active:scale-[0.99]"
			>
				{copied ? 'Link Copied' : 'Copy Link for Mobile'}
			</button>
		</div>
	</div>
</div>
