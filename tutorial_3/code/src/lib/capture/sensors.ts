const DEG_TO_RAD = Math.PI / 180;

export interface SensorImuReading {
	timestampMs: number;
	ax: number;
	ay: number;
	az: number;
	gx: number;
	gy: number;
	gz: number;
}

export interface SensorGpsReading {
	timestampMs: number;
	lat: number;
	lon: number;
	accuracyM: number;
	speedMps: number;
	headingDeg: number;
}

export interface SensorPermissionsStatus {
	motion: 'granted' | 'denied' | 'unsupported';
	geolocation: 'granted' | 'prompt' | 'denied' | 'unsupported';
}

export interface SensorCaptureCallbacks {
	onImu: (reading: SensorImuReading) => void;
	onGps: (reading: SensorGpsReading) => void;
	onError?: (err: Error) => void;
}

export interface SensorCaptureHandle {
	timeOriginMs: number;
	stop: () => void;
}

export async function requestSensorPermissions(): Promise<SensorPermissionsStatus> {
	let motion: SensorPermissionsStatus['motion'] =
		typeof window !== 'undefined' && 'DeviceMotionEvent' in window ? 'granted' : 'unsupported';

	const motionApi =
		typeof window !== 'undefined'
			? (window.DeviceMotionEvent as unknown as {
					requestPermission?: () => Promise<'granted' | 'denied'>;
				})
			: undefined;

	if (typeof motionApi?.requestPermission === 'function') {
		try {
			const res = await motionApi.requestPermission();
			motion = res === 'granted' ? 'granted' : 'denied';
		} catch {
			motion = 'denied';
		}
	}

	let geolocation: SensorPermissionsStatus['geolocation'] =
		typeof navigator !== 'undefined' && 'geolocation' in navigator ? 'prompt' : 'unsupported';

	if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
		try {
			const status = await navigator.permissions.query({ name: 'geolocation' });
			if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
				geolocation = status.state;
			}
		} catch {
			// Permission query unsupported; watchPosition will prompt directly
		}
	}

	return { motion, geolocation };
}

export function startSensorCapture(callbacks: SensorCaptureCallbacks): SensorCaptureHandle {
	const timeOriginMs = typeof performance !== 'undefined' ? performance.timeOrigin : Date.now();
	let stopped = false;
	let geoWatchId: number | null = null;

	const onDeviceMotion = (ev: DeviceMotionEvent) => {
		if (stopped) return;
		const timestampMs = performance.now();
		const acc = ev.acceleration ?? ev.accelerationIncludingGravity;
		const rot = ev.rotationRate;

		const ax = acc?.x ?? 0;
		const ay = acc?.y ?? 0;
		const az = acc?.z ?? 0;
		// W3C DeviceMotionEvent.rotationRate: beta=X, gamma=Y, alpha=Z in deg/s -> rad/s
		const gx = (rot?.beta ?? 0) * DEG_TO_RAD;
		const gy = (rot?.gamma ?? 0) * DEG_TO_RAD;
		const gz = (rot?.alpha ?? 0) * DEG_TO_RAD;

		callbacks.onImu({ timestampMs, ax, ay, az, gx, gy, gz });
	};

	if (typeof window !== 'undefined') {
		window.addEventListener('devicemotion', onDeviceMotion, { passive: true });
	}

	if (typeof navigator !== 'undefined' && navigator.geolocation) {
		geoWatchId = navigator.geolocation.watchPosition(
			(pos) => {
				if (stopped) return;
				const timestampMs = performance.now();
				callbacks.onGps({
					timestampMs,
					lat: pos.coords.latitude,
					lon: pos.coords.longitude,
					accuracyM: pos.coords.accuracy,
					speedMps:
						pos.coords.speed !== null && Number.isFinite(pos.coords.speed)
							? pos.coords.speed
							: -1,
					headingDeg:
						pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
							? pos.coords.heading
							: -1
				});
			},
			(err) => {
				if (!stopped) {
					callbacks.onError?.(new Error(`Geolocation error (${err.code}): ${err.message}`));
				}
			},
			{
				enableHighAccuracy: true,
				maximumAge: 0,
				timeout: 10_000
			}
		);
	}

	return {
		timeOriginMs,
		stop() {
			if (stopped) return;
			stopped = true;
			if (typeof window !== 'undefined') {
				window.removeEventListener('devicemotion', onDeviceMotion);
			}
			if (geoWatchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
				navigator.geolocation.clearWatch(geoWatchId);
				geoWatchId = null;
			}
		}
	};
}

export interface WakeLockController {
	active: () => boolean;
	acquire: () => Promise<boolean>;
	release: () => Promise<void>;
}

/** Manages Screen Wake Lock API so Pixel 7 stays awake during long road captures. */
export function createWakeLockController(onStateChange?: (locked: boolean) => void): WakeLockController {
	let sentinel: WakeLockSentinel | null = null;
	let desired = false;

	const handleVisibility = async () => {
		if (desired && document.visibilityState === 'visible' && !sentinel) {
			await acquireInternal();
		}
	};

	async function acquireInternal(): Promise<boolean> {
		if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
			onStateChange?.(false);
			return false;
		}
		try {
			sentinel = await navigator.wakeLock.request('screen');
			sentinel.addEventListener('release', () => {
				sentinel = null;
				onStateChange?.(false);
			});
			onStateChange?.(true);
			return true;
		} catch {
			sentinel = null;
			onStateChange?.(false);
			return false;
		}
	}

	return {
		active: () => sentinel !== null && !sentinel.released,
		async acquire(): Promise<boolean> {
			desired = true;
			if (typeof document !== 'undefined') {
				document.addEventListener('visibilitychange', handleVisibility);
			}
			return acquireInternal();
		},
		async release(): Promise<void> {
			desired = false;
			if (typeof document !== 'undefined') {
				document.removeEventListener('visibilitychange', handleVisibility);
			}
			if (sentinel) {
				await sentinel.release().catch(() => {});
				sentinel = null;
			}
			onStateChange?.(false);
		}
	};
}
