import { describe, expect, it } from 'vitest';
import { effectiveReadingSize, fitsReadingSize, READING_SIZES } from './reading-size';

const mon = (width: number, height: number, scaleFactor = 1) => ({ width, height, scaleFactor });
const allowed = (m: ReturnType<typeof mon>) => READING_SIZES.filter((s) => fitsReadingSize(s, m));

describe('reading size', () => {
	it('offers what leaves a usable layout', () => {
		expect(allowed(mon(1920, 1080))).toEqual([0.9, 1, 1.15, 1.3, 1.5]);
		expect(allowed(mon(1024, 600))).toEqual([0.9, 1]);
		expect(allowed(mon(720, 1280))).toEqual([0.9, 1, 1.15]);
		expect(allowed(mon(800, 480))).toEqual([0.9, 1]);
		expect(allowed(mon(3840, 2160, 2))).toEqual([0.9, 1, 1.15, 1.3, 1.5]);
	});

	it('caps a stored step at the largest that fits', () => {
		expect(effectiveReadingSize(undefined, mon(1024, 600))).toBe(1);
		expect(effectiveReadingSize(1.5, mon(1280, 720))).toBe(1.15);
		expect(effectiveReadingSize(1.5, mon(1920, 1080))).toBe(1.5);
		expect(effectiveReadingSize(1.3, mon(800, 480))).toBe(1);
		expect(effectiveReadingSize(1.2, mon(1920, 1080))).toBe(1.15);
	});
});
