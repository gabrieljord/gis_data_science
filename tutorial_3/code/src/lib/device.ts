export interface MobileDetectionInput {
	userAgent?: string;
	userAgentDataMobile?: boolean;
	maxTouchPoints?: number;
	coarsePointer?: boolean;
	anyFinePointer?: boolean;
}

/**
 * Returns true when running on a mobile/tablet browser (including iPadOS Safari
 * and Chrome DevTools mobile emulation) and false on desktop browsers, including
 * touchscreen laptops that report a primary fine pointer.
 */
export function isMobileDevice(input?: MobileDetectionInput): boolean {
	const ua = input?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
	const uaDataMobile =
		input?.userAgentDataMobile ??
		(typeof navigator !== 'undefined'
			? (navigator as { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile
			: undefined);
	const maxTouchPoints =
		input?.maxTouchPoints ?? (typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0);
	const coarsePointer =
		input?.coarsePointer ??
		(typeof window !== 'undefined' && typeof window.matchMedia === 'function'
			? window.matchMedia('(pointer: coarse)').matches
			: false);
	const anyFinePointer =
		input?.anyFinePointer ??
		(typeof window !== 'undefined' && typeof window.matchMedia === 'function'
			? window.matchMedia('(any-pointer: fine)').matches
			: false);

	if (uaDataMobile === true) {
		return true;
	}
	if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua)) {
		return true;
	}
	if (/Macintosh/i.test(ua) && maxTouchPoints > 1) {
		return true;
	}
	if (coarsePointer && !anyFinePointer && maxTouchPoints > 0) {
		return true;
	}
	return false;
}
