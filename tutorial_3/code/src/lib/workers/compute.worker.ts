/// <reference lib="webworker" />

import { attachConsumerFrameRing, type ConsumerFrameRing } from '../capture/frameRing';
import type { ComputeWorkerRequest, ComputeWorkerResponse, EngineTelemetry } from '../types';
import initSurveyCore, { SurveyEngine, type InitOutput } from '../wasm/survey_core/survey_core.js';

let wasmOutput: InitOutput | null = null;
let engine: SurveyEngine | null = null;
let frameRing: ConsumerFrameRing | null = null;
let lastImuBroadcastMs = 0;

function postResponse(msg: ComputeWorkerResponse): void {
	self.postMessage(msg);
}

function emitTelemetry(telemetry: EngineTelemetry, force: boolean): void {
	const now = telemetry.timestamp_ms;
	if (force || telemetry.emitted_point != null || now - lastImuBroadcastMs >= 50) {
		lastImuBroadcastMs = now;
		postResponse({ type: 'telemetry', telemetry });
	}
}

self.onmessage = async (event: MessageEvent<ComputeWorkerRequest>) => {
	const msg = event.data;
	try {
		switch (msg.type) {
			case 'init': {
				if (!wasmOutput) {
					wasmOutput = await initSurveyCore();
				}
				if (engine) {
					engine.free();
				}
				engine = new SurveyEngine(msg.config);
				frameRing =
					msg.sab && msg.slotCount && msg.slotBytes
						? attachConsumerFrameRing(msg.sab, msg.slotCount, msg.slotBytes)
						: null;

				postResponse({
					type: 'ready',
					sabEnabled: frameRing !== null,
					horizonV: engine.get_horizon_row()
				});
				break;
			}

			case 'update_config': {
				if (!engine) return;
				engine.update_calibration(msg.config);
				break;
			}

			case 'imu': {
				if (!engine) return;
				const telemetry = engine.push_imu(
					msg.timestampMs,
					msg.ax,
					msg.ay,
					msg.az,
					msg.gx,
					msg.gy,
					msg.gz
				) as EngineTelemetry;
				emitTelemetry(telemetry, false);
				break;
			}

			case 'gps': {
				if (!engine) return;
				const telemetry = engine.push_gps(
					msg.timestampMs,
					msg.lat,
					msg.lon,
					msg.accuracyM,
					msg.speedMps,
					msg.headingDeg
				) as EngineTelemetry;
				emitTelemetry(telemetry, true);
				break;
			}

			case 'frame_sab': {
				if (!engine || !wasmOutput || !frameRing) return;
				const ptr = engine.alloc_frame_buffer(msg.byteLength);
				// Re-acquire memory.buffer view each frame because Wasm linear memory can grow.
				const wasmMem = new Uint8Array(wasmOutput.memory.buffer, ptr, msg.byteLength);
				const sabSlice = frameRing.getSlotView(msg.slotIndex, msg.byteLength);
				wasmMem.set(sabSlice);
				frameRing.releaseSlot(msg.slotIndex);

				const telemetry = engine.process_allocated_frame(
					msg.timestampMs,
					msg.width,
					msg.height,
					msg.videoByteOffset
				) as EngineTelemetry;
				emitTelemetry(telemetry, true);
				break;
			}

			case 'frame_buffer': {
				if (!engine) return;
				const luma = new Uint8Array(msg.buffer);
				const telemetry = engine.process_frame(
					msg.timestampMs,
					msg.width,
					msg.height,
					luma,
					msg.videoByteOffset
				) as EngineTelemetry;
				emitTelemetry(telemetry, true);
				break;
			}

			case 'export': {
				if (!engine) {
					throw new Error('SurveyEngine not initialized');
				}
				const eps = msg.simplifyEpsilonM ?? 0.75;
				const geojson = engine.export_geojson(msg.sessionId, eps);
				const valhallaTrace = engine.export_valhalla_trace(msg.sessionId);
				postResponse({
					type: 'export_result',
					requestId: msg.requestId,
					sessionId: msg.sessionId,
					geojson,
					valhallaTrace
				});
				break;
			}

			case 'reset': {
				if (!engine) return;
				engine.reset();
				lastImuBroadcastMs = 0;
				const telemetry = engine.get_state() as EngineTelemetry;
				emitTelemetry(telemetry, true);
				break;
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		postResponse({ type: 'error', message });
	}
};
