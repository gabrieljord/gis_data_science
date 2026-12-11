<script lang="ts">
	import { Capacitor } from '@capacitor/core';
	import '../app.css';
	import { onMount } from 'svelte';
	import { pwaInfo } from 'virtual:pwa-info';

	let { children } = $props();

	onMount(async () => {
		if (!pwaInfo || Capacitor.isNativePlatform()) return;
		try {
			const { useRegisterSW } = await import('virtual:pwa-register/svelte');
			useRegisterSW({
				immediate: true,
				onRegisterError(error) {
					console.error('[SurveyOS PWA] Service worker registration failed:', error);
				}
			});
		} catch (err) {
			console.warn('[SurveyOS PWA] SW registration unavailable in current environment:', err);
		}
	});

	const webManifestLink = $derived(pwaInfo ? pwaInfo.webManifest.linkTag : '');
</script>

<svelte:head>
	{@html webManifestLink}
</svelte:head>

{@render children()}
