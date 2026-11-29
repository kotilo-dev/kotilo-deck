import { describe, expect, it } from 'vitest';
import {
	busiestCore,
	coreBucket,
	DISK_WARN,
	diskGb,
	formatRate,
	formatTimeLeft,
	gb,
	gbTotal,
	initialWarn,
	memLabel,
	normalizeRates,
	peak,
	percent,
	pushHistory,
	rateParts,
	resolveSlots,
	SLOT_COUNT,
	sparklineArea,
	sparklinePoints,
	stepBatteryWarn,
	stepWarn,
	tileGrid,
	type Metric,
	type TimeTemplates,
	type WarnState
} from './logic';
import { defaults } from './settings';
import manifest from './manifest.json';
import en from '../../i18n/en.json';
import tr from '../../i18n/tr.json';

const run = (values: number[], threshold = 85, start: WarnState = initialWarn) => {
	const states: WarnState[] = [];
	let s = start;
	for (const v of values) states.push((s = stepWarn(s, v, threshold)));
	return states;
};

describe('warn state machine', () => {
	it('warns only after 3 consecutive samples over the threshold', () => {
		expect(run([90, 90]).map((s) => s.warn)).toEqual([false, false]);
		expect(run([90, 90, 90]).at(-1)).toEqual({ warn: true, over: 3, under: 0 });
	});

	it('treats a value equal to the threshold as not over', () => {
		expect(run([85, 85, 85]).at(-1)?.warn).toBe(false);
	});

	it('resets the run on a dip before warning', () => {
		expect(run([90, 90, 50, 90, 90]).map((s) => s.warn)).toEqual([false, false, false, false, false]);
	});

	it('counts the episode while warning and clears after 3 under', () => {
		const states = run([90, 90, 90, 95, 40, 40, 40]);
		expect(states.map((s) => s.warn)).toEqual([false, false, true, true, true, true, false]);
		expect(states[3].over).toBe(4);
		expect(states.at(-1)).toEqual(initialWarn);
	});

	it('a spike while recovering restarts the clear count', () => {
		const states = run([90, 90, 90, 40, 40, 90, 40, 40]);
		expect(states.map((s) => s.warn)).toEqual([false, false, true, true, true, true, true, true]);
		expect(states.at(-1)?.under).toBe(2);
	});
});

describe('history', () => {
	it('keeps the newest 60', () => {
		let h: number[] = [];
		for (let i = 0; i < 70; i++) h = pushHistory(h, i);
		expect(h).toHaveLength(60);
		expect(h[0]).toBe(10);
		expect(h.at(-1)).toBe(69);
	});
});

describe('sparklinePoints', () => {
	it('anchors the newest sample at the right edge and maps 0–100 into the padded box', () => {
		expect(sparklinePoints([0, 100], 240, 36, 3)).toBe('120,35 240,1');
	});
	it('spans the full width with a full window', () => {
		const pts = sparklinePoints(Array(60).fill(50), 240, 36).split(' ');
		expect(pts).toHaveLength(60);
		expect(pts[0]).toBe('0,18');
		expect(pts.at(-1)).toBe('240,18');
	});
	it('clamps out-of-range values and handles empty input', () => {
		expect(sparklinePoints([150, -5], 10, 12, 2)).toBe('0,1 10,11');
		expect(sparklinePoints([], 240, 36)).toBe('');
	});
});

describe('units', () => {
	const GiB = 1024 ** 3;
	it('formats memory in the locale', () => {
		expect(gb(11.2 * GiB, 'en')).toBe('11.2');
		expect(gb(11.2 * GiB, 'tr')).toBe('11,2');
		expect(gbTotal(32 * GiB - 1000, 'en')).toBe('32');
		expect(gbTotal(15.5 * GiB, 'en')).toBe('15.5');
		expect(memLabel(820 * 1024 ** 2, 'en')).toBe('820 MB');
		expect(memLabel(1.4 * GiB, 'en')).toBe('1.4 GB');
	});
	it('computes percentages safely', () => {
		expect(percent(8, 32)).toBe(25);
		expect(percent(1, 0)).toBe(0);
	});
});

describe('4×2 refresh helpers (DESIGN §5.5)', () => {
	it('area closes the line down to the bottom edge', () => {
		expect(sparklineArea([], 240, 40)).toBe('');
		const line = sparklinePoints([0, 100], 240, 40, 3);
		expect(sparklineArea([0, 100], 240, 40, 3)).toBe(`120,40 ${line} 240,40`);
		expect(sparklineArea([50], 240, 40)).toBe(`240,40 ${sparklinePoints([50], 240, 40)} 240,40`);
	});

	it('peak is the window maximum, clamped', () => {
		expect(peak([])).toBeNull();
		expect(peak([12, 61.4, 30])).toBe(61);
		expect(peak([140])).toBe(100);
	});

	it('core buckets: <25 low, 25..threshold mid, >= threshold high', () => {
		expect(coreBucket(0, 85)).toBe('low');
		expect(coreBucket(24.9, 85)).toBe('low');
		expect(coreBucket(25, 85)).toBe('mid');
		expect(coreBucket(84.9, 85)).toBe('mid');
		expect(coreBucket(85, 85)).toBe('high');
		expect(coreBucket(NaN, 85)).toBe('low');
	});

	it('busiest core is 1-based, first wins a tie', () => {
		expect(busiestCore([])).toBeNull();
		expect(busiestCore([70, 12, 70])).toEqual({ core: 1, load: 70 });
		expect(busiestCore([5, 33.6, 9])).toEqual({ core: 2, load: 34 });
	});
});

describe('slot resolution', () => {
	const all: Record<Metric, boolean> = { cpu: true, memory: true, gpu: true, network: true, disk: true, battery: true };

	it('the defaults reproduce the classic cpu / memory / gpu look', () => {
		expect(resolveSlots([defaults.slot1, defaults.slot2, defaults.slot3], all)).toEqual(['cpu', 'memory', 'gpu']);
		// Instances saved before slots existed have no keys: merging with the defaults gives the same result.
		const merged = { ...defaults, ...{ threshold: 70 } };
		expect(resolveSlots([merged.slot1, merged.slot2, merged.slot3], all)).toEqual(['cpu', 'memory', 'gpu']);
	});

	it('the manifest defaults match settings.ts', () => {
		const p = manifest.settings.properties;
		expect([p.slot1.default, p.slot2.default, p.slot3.default, p.batteryLow.default]).toEqual([
			defaults.slot1,
			defaults.slot2,
			defaults.slot3,
			defaults.batteryLow
		]);
		expect(manifest.sizes).toContain('2x1');
	});

	it('keeps slot order', () => {
		expect(resolveSlots(['battery', 'cpu', 'disk'], all)).toEqual(['battery', 'cpu', 'disk']);
	});

	it('shows a duplicate once, first wins', () => {
		expect(resolveSlots(['network', 'cpu', 'network'], all)).toEqual(['network', 'cpu']);
		expect(resolveSlots(['cpu', 'cpu', 'cpu'], all)).toEqual(['cpu']);
	});

	it('skips none and unknown picks', () => {
		expect(resolveSlots(['none', 'disk', 'none'], all)).toEqual(['disk']);
		expect(resolveSlots(['bogus', undefined, 7], all)).toEqual([]);
		expect(resolveSlots(['none', 'none', 'none'], all)).toEqual([]);
	});

	it('hides unavailable metrics and moves the rest up', () => {
		expect(resolveSlots(['cpu', 'gpu', 'battery'], { ...all, gpu: false, battery: false })).toEqual(['cpu']);
		expect(resolveSlots(['network', 'disk', 'memory'], { ...all, network: false })).toEqual(['disk', 'memory']);
	});

	it('resolves up to six slots, in order', () => {
		expect(resolveSlots(['cpu', 'memory', 'gpu', 'network', 'disk', 'battery'], all)).toEqual([
			'cpu',
			'memory',
			'gpu',
			'network',
			'disk',
			'battery'
		]);
		expect(SLOT_COUNT).toBe(6);
	});

	it('dedupes across all six slots and drops none and unavailable', () => {
		expect(resolveSlots(['cpu', 'none', 'cpu', 'gpu', 'disk', 'gpu'], { ...all, gpu: false })).toEqual(['cpu', 'disk']);
	});

	it('ignores picks past the sixth slot', () => {
		expect(resolveSlots(['cpu', 'none', 'none', 'none', 'none', 'none', 'disk'], all)).toEqual(['cpu']);
	});

	it('the new slots default to none and the old instances stay at three', () => {
		const merged = { ...defaults, ...{ threshold: 70 } };
		expect([merged.slot4, merged.slot5, merged.slot6]).toEqual(['none', 'none', 'none']);
		expect(manifest.settings.properties.slot6.default).toBe('none');
	});
});

describe('tile grid', () => {
	it('one row up to three metrics', () => {
		expect([1, 2, 3].map(tileGrid)).toEqual([
			{ cols: 1, rows: 1 },
			{ cols: 2, rows: 1 },
			{ cols: 3, rows: 1 }
		]);
	});

	it('three columns by two rows for four to six', () => {
		for (const n of [4, 5, 6]) expect(tileGrid(n)).toEqual({ cols: 3, rows: 2 });
	});

	it('never returns an empty grid', () => {
		expect(tileGrid(0)).toEqual({ cols: 1, rows: 1 });
		expect(tileGrid(NaN)).toEqual({ cols: 1, rows: 1 });
		expect(tileGrid(9)).toEqual({ cols: 3, rows: 2 });
	});
});

describe('network history', () => {
	it('scales to the window peak', () => {
		expect(normalizeRates([0, 500_000, 1_000_000])).toEqual([0, 50, 100]);
	});

	it('uses a 1 KB/s floor so an idle link stays flat', () => {
		expect(normalizeRates([0, 512, 100])).toEqual([0, 50, (100 / 1024) * 100]);
		expect(normalizeRates([0, 0])).toEqual([0, 0]);
	});

	it('clamps to 0-100 and survives junk', () => {
		const out = normalizeRates([-5, Number.NaN, 2048, Infinity]);
		for (const v of out) expect(v).toBeGreaterThanOrEqual(0);
		for (const v of out) expect(v).toBeLessThanOrEqual(100);
		expect(normalizeRates([])).toEqual([]);
	});
});

describe('byte rates', () => {
	it('picks the unit with 1024 steps', () => {
		expect(formatRate(0, 'en')).toBe('0 B/s');
		expect(formatRate(900, 'en')).toBe('900 B/s');
		expect(formatRate(1024, 'en')).toBe('1.0 KB/s');
		expect(formatRate(150 * 1024, 'en')).toBe('150 KB/s');
		expect(formatRate(1.4 * 1024 ** 2, 'en')).toBe('1.4 MB/s');
		expect(formatRate(3 * 1024 ** 3, 'en')).toBe('3.0 GB/s');
	});

	it('does not print 1024 of a unit', () => {
		expect(formatRate(1023.9 * 1024, 'en')).toBe('1.0 MB/s');
	});

	it('uses the locale decimal separator', () => {
		expect(formatRate(1.4 * 1024 ** 2, 'tr')).toBe('1,4 MB/s');
		expect(rateParts(2.5 * 1024, 'tr')).toEqual({ num: '2,5', unit: 'KB/s' });
		expect(rateParts(Number.NaN, 'en')).toEqual({ num: '0', unit: 'B/s' });
	});

	it('formats disk sizes', () => {
		expect(diskGb(48.2 * 1024 ** 3, 'en')).toBe('48.2');
		expect(diskGb(931.5 * 1024 ** 3, 'tr')).toBe('932');
	});
});

describe('battery warn rule', () => {
	const runBat = (samples: [number, boolean][], low = 20) => {
		let s = initialWarn;
		return samples.map(([pct, charging]) => (s = stepBatteryWarn(s, pct, charging, low)));
	};

	it('warns after 3 consecutive discharging samples below the limit', () => {
		expect(runBat([[15, false], [15, false]]).map((s) => s.warn)).toEqual([false, false]);
		expect(runBat([[15, false], [14, false], [14, false]]).at(-1)).toEqual({ warn: true, over: 3, under: 0 });
	});

	it('is not below at exactly the limit', () => {
		expect(runBat([[20, false], [20, false], [20, false]]).at(-1)?.warn).toBe(false);
	});

	it('never warns while charging', () => {
		expect(runBat([[5, true], [5, true], [5, true], [5, true]]).some((s) => s.warn)).toBe(false);
	});

	it('never warns when plugged in at a low level (onAc, not charging)', () => {
		expect(runBat([[15, true], [15, true], [15, true], [15, true]]).some((s) => s.warn)).toBe(false);
	});

	it('plugging in clears the warning after 3 samples', () => {
		const states = runBat([[10, false], [10, false], [10, false], [11, true], [12, true], [13, true]]);
		expect(states.map((s) => s.warn)).toEqual([false, false, true, true, true, false]);
	});

	it('a single charging blip does not clear it', () => {
		const states = runBat([[10, false], [10, false], [10, false], [10, true], [10, false]]);
		expect(states.at(-1)).toEqual({ warn: true, over: 4, under: 0 });
	});
});

describe('disk warn constant', () => {
	it('is 95 % and independent of the user threshold', () => {
		expect(DISK_WARN).toBe(95);
		let s = initialWarn;
		for (let i = 0; i < 5; i++) s = stepWarn(s, 86, DISK_WARN);
		expect(s.warn).toBe(false);
		for (let i = 0; i < 3; i++) s = stepWarn(s, 96, DISK_WARN);
		expect(s.warn).toBe(true);
	});
});

describe('stepWarn direction', () => {
	it('defaults to the existing above rule', () => {
		expect(stepWarn(initialWarn, 90, 85)).toEqual(stepWarn(initialWarn, 90, 85, 'above'));
		expect(stepWarn(initialWarn, 50, 85, 'below').over).toBe(1);
		expect(stepWarn(initialWarn, 50, 85).over).toBe(0);
	});
});

describe('time left', () => {
	const tpl = (lang: 'en' | 'tr'): TimeTemplates => {
		const sys = (lang === 'en' ? en : tr).widgets.system;
		return { hm: sys.timeHM, h: sys.timeH, m: sys.timeM };
	};

	it('formats hours and minutes', () => {
		expect(formatTimeLeft(8100, tpl('en'))).toBe('2 h 15 min');
		expect(formatTimeLeft(8100, tpl('tr'))).toBe('2 sa 15 dk');
	});

	it('drops the zero part', () => {
		expect(formatTimeLeft(7200, tpl('en'))).toBe('2 h');
		expect(formatTimeLeft(45 * 60, tpl('en'))).toBe('45 min');
		expect(formatTimeLeft(45 * 60, tpl('tr'))).toBe('45 dk');
	});

	it('rounds to the nearest minute, at least one', () => {
		expect(formatTimeLeft(20, tpl('en'))).toBe('1 min');
		expect(formatTimeLeft(3600 + 89, tpl('en'))).toBe('1 h 1 min');
		expect(formatTimeLeft(-5, tpl('en'))).toBe('1 min');
	});
});
