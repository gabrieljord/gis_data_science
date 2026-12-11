import type { OdometryState } from './types';

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let idx = 0;
	let val = bytes;
	while (val >= 1024 && idx < units.length - 1) {
		val /= 1024;
		idx++;
	}
	return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDurationMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hrs = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	const pad = (n: number) => String(n).padStart(2, '0');
	return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatDistance(meters: number): string {
	if (!Number.isFinite(meters) || meters <= 0) return '0 m';
	return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${meters.toFixed(0)} m`;
}

export function odometryBadgeClasses(state: OdometryState): string {
	switch (state) {
		case 'LOCKED':
			return 'border-emerald-500/60 bg-emerald-500/20 text-emerald-300';
		case 'DEAD_RECKONING':
			return 'border-amber-400/70 bg-amber-500/25 text-amber-200';
		case 'STATIONARY':
			return 'border-sky-400/60 bg-sky-500/20 text-sky-200';
		case 'WAITING_FOR_GPS':
			return 'border-rose-500/60 bg-rose-500/20 text-rose-200';
		default:
			return 'border-zinc-600 bg-zinc-800 text-zinc-300';
	}
}

export function gpsAccuracyClasses(accMeters: number, hasFix: boolean): string {
	if (!hasFix || !Number.isFinite(accMeters) || accMeters > 100) {
		return 'border-rose-500/60 bg-rose-500/20 text-rose-200';
	}
	if (accMeters <= 10) {
		return 'border-emerald-500/60 bg-emerald-500/20 text-emerald-300';
	}
	if (accMeters <= 25) {
		return 'border-amber-400/70 bg-amber-500/25 text-amber-200';
	}
	return 'border-rose-500/60 bg-rose-500/20 text-rose-200';
}
