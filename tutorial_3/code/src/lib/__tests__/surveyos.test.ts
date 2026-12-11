import { describe, expect, it, vi } from 'vitest';
import { extensionForMime, rgbaToLuma } from '../capture/camera';
import { attachConsumerFrameRing, SAB_HEADER_BYTES, SLOT_FREE, SLOT_READY } from '../capture/frameRing';
import { isMobileDevice } from '../device';
import { formatBytes, formatDistance, formatDurationMs } from '../format';
import { syncSessionToBackend } from '../sync/uploader';
import type { SessionExportBundle } from '../types';

describe('format helpers', () => {
	it('formats byte sizes, distances, and durations accurately', () => {
		expect(formatBytes(0)).toBe('0 B');
		expect(formatBytes(1536)).toBe('1.5 KB');
		expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe('5.0 GB');
		expect(formatDistance(420)).toBe('420 m');
		expect(formatDistance(1850)).toBe('1.85 km');
		expect(formatDurationMs(65_000)).toBe('01:05');
		expect(formatDurationMs(3_661_000)).toBe('01:01:01');
	});
});

describe('camera helpers', () => {
	it('converts RGBA pixels to BT.601 luma accurately', () => {
		const rgba = new Uint8ClampedArray([
			255, 255, 255, 255, // pure white -> ~255
			0, 0, 0, 255, // black -> 0
			255, 0, 0, 255 // red -> (77*255)>>8 = 76
		]);
		const out = new Uint8Array(3);
		rgbaToLuma(rgba, out);
		expect(out[0]).toBe(255);
		expect(out[1]).toBe(0);
		expect(out[2]).toBe(76);
	});

	it('maps recorder mime types to file extensions', () => {
		expect(extensionForMime('video/webm;codecs=vp9')).toBe('webm');
		expect(extensionForMime('video/mp4;codecs=avc1.42E01E')).toBe('mp4');
	});
});

describe('SharedArrayBuffer frame ring consumer', () => {
	it('reads slot data and clears atomic slot state', () => {
		const slotBytes = 16;
		const slotCount = 3;
		const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + slotBytes * slotCount);
		const states = new Int32Array(sab, 0, slotCount);
		const payload = new Uint8Array(sab, SAB_HEADER_BYTES + slotBytes, slotBytes);
		payload.fill(42);
		Atomics.store(states, 1, SLOT_READY);

		const consumer = attachConsumerFrameRing(sab, slotCount, slotBytes);
		const view = consumer.getSlotView(1, 8);
		expect(view.length).toBe(8);
		expect(view[0]).toBe(42);
		consumer.releaseSlot(1);
		expect(Atomics.load(states, 1)).toBe(SLOT_FREE);
	});
});

describe('resumable chunked backend sync', () => {
	it('uploads metadata, resumes video chunks from offset, and commits', async () => {
		const videoBytes = new Uint8Array(10);
		for (let i = 0; i < 10; i++) videoBytes[i] = i;
		const videoFile = new File([videoBytes], 'srv_1.webm', { type: 'video/webm' });

		const bundle: SessionExportBundle = {
			session: {
				id: 'srv_1',
				created_at_ms: 1000,
				ended_at_ms: 5000,
				status: 'completed',
				video_file: 'srv_1.webm',
				video_mime: 'video/webm',
				video_bytes: 10,
				distance_m: 120,
				point_count: 15,
				geojson: '{"type":"FeatureCollection","features":[]}',
				valhalla_trace: '{"shape":[]}',
				uploaded_bytes: 4
			},
			geojson: '{"type":"FeatureCollection","features":[]}',
			valhallaTrace: '{"shape":[]}',
			pointCount: 15,
			videoFile
		};

		const calls: { method: string; url: string; range?: string }[] = [];
		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			const headers = new Headers(init?.headers);
			calls.push({
				method,
				url,
				range: headers.get('Content-Range') ?? undefined
			});
			if (method === 'HEAD') {
				return new Response(null, { status: 200, headers: { 'X-Upload-Offset': '4' } });
			}
			return new Response('{}', { status: 200 });
		});

		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockFetch as unknown as typeof fetch;
		const progressHistory: string[] = [];

		try {
			await syncSessionToBackend({
				bundle,
				backendOrigin: 'https://pul53.local/',
				chunkSizeBytes: 4,
				persistProgress: async (_id, status, uploaded) => {
					progressHistory.push(`${status}:${uploaded}`);
				}
			});
		} finally {
			globalThis.fetch = originalFetch;
		}

		expect(calls.map((c) => `${c.method} ${c.url.split('/').pop()} ${c.range ?? ''}`)).toEqual([
			'POST metadata ',
			'HEAD video ',
			'PUT video bytes 4-7/10',
			'PUT video bytes 8-9/10',
			'POST commit '
		]);
		expect(progressHistory).toEqual([
			'uploading:4',
			'uploading:8',
			'uploading:10',
			'synced:10'
		]);
	});
});

describe('mobile-only device detection', () => {
	it('allows mobile phones/tablets and blocks desktop browsers', () => {
		expect(
			isMobileDevice({
				userAgent:
					'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
				userAgentDataMobile: true,
				maxTouchPoints: 5,
				coarsePointer: true,
				anyFinePointer: false
			})
		).toBe(true);

		expect(
			isMobileDevice({
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
				maxTouchPoints: 5,
				coarsePointer: true,
				anyFinePointer: false
			})
		).toBe(true);

		expect(
			isMobileDevice({
				userAgent:
					'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
				userAgentDataMobile: false,
				maxTouchPoints: 10,
				coarsePointer: false,
				anyFinePointer: true
			})
		).toBe(false);
	});
});
