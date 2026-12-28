import { describe, expect, it } from 'vitest';
import { isMobileDevice } from '../device';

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
