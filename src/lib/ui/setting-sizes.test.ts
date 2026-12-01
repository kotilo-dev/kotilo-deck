import { describe, expect, it } from 'vitest';
import clock from '../../widgets/clock/manifest.json';
import { settingApplies, sizeOptions } from './deck.svelte';

describe('size-dependent settings', () => {
	it('shows a field everywhere without sizes, else only on the listed sizes', () => {
		expect(settingApplies({}, '2x1')).toBe(true);
		expect(settingApplies({ sizes: ['2x2', '4x2'] }, '2x2')).toBe(true);
		expect(settingApplies({ sizes: ['2x2', '4x2'] }, '2x1')).toBe(false);
	});

	it('offers enum values by size; unlisted values everywhere', () => {
		const schema = { enum: ['analog', 'digital', 'flip'], enumSizes: { analog: ['2x2'] } };
		expect(sizeOptions(schema, '2x2')).toEqual(['analog', 'digital', 'flip']);
		expect(sizeOptions(schema, '4x2')).toEqual(['digital', 'flip']);
		expect(sizeOptions({ enum: ['a', 'b'] }, '2x1')).toEqual(['a', 'b']);
		expect(sizeOptions({}, '2x1')).toEqual([]);
	});

	it('clock: Face hidden on 2×1, Analog only on 2×2', () => {
		const face = clock.settings.properties.face;
		expect(settingApplies(face, '2x1')).toBe(false);
		expect(sizeOptions(face, '2x2')).toEqual(['analog', 'digital', 'flip']);
		expect(sizeOptions(face, '4x2')).toEqual(['digital', 'flip']);
	});
});
