export const SAB_SLOT_COUNT = 3;
export const SAB_HEADER_BYTES = 64;

export const SLOT_FREE = 0;
export const SLOT_READY = 1;

export interface ProducerFrameRing {
	sab: SharedArrayBuffer;
	slotCount: number;
	slotBytes: number;
	acquireFreeSlot(): number;
	getSlotView(slotIndex: number): Uint8Array;
	commitSlot(slotIndex: number): void;
}

export interface ConsumerFrameRing {
	slotCount: number;
	slotBytes: number;
	getSlotView(slotIndex: number, byteLength: number): Uint8Array;
	releaseSlot(slotIndex: number): void;
}

export function isSharedArrayBufferAvailable(): boolean {
	return typeof SharedArrayBuffer !== 'undefined' && Boolean(globalThis.crossOriginIsolated);
}

/** Creates a lock-free multi-slot SharedArrayBuffer ring for zero-allocation camera-to-worker luma transfer. */
export function createProducerFrameRing(width: number, height: number): ProducerFrameRing | null {
	if (!isSharedArrayBufferAvailable()) {
		return null;
	}
	const slotBytes = Math.max(1, width * height);
	const totalBytes = SAB_HEADER_BYTES + SAB_SLOT_COUNT * slotBytes;
	const sab = new SharedArrayBuffer(totalBytes);
	const states = new Int32Array(sab, 0, SAB_SLOT_COUNT);
	const views = Array.from({ length: SAB_SLOT_COUNT }, (_, i) => {
		const offset = SAB_HEADER_BYTES + i * slotBytes;
		return new Uint8Array(sab, offset, slotBytes);
	});

	let cursor = 0;
	return {
		sab,
		slotCount: SAB_SLOT_COUNT,
		slotBytes,
		acquireFreeSlot(): number {
			for (let attempt = 0; attempt < SAB_SLOT_COUNT; attempt++) {
				const idx = (cursor + attempt) % SAB_SLOT_COUNT;
				if (Atomics.load(states, idx) === SLOT_FREE) {
					cursor = (idx + 1) % SAB_SLOT_COUNT;
					return idx;
				}
			}
			return -1;
		},
		getSlotView(slotIndex: number): Uint8Array {
			return views[slotIndex];
		},
		commitSlot(slotIndex: number): void {
			Atomics.store(states, slotIndex, SLOT_READY);
		}
	};
}

/** Attaches the worker consumer side to an existing SharedArrayBuffer ring. */
export function attachConsumerFrameRing(
	sab: SharedArrayBuffer,
	slotCount: number,
	slotBytes: number
): ConsumerFrameRing {
	const states = new Int32Array(sab, 0, slotCount);
	return {
		slotCount,
		slotBytes,
		getSlotView(slotIndex: number, byteLength: number): Uint8Array {
			const offset = SAB_HEADER_BYTES + slotIndex * slotBytes;
			return new Uint8Array(sab, offset, Math.min(byteLength, slotBytes));
		},
		releaseSlot(slotIndex: number): void {
			Atomics.store(states, slotIndex, SLOT_FREE);
		}
	};
}
