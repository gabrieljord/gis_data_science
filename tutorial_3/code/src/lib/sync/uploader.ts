import type { SessionExportBundle, SyncStatus } from '../types';

export const DEFAULT_BACKEND_ORIGIN = 'https://pul53.local';
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB chunks for resumable Wi-Fi sync

export interface UploadProgress {
	sessionId: string;
	phase: 'metadata' | 'video' | 'done';
	uploadedBytes: number;
	totalBytes: number;
	percent: number;
}

export interface SyncSessionOptions {
	bundle: SessionExportBundle;
	backendOrigin?: string;
	chunkSizeBytes?: number;
	signal?: AbortSignal;
	onProgress?: (progress: UploadProgress) => void;
	persistProgress?: (
		sessionId: string,
		status: SyncStatus,
		uploadedBytes: number,
		totalBytes: number,
		lastError?: string | null
	) => Promise<void>;
}

export function normalizeBackendOrigin(origin: string): string {
	return origin.trim().replace(/\/+$/, '') || DEFAULT_BACKEND_ORIGIN;
}

export async function syncSessionToBackend(options: SyncSessionOptions): Promise<void> {
	const { bundle } = options;
	const session = bundle.session;
	const base = normalizeBackendOrigin(
		options.backendOrigin ?? session.target_url ?? DEFAULT_BACKEND_ORIGIN
	);
	const chunkSize = options.chunkSizeBytes ?? UPLOAD_CHUNK_BYTES;
	const totalBytes = bundle.videoFile ? bundle.videoFile.size : session.video_bytes;
	let offset = Math.min(session.uploaded_bytes ?? 0, totalBytes);

	try {
		await options.persistProgress?.(session.id, 'uploading', offset, totalBytes, null);

		options.onProgress?.({
			sessionId: session.id,
			phase: 'metadata',
			uploadedBytes: offset,
			totalBytes,
			percent: totalBytes > 0 ? Math.round((offset / totalBytes) * 100) : 0
		});

		// 1. Push spatial GeoJSON trace + Valhalla /trace_route payload + metadata
		const metaRes = await fetch(`${base}/api/v1/surveys/${encodeURIComponent(session.id)}/metadata`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			signal: options.signal,
			body: JSON.stringify({
				session: {
					id: session.id,
					created_at_ms: session.created_at_ms,
					ended_at_ms: session.ended_at_ms,
					video_file: session.video_file,
					video_mime: session.video_mime,
					video_bytes: totalBytes,
					distance_m: session.distance_m,
					point_count: bundle.pointCount
				},
				geojson: JSON.parse(bundle.geojson),
				valhalla_trace: JSON.parse(bundle.valhallaTrace)
			})
		});

		if (!metaRes.ok) {
			throw new Error(`Metadata upload failed (${metaRes.status} ${metaRes.statusText})`);
		}

		// Check whether backend already holds a partial byte offset for resume
		try {
			const headRes = await fetch(
				`${base}/api/v1/surveys/${encodeURIComponent(session.id)}/video`,
				{ method: 'HEAD', signal: options.signal }
			);
			if (headRes.ok) {
				const serverOffset = Number(headRes.headers.get('X-Upload-Offset') ?? '0');
				if (Number.isFinite(serverOffset) && serverOffset > offset && serverOffset <= totalBytes) {
					offset = serverOffset;
				}
			}
		} catch {
			// Resume header probe optional; continue with local persisted offset
		}

		// 2. Stream OPFS video file chunks sequentially without loading full file into RAM
		if (bundle.videoFile && totalBytes > 0) {
			while (offset < totalBytes) {
				if (options.signal?.aborted) {
					throw new DOMException('Upload aborted', 'AbortError');
				}
				const end = Math.min(offset + chunkSize, totalBytes);
				const slice = bundle.videoFile.slice(offset, end);

				const chunkRes = await fetch(
					`${base}/api/v1/surveys/${encodeURIComponent(session.id)}/video`,
					{
						method: 'PUT',
						signal: options.signal,
						headers: {
							'Content-Type': 'application/octet-stream',
							'Content-Range': `bytes ${offset}-${end - 1}/${totalBytes}`,
							'X-Survey-Session-Id': session.id,
							'X-Video-Mime': session.video_mime
						},
						body: slice
					}
				);

				if (!chunkRes.ok) {
					throw new Error(`Video chunk upload failed at byte ${offset} (${chunkRes.status})`);
				}

				offset = end;
				await options.persistProgress?.(session.id, 'uploading', offset, totalBytes, null);
				options.onProgress?.({
					sessionId: session.id,
					phase: 'video',
					uploadedBytes: offset,
					totalBytes,
					percent: Math.round((offset / totalBytes) * 100)
				});
			}
		}

		// 3. Finalize session commit on backend
		const commitRes = await fetch(
			`${base}/api/v1/surveys/${encodeURIComponent(session.id)}/commit`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				signal: options.signal,
				body: JSON.stringify({ total_bytes: totalBytes })
			}
		);
		if (!commitRes.ok) {
			throw new Error(`Commit failed (${commitRes.status} ${commitRes.statusText})`);
		}

		await options.persistProgress?.(session.id, 'synced', totalBytes, totalBytes, null);
		options.onProgress?.({
			sessionId: session.id,
			phase: 'done',
			uploadedBytes: totalBytes,
			totalBytes,
			percent: 100
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		await options.persistProgress?.(session.id, 'failed', offset, totalBytes, message);
		throw err;
	}
}

/** Triggers a local browser download for GeoJSON, Valhalla trace, or raw OPFS video. */
export function triggerLocalDownload(content: BlobPart, fileName: string, mimeType: string): void {
	const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = fileName;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 5000);
}
