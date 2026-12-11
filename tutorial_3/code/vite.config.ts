import adapter from '@sveltejs/adapter-static';
import tailwindcss from '@tailwindcss/vite';
import { withPwa } from '@vite-pwa/sveltekit';
import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';

const crossOriginIsolationHeaders = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Embedder-Policy': 'require-corp',
	'Cross-Origin-Resource-Policy': 'same-origin'
};

export default defineConfig({
	plugins: [
		tailwindcss(),
		wasm(),
		withPwa(
			{
				adapter: adapter({
					pages: 'build',
					assets: 'build',
					fallback: 'index.html',
					strict: false
				}),
				csrf: {
					trustedOrigins: ['*']
				}
			},
			{
				registerType: 'autoUpdate',
				useCredentials: true,
				maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
				manifest: {
					id: '/',
					name: 'SurveyOS Field Capture',
					short_name: 'SurveyOS',
					description:
						'Offline-first 4K dashcam, IMU/GPS fusion, and planar VIO road survey PWA',
					start_url: '/',
					scope: '/',
					display: 'standalone',
					orientation: 'any',
					theme_color: '#09090b',
					background_color: '#09090b',
					icons: [
						{
							src: '/icons/icon-192.png',
							sizes: '192x192',
							type: 'image/png',
							purpose: 'any maskable'
						},
						{
							src: '/icons/icon-512.png',
							sizes: '512x512',
							type: 'image/png',
							purpose: 'any maskable'
						},
						{
							src: '/icons/icon.svg',
							sizes: 'any',
							type: 'image/svg+xml',
							purpose: 'any'
						}
					]
				},
				generateSW: {
					globPatterns: [
						'client/**/*.{js,css,wasm,ico,png,svg,webp,webmanifest}',
						'prerendered/**/*.{html,json}'
					],
					navigateFallbackDenylist: [/^\/api\//],
					cleanupOutdatedCaches: true,
					clientsClaim: true,
					skipWaiting: true
				},
				kit: {
					includeVersionFile: true
				}
			}
		)
	],
	build: {
		target: 'esnext'
	},
	worker: {
		format: 'es',
		plugins: () => [wasm()]
	},
	optimizeDeps: {
		exclude: ['@sqlite.org/sqlite-wasm']
	},
	server: {
		host: true,
		allowedHosts: true,
		headers: crossOriginIsolationHeaders
	},
	preview: {
		host: true,
		allowedHosts: true,
		headers: crossOriginIsolationHeaders
	}
});
