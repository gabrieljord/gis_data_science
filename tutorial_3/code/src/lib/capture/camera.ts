import { createProducerFrameRing, type ProducerFrameRing } from './frameRing';

export const ANALYSIS_WIDTH = 640;
export const ANALYSIS_HEIGHT = 360;
export const ANALYSIS_FPS = 10;

export interface CameraStartOptions {
	sessionId: string;
	previewElement?: HTMLVideoElement | null;
	onFrameSab?: (meta: {
		slotIndex: number;
		byteLength: number;
		timestampMs: number;
		width: number;
		height: number;
		videoByteOffset: number;
	}) => void;
	onFrameBuffer?: (meta: {
		buffer: ArrayBuffer;
		timestampMs: number;
		width: number;
		height: number;
		videoByteOffset: number;
	}) => void;
	onChunkWritten?: (meta: {
		timestampMs: number;
		chunkBytes: number;
		totalBytes: number;
	}) => void;
	onError?: (err: Error) => void;
}

export interface CameraResolutionInfo {
	width: number;
	height: number;
	frameRate: number;
	mimeType: string;
	opfsFileName: string;
	sabEnabled: boolean;
}

export interface CameraPipelineHandle {
	info: CameraResolutionInfo;
	frameRing: ProducerFrameRing | null;
	getVideoBytesWritten: () => number;
	stop: () => Promise<{ totalBytes: number; opfsFileName: string; mimeType: string }>;
}

const MIME_CANDIDATES = [
	'video/webm;codecs=vp9',
	'video/webm;codecs=h264',
	'video/mp4;codecs=avc1.42E01E',
	'video/mp4',
	'video/webm;codecs=vp8',
	'video/webm'
];

export function selectRecorderMimeType(): string {
	if (typeof MediaRecorder === 'undefined') {
		return 'video/webm';
	}
	for (const candidate of MIME_CANDIDATES) {
		if (MediaRecorder.isTypeSupported(candidate)) {
			return candidate;
		}
	}
	return 'video/webm';
}

export function extensionForMime(mimeType: string): string {
	return mimeType.includes('mp4') ? 'mp4' : 'webm';
}

/** Converts packed RGBA pixels into BT.601 8-bit grayscale luma using integer arithmetic. */
export function rgbaToLuma(rgba: Uint8ClampedArray, outLuma: Uint8Array): void {
	const pixelCount = outLuma.length;
	for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
		outLuma[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
	}
}

async function openRearCameraStream(): Promise<MediaStream> {
	if (!navigator.mediaDevices?.getUserMedia) {
		throw new Error('Camera getUserMedia API unavailable in this browser context');
	}

	const preferred: MediaStreamConstraints = {
		audio: false,
		video: {
			facingMode: { ideal: 'environment' },
			width: { ideal: 3840 },
			height: { ideal: 2160 },
			frameRate: { ideal: 30, max: 30 }
		}
	};

	try {
		return await navigator.mediaDevices.getUserMedia(preferred);
	} catch {
		// Fallback if device lacks 4K or strict constraint support
		return await navigator.mediaDevices.getUserMedia({
			audio: false,
			video: {
				facingMode: { ideal: 'environment' },
				width: { ideal: 1920 },
				height: { ideal: 1080 },
				frameRate: { ideal: 30 }
			}
		});
	}
}

function createLumaSamplerCanvas(width: number, height: number): {
	drawAndExtract: (source: CanvasImageSource, target: Uint8Array) => void;
} {
	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext('2d', { willReadFrequently: true });
		if (ctx) {
			return {
				drawAndExtract(source: CanvasImageSource, target: Uint8Array) {
					ctx.drawImage(source, 0, 0, width, height);
					const img = ctx.getImageData(0, 0, width, height);
					rgbaToLuma(img.data, target);
				}
			};
		}
	}

	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext('2d', { willReadFrequently: true });
	if (!ctx) {
		throw new Error('Unable to acquire 2D canvas context for frame sampling');
	}
	return {
		drawAndExtract(source: CanvasImageSource, target: Uint8Array) {
			ctx.drawImage(source, 0, 0, width, height);
			const img = ctx.getImageData(0, 0, width, height);
			rgbaToLuma(img.data, target);
		}
	};
}

export async function startCameraPipeline(
	options: CameraStartOptions
): Promise<CameraPipelineHandle> {
	const stream = await openRearCameraStream();
	const videoTrack = stream.getVideoTracks()[0];
	if (!videoTrack) {
		throw new Error('No video track acquired from rear camera');
	}

	const settings = videoTrack.getSettings();
	const mimeType = selectRecorderMimeType();
	const ext = extensionForMime(mimeType);
	const opfsFileName = `${options.sessionId}.${ext}`;

	let writable: FileSystemWritableFileStream | null = null;
	if (navigator.storage?.getDirectory) {
		const root = await navigator.storage.getDirectory();
		const fileHandle = await root.getFileHandle(opfsFileName, { create: true });
		writable = await fileHandle.createWritable();
	}

	if (options.previewElement) {
		options.previewElement.srcObject = stream;
		options.previewElement.muted = true;
		options.previewElement.playsInline = true;
		await options.previewElement.play().catch(() => {});
	}

	let totalBytesWritten = 0;
	let writeChain: Promise<void> = Promise.resolve();
	let stopped = false;

	const recorder = new MediaRecorder(stream, {
		mimeType,
		videoBitsPerSecond: 18_000_000
	});

	recorder.ondataavailable = (ev: BlobEvent) => {
		if (!ev.data || ev.data.size === 0) return;
		const chunk = ev.data;
		const chunkTimestampMs = performance.now();
		writeChain = writeChain
			.then(async () => {
				if (writable) {
					await writable.write(chunk);
				}
				totalBytesWritten += chunk.size;
				options.onChunkWritten?.({
					timestampMs: chunkTimestampMs,
					chunkBytes: chunk.size,
					totalBytes: totalBytesWritten
				});
			})
			.catch((err) => {
				options.onError?.(err instanceof Error ? err : new Error(String(err)));
			});
	};

	recorder.onerror = (ev) => {
		const err = (ev as unknown as { error?: Error }).error ?? new Error('MediaRecorder error');
		options.onError?.(err);
	};

	recorder.start(1000);

	// Frame tap setup: SharedArrayBuffer ring if COOP/COEP isolated, else transferable ArrayBuffer
	const frameRing = createProducerFrameRing(ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
	const sampler = createLumaSamplerCanvas(ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
	const minSampleIntervalMs = 1000 / ANALYSIS_FPS;
	let lastSampleMs = -Infinity;

	const dispatchSample = (source: CanvasImageSource, timestampMs: number) => {
		if (stopped) return;
		if (timestampMs - lastSampleMs < minSampleIntervalMs) {
			return;
		}
		lastSampleMs = timestampMs;

		if (frameRing && options.onFrameSab) {
			const slotIndex = frameRing.acquireFreeSlot();
			if (slotIndex < 0) {
				// Worker is saturated; drop analysis frame without stalling 4K OPFS sink
				return;
			}
			const view = frameRing.getSlotView(slotIndex);
			sampler.drawAndExtract(source, view);
			frameRing.commitSlot(slotIndex);
			options.onFrameSab({
				slotIndex,
				byteLength: frameRing.slotBytes,
				timestampMs,
				width: ANALYSIS_WIDTH,
				height: ANALYSIS_HEIGHT,
				videoByteOffset: totalBytesWritten
			});
		} else if (options.onFrameBuffer) {
			const buf = new ArrayBuffer(ANALYSIS_WIDTH * ANALYSIS_HEIGHT);
			const view = new Uint8Array(buf);
			sampler.drawAndExtract(source, view);
			options.onFrameBuffer({
				buffer: buf,
				timestampMs,
				width: ANALYSIS_WIDTH,
				height: ANALYSIS_HEIGHT,
				videoByteOffset: totalBytesWritten
			});
		}
	};

	// Tap track cloned so processor lifecycle stays decoupled from MediaRecorder
	const tapTrack = videoTrack.clone();
	let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
	let fallbackTimer: ReturnType<typeof setInterval> | null = null;
	let fallbackVideo: HTMLVideoElement | null = null;

	if (typeof window !== 'undefined' && typeof window.MediaStreamTrackProcessor === 'function') {
		const processor = new window.MediaStreamTrackProcessor({ track: tapTrack });
		reader = processor.readable.getReader();
		void (async () => {
			try {
				while (!stopped && reader) {
					const { value: frame, done } = await reader.read();
					if (done || !frame) break;
					try {
						const ts = performance.now();
						dispatchSample(frame, ts);
					} finally {
						frame.close();
					}
				}
			} catch (err) {
				if (!stopped) {
					options.onError?.(err instanceof Error ? err : new Error(String(err)));
				}
			}
		})();
	} else {
		// Offscreen/hidden video element fallback for browsers lacking MediaStreamTrackProcessor
		const tapStream = new MediaStream([tapTrack]);
		fallbackVideo = options.previewElement ?? document.createElement('video');
		if (!options.previewElement) {
			fallbackVideo.srcObject = tapStream;
			fallbackVideo.muted = true;
			fallbackVideo.playsInline = true;
			await fallbackVideo.play().catch(() => {});
		}
		fallbackTimer = setInterval(() => {
			if (!fallbackVideo || fallbackVideo.readyState < 2) return;
			dispatchSample(fallbackVideo, performance.now());
		}, minSampleIntervalMs);
	}

	const stop = async (): Promise<{
		totalBytes: number;
		opfsFileName: string;
		mimeType: string;
	}> => {
		if (stopped) {
			return { totalBytes: totalBytesWritten, opfsFileName, mimeType };
		}
		stopped = true;

		if (fallbackTimer !== null) {
			clearInterval(fallbackTimer);
			fallbackTimer = null;
		}
		if (reader) {
			await reader.cancel().catch(() => {});
			reader = null;
		}

		await new Promise<void>((resolve) => {
			if (recorder.state === 'inactive') {
				resolve();
				return;
			}
			recorder.addEventListener('stop', () => resolve(), { once: true });
			recorder.stop();
		});

		await writeChain;
		if (writable) {
			await writable.close();
			writable = null;
		}

		tapTrack.stop();
		for (const track of stream.getTracks()) {
			track.stop();
		}
		if (options.previewElement) {
			options.previewElement.srcObject = null;
		}
		if (fallbackVideo && fallbackVideo !== options.previewElement) {
			fallbackVideo.srcObject = null;
		}

		return {
			totalBytes: totalBytesWritten,
			opfsFileName,
			mimeType
		};
	};

	return {
		info: {
			width: settings.width ?? 0,
			height: settings.height ?? 0,
			frameRate: settings.frameRate ?? 0,
			mimeType,
			opfsFileName,
			sabEnabled: frameRing !== null
		},
		frameRing,
		getVideoBytesWritten: () => totalBytesWritten,
		stop
	};
}
