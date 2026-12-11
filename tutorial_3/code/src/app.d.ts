/// <reference types="@sveltejs/kit" />
/// <reference types="@unplugin-pwa/core/info" />
/// <reference types="@unplugin-pwa/core/svelte" />

declare global {
	interface Window {
		// WebCodecs MediaStreamTrackProcessor (Chromium Android / Pixel 7)
		MediaStreamTrackProcessor?: new <T extends MediaStreamTrack>(init: {
			track: T;
		}) => {
			readable: ReadableStream<VideoFrame>;
		};
	}

	interface DeviceMotionEventConstructor {
		requestPermission?: () => Promise<'granted' | 'denied'>;
	}

	interface DeviceOrientationEventConstructor {
		requestPermission?: () => Promise<'granted' | 'denied'>;
	}
}

export {};
