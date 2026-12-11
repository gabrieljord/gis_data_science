import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	decodeGarminHandoffHash,
	encodeGarminHandoffUrl,
	exportGarminWaypointsGeoJson,
	importGarminWaypointsFromText,
	ingestGarminBatches,
	initGarminOpfsSink,
	readGarminWaypoints
} from '../garmin/opfsSink';
import { createGarminSyncPoller } from '../garmin/syncPoller';
import type { GarminPendingBatch } from '../garmin/types';
import { DELETE, GET, OPTIONS, POST } from '../../routes/api/garmin-waypoints/+server';

function createMemoryOpfsRoot(): {
	root: FileSystemDirectoryHandle;
	writableCalls: Array<{ file: string; keepExistingData?: boolean; seekOffsets: number[] }>;
} {
	const files = new Map<string, Uint8Array>();
	const dirs = new Map<string, Map<string, Uint8Array>>();
	const writableCalls: Array<{ file: string; keepExistingData?: boolean; seekOffsets: number[] }> =
		[];

	function makeDirHandle(store: Map<string, Uint8Array>): FileSystemDirectoryHandle {
		return {
			kind: 'directory',
			name: 'surveyos',
			async getDirectoryHandle(name: string) {
				let sub = dirs.get(name);
				if (!sub) {
					sub = new Map<string, Uint8Array>();
					dirs.set(name, sub);
				}
				return makeDirHandle(sub);
			},
			async getFileHandle(name: string) {
				if (!store.has(name)) {
					store.set(name, new Uint8Array(0));
				}
				return {
					kind: 'file',
					name,
					async getFile() {
						const data = store.get(name) ?? new Uint8Array(0);
						return new File([Uint8Array.from(data)], name);
					},
					async createWritable(opts?: FileSystemCreateWritableOptions) {
						const record = {
							file: name,
							keepExistingData: opts?.keepExistingData,
							seekOffsets: [] as number[]
						};
						writableCalls.push(record);
						let buffer = opts?.keepExistingData
							? new Uint8Array(store.get(name) ?? new Uint8Array(0))
							: new Uint8Array(0);
						let cursor = 0;

						return {
							async seek(pos: number) {
								record.seekOffsets.push(pos);
								cursor = pos;
							},
							async write(chunk: FileSystemWriteChunkType) {
								let bytes: Uint8Array;
								if (chunk instanceof Uint8Array) {
									bytes = chunk;
								} else if (typeof chunk === 'string') {
									bytes = new TextEncoder().encode(chunk);
								} else if (chunk instanceof ArrayBuffer) {
									bytes = new Uint8Array(chunk);
								} else {
									throw new Error('Unsupported chunk type in test');
								}
								const nextLen = Math.max(buffer.length, cursor + bytes.length);
								const next = new Uint8Array(nextLen);
								next.set(buffer);
								next.set(bytes, cursor);
								buffer = next;
								cursor += bytes.length;
							},
							async close() {
								store.set(name, buffer);
							},
							async abort() {}
						} as unknown as FileSystemWritableFileStream;
					}
				} as unknown as FileSystemFileHandle;
			}
		} as unknown as FileSystemDirectoryHandle;
	}

	return {
		root: makeDirHandle(files),
		writableCalls
	};
}

describe('Garmin OPFS persistence sink', () => {
	it('appends across sessions using byte offsets, deduplicates retries, and exports GeoJSON', async () => {
		const { root, writableCalls } = createMemoryOpfsRoot();
		const stats0 = await initGarminOpfsSink(root);
		expect(stats0.opfsSupported).toBe(true);
		expect(stats0.totalCount).toBe(0);

		const batch1: GarminPendingBatch = {
			device: 'instinct2_solar',
			batchId: '1733869410-1',
			receivedAt: 1733869412000,
			points: [
				{ id: 1, lat: 33.241512, lon: -111.563841, alt: 468.2, acc: 4, ts: 1733869405 },
				{ id: 2, lat: 33.2419, lon: -111.564, alt: 469.0, acc: 3, ts: 1733869409 }
			]
		};

		const res1 = await ingestGarminBatches([batch1], root);
		expect(res1.newlyWrittenPoints).toBe(2);
		expect(res1.acknowledgedBatchIds).toEqual(['1733869410-1']);
		expect(res1.stats.totalCount).toBe(2);

		// Duplicate batchId and overlapping point should not write duplicates
		const resDup = await ingestGarminBatches(
			[
				batch1,
				{
					device: 'instinct2_solar',
					batchId: '1733869420-2',
					receivedAt: 1733869422000,
					points: [
						{ id: 2, lat: 33.2419, lon: -111.564, alt: 469.0, acc: 3, ts: 1733869409 },
						{ id: 3, lat: 33.2425, lon: -111.5645, alt: 470.5, acc: 4, ts: 1733869418 }
					]
				}
			],
			root
		);
		expect(resDup.newlyWrittenPoints).toBe(1);
		expect(resDup.stats.totalCount).toBe(3);

		const ndjsonWrites = writableCalls.filter((c) => c.file === 'garmin_waypoints.ndjson');
		expect(ndjsonWrites).toHaveLength(2);
		expect(ndjsonWrites[0].keepExistingData).toBe(true);
		expect(ndjsonWrites[0].seekOffsets).toEqual([0]);
		expect(ndjsonWrites[1].keepExistingData).toBe(true);
		expect(ndjsonWrites[1].seekOffsets[0]).toBeGreaterThan(0);

		const saved = await readGarminWaypoints(root);
		expect(saved.map((w) => w.id)).toEqual([1, 2, 3]);

		const exported = await exportGarminWaypointsGeoJson(root);
		expect(exported.count).toBe(3);
		const fc = JSON.parse(exported.geojson);
		expect(fc.type).toBe('FeatureCollection');
		expect(fc.features).toHaveLength(3);
		expect(fc.features[0].geometry.coordinates).toEqual([-111.563841, 33.241512, 468.2]);
	});
});

describe('Garmin sync poller', () => {
	it('writes batches to OPFS before sending DELETE acknowledgement', async () => {
		const { root } = createMemoryOpfsRoot();
		const callOrder: string[] = [];

		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			callOrder.push(`${method} ${url}`);
			if (method === 'GET') {
				return new Response(
					JSON.stringify({
						batches: [
							{
								device: 'instinct2_solar',
								batchId: '1733869500-1',
								receivedAt: 1733869501000,
								points: [
									{ id: 10, lat: 33.4255, lon: -111.94, alt: 350.0, acc: 4, ts: 1733869499 }
								]
							}
						]
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
		});

		const poller = createGarminSyncPoller({
			fetchFn: mockFetch as unknown as typeof fetch,
			rootDirOverride: root
		});

		const state = await poller.syncNow();
		expect(state.opfsCount).toBe(1);
		expect(state.lastBatchId).toBe('1733869500-1');
		expect(state.lastError).toBeNull();
		expect(callOrder).toEqual([
			'GET /api/garmin-waypoints',
			'DELETE /api/garmin-waypoints?batchId=1733869500-1'
		]);
		poller.stop();
	});

	it('does not DELETE server batch if OPFS write fails', async () => {
		const brokenRoot = {
			kind: 'directory',
			name: 'root',
			async getDirectoryHandle() {
				throw new Error('OPFS disk error');
			}
		} as unknown as FileSystemDirectoryHandle;

		const methods: string[] = [];
		const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const method = init?.method ?? 'GET';
			methods.push(method);
			return new Response(
				JSON.stringify({
					batches: [
						{
							batchId: '1733869600-1',
							receivedAt: 1733869601000,
							points: [{ id: 1, lat: 33.4, lon: -111.9, alt: 300, acc: 4, ts: 1733869599 }]
						}
					]
				}),
				{ status: 200 }
			);
		});

		const poller = createGarminSyncPoller({
			fetchFn: mockFetch as unknown as typeof fetch,
			rootDirOverride: brokenRoot
		});

		const state = await poller.syncNow();
		expect(methods).toEqual(['GET']);
		expect(state.lastError).toContain('OPFS disk error');
		poller.stop();
	});

	it('ingests Capacitor GarminSync BLE events into OPFS when offline on native platform', async () => {
		const { root } = createMemoryOpfsRoot();
		const listeners = new Map<string, (event: never) => void>();
		const fetchSpy = vi.fn();

		const mockNativePlugin = {
			getStatus: vi.fn(async () => ({
				sdkReady: true,
				status: 'CONNECTED',
				registeredDevices: 1,
				watchAppUuid: '8f169f83-595f-44a0-b376-ad6831e9ab7e'
			})),
			reconnect: vi.fn(async () => ({
				sdkReady: true,
				status: 'CONNECTED',
				registeredDevices: 1,
				watchAppUuid: '8f169f83-595f-44a0-b376-ad6831e9ab7e'
			})),
			addListener: vi.fn(async (eventName: string, cb: (event: never) => void) => {
				listeners.set(eventName, cb);
				return {
					remove: vi.fn(async () => {
						listeners.delete(eventName);
					})
				};
			})
		};

		const poller = createGarminSyncPoller({
			isNativePlatform: true,
			nativePlugin: mockNativePlugin as never,
			fetchFn: fetchSpy as unknown as typeof fetch,
			rootDirOverride: root
		});

		await poller.start();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(listeners.has('garminWaypointReceived')).toBe(true);

		const onWaypoint = listeners.get('garminWaypointReceived');
		onWaypoint?.({
			device: 'instinct2_solar',
			batchId: '1733869700-1',
			points: [{ id: 42, lat: 33.4255, lon: -111.94, alt: 350.0, acc: 4, ts: 1733869699 }]
		} as never);

		await vi.waitFor(() => {
			expect(poller.getState().opfsCount).toBe(1);
		});

		expect(poller.getState().lastBatchId).toBe('1733869700-1');
		expect(poller.getState().lastError).toBeNull();
		expect(fetchSpy).not.toHaveBeenCalled();

		const saved = await readGarminWaypoints(root);
		expect(saved.map((w) => w.id)).toEqual([42]);
		poller.stop();
	});

	it('exports GeoJSON and handoff URL from connector OPFS and imports cleanly into PWA OPFS', async () => {
		const { root: androidRoot } = createMemoryOpfsRoot();
		const { root: pwaRoot } = createMemoryOpfsRoot();

		await ingestGarminBatches(
			[
				{
					device: 'instinct2_solar',
					batchId: '1733870000-1',
					receivedAt: 1733870001000,
					points: [
						{ id: 101, lat: 33.4255, lon: -111.94, alt: 350.5, acc: 4, ts: 1733869990 },
						{ id: 102, lat: 33.426, lon: -111.941, alt: 351.0, acc: 3, ts: 1733869998 }
					]
				}
			],
			androidRoot
		);

		// 1. File export -> file import into PWA OPFS
		const { geojson } = await exportGarminWaypointsGeoJson(androidRoot);
		const fileRes = await importGarminWaypointsFromText(geojson, pwaRoot);
		expect(fileRes.newlyWrittenPoints).toBe(2);
		expect(fileRes.stats.totalCount).toBe(2);

		// 2. Handoff URL hash round-trip into a fresh PWA OPFS
		const { root: pwaRoot2 } = createMemoryOpfsRoot();
		const savedAndroid = await readGarminWaypoints(androidRoot);
		const handoffUrl = encodeGarminHandoffUrl('https://surveyos.finkegabriel.com/', savedAndroid);
		const hash = handoffUrl.slice(handoffUrl.indexOf('#'));
		const decoded = decodeGarminHandoffHash(hash);
		expect(decoded).toHaveLength(1);
		const hashRes = await ingestGarminBatches(decoded!, pwaRoot2);
		expect(hashRes.newlyWrittenPoints).toBe(2);
		expect((await readGarminWaypoints(pwaRoot2)).map((w) => w.id)).toEqual([101, 102]);
	});
});

describe('/api/garmin-waypoints bridge handlers', () => {
	let tempDir = '';
	const origEnv = process.env.GARMIN_QUEUE_FILE;

	afterEach(() => {
		if (origEnv === undefined) {
			delete process.env.GARMIN_QUEUE_FILE;
		} else {
			process.env.GARMIN_QUEUE_FILE = origEnv;
		}
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = '';
		}
	});

	it('handles OPTIONS, POST with batchId dedup, GET, and DELETE', async () => {
		tempDir = mkdtempSync(path.join(tmpdir(), 'garmin-bridge-'));
		process.env.GARMIN_QUEUE_FILE = path.join(tempDir, 'queue.json');

		const optRes = await OPTIONS({} as never);
		expect(optRes.status).toBe(204);
		expect(optRes.headers.get('Access-Control-Allow-Origin')).toBe('*');

		const payload = {
			device: 'instinct2_solar',
			batchId: '1733869410-1',
			points: [{ id: 1, lat: 33.241512, lon: -111.563841, alt: 468.2, acc: 1, ts: 1733869405 }]
		};

		const postRes1 = await POST({
			request: new Request('http://localhost/api/garmin-waypoints', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			})
		} as never);
		expect(postRes1.status).toBe(201);
		expect(await postRes1.json()).toMatchObject({ ok: true, accepted: 1, duplicate: false });

		// Retry with same batchId deduplicates cleanly
		const postRes2 = await POST({
			request: new Request('http://localhost/api/garmin-waypoints', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			})
		} as never);
		expect(postRes2.status).toBe(200);
		expect(await postRes2.json()).toMatchObject({ ok: true, accepted: 0, duplicate: true });

		const getRes1 = await GET({} as never);
		expect(getRes1.status).toBe(200);
		const getBody1 = await getRes1.json();
		expect(getBody1.batches).toHaveLength(1);
		expect(getBody1.batches[0].batchId).toBe('1733869410-1');

		const delRes = await DELETE({
			url: new URL('http://localhost/api/garmin-waypoints?batchId=1733869410-1')
		} as never);
		expect(delRes.status).toBe(200);
		expect(await delRes.json()).toMatchObject({ ok: true, deleted: true, remaining: 0 });

		const getRes2 = await GET({} as never);
		expect((await getRes2.json()).batches).toEqual([]);
	});
});
