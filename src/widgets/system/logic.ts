/** Pure helpers for the System widget (warn rule, history, sparkline, units). */

/** Consecutive samples needed to enter or leave the warning state (SysPulse rule, DESIGN §5.5). */
export const WARN_RUN = 3;
/** Sparkline window: 60 samples at 1 Hz. */
export const HISTORY = 60;

export interface WarnState {
	warn: boolean;
	/** Samples above the threshold: the current run before warning, the whole episode while warning. */
	over: number;
	/** Consecutive samples at/below the threshold while warning. */
	under: number;
}

export const initialWarn: WarnState = { warn: false, over: 0, under: 0 };

/**
 * value > threshold for 3 consecutive samples → warn; while warning, 3 consecutive samples
 * at or below the threshold → clear. A single dip or spike never flips the state.
 * `dir = 'below'` mirrors it for "low" rules (battery): value < threshold warns, at or above clears;
 * `over` then counts the samples beyond the threshold in that direction.
 */
export function stepWarn(state: WarnState, value: number, threshold: number, dir: 'above' | 'below' = 'above'): WarnState {
	const isOver = dir === 'above' ? value > threshold : value < threshold;
	if (!state.warn) {
		const over = isOver ? state.over + 1 : 0;
		return { warn: over >= WARN_RUN, over, under: 0 };
	}
	if (isOver) return { warn: true, over: state.over + 1, under: 0 };
	const under = state.under + 1;
	return under >= WARN_RUN ? { ...initialWarn } : { warn: true, over: state.over, under };
}

/**
 * Battery rule: warns only while running on battery (not on AC) below `low` percent. A sample on AC
 * (charging or plugged in) counts as "fine" (fed as 100), so plugging in clears the warning after 3 samples.
 */
export const stepBatteryWarn = (state: WarnState, percentNow: number, onAc: boolean, low: number): WarnState =>
	stepWarn(state, onAc ? 100 : percentNow, low, 'below');

/** The disk warns at a fixed 95 % used (a system drive at 86 % is normal), same 3-sample rule. */
export const DISK_WARN = 95;

/** The metrics a slot can show. */
export const METRICS = ['cpu', 'memory', 'gpu', 'network', 'disk', 'battery'] as const;
export type Metric = (typeof METRICS)[number];
export type SlotValue = Metric | 'none';
export const SLOT_COUNT = 6;

/**
 * Slot picks → the metrics to draw, in slot order. `none`, unknown values, repeats (first wins)
 * and metrics the platform can't report are dropped, so the rest move up.
 */
export function resolveSlots(slots: readonly unknown[], available: Readonly<Record<Metric, boolean>>): Metric[] {
	const out: Metric[] = [];
	for (const pick of slots.slice(0, SLOT_COUNT)) {
		const m = METRICS.find((x) => x === pick);
		if (m && available[m] && !out.includes(m)) out.push(m);
	}
	return out;
}

/**
 * 4×2 tile layout for `n` metrics: up to three in one row, four to six as three columns by two rows
 * (the last row may be short). At least one cell so an empty list still yields a valid grid.
 */
export function tileGrid(n: number): { cols: number; rows: number } {
	const count = Math.max(1, Math.min(SLOT_COUNT, Math.floor(Number.isFinite(n) ? n : 1)));
	return count <= 3 ? { cols: count, rows: 1 } : { cols: 3, rows: 2 };
}

/** Floor for the network scale: an idle link must not stretch noise into a full-height line. */
export const NET_FLOOR = 1024;

/** History of byte rates → 0–100 against max(window peak, 1 KB/s). */
export function normalizeRates(values: readonly number[], floor = NET_FLOOR): number[] {
	const top = Math.max(floor, ...values.map((v) => (Number.isFinite(v) ? v : 0)));
	return values.map((v) => clampPct(((Number.isFinite(v) ? Math.max(0, v) : 0) / top) * 100));
}

/** Appends `value`, keeping the newest `cap` entries. Returns a new array. */
export function pushHistory(history: readonly number[], value: number, cap = HISTORY): number[] {
	const next = history.length >= cap ? history.slice(history.length - cap + 1) : history.slice();
	next.push(value);
	return next;
}

const clampPct = (v: number) => Math.min(100, Math.max(0, Number.isFinite(v) ? v : 0));
const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * SVG polyline points for 0–100 values. Newest sample sits at the right edge; slots are spaced
 * for a full `capacity` window so the line grows in from the right. `pad` keeps a 2 px stroke
 * inside the box.
 */
export function sparklinePoints(values: readonly number[], width: number, height: number, capacity = HISTORY, pad = 1): string {
	if (values.length === 0) return '';
	const step = width / Math.max(1, capacity - 1);
	const span = height - pad * 2;
	const start = width - (values.length - 1) * step;
	return values
		.map((v, i) => `${r1(start + i * step)},${r1(pad + (1 - clampPct(v) / 100) * span)}`)
		.join(' ');
}

/**
 * SVG polygon points for the sparkline's area fill (DESIGN §5.5, §1.4 exception a): the line's points
 * closed down to the bottom edge, so the fill sits under the line and bleeds to the box's bottom.
 */
export function sparklineArea(values: readonly number[], width: number, height: number, capacity = HISTORY, pad = 1): string {
	if (values.length === 0) return '';
	const line = sparklinePoints(values, width, height, capacity, pad);
	const step = width / Math.max(1, capacity - 1);
	const start = r1(width - (values.length - 1) * step);
	return `${start},${height} ${line} ${r1(width)},${height}`;
}

/** Highest sample in the window, rounded (CPU tile "peak N% · 60 s"); null without samples. */
export const peak = (values: readonly number[]): number | null =>
	values.length ? Math.round(Math.max(...values.map(clampPct))) : null;

/** Core bar colour bucket: below 25 % info, 25 % up to the threshold accent, at/above the threshold warning. */
export type CoreBucket = 'low' | 'mid' | 'high';
export const coreBucket = (load: number, threshold: number): CoreBucket =>
	clampPct(load) >= threshold ? 'high' : clampPct(load) < 25 ? 'low' : 'mid';

/** Busiest core, 1-based for display; the first one wins a tie. Null without per-core data. */
export function busiestCore(perCore: readonly number[]): { core: number; load: number } | null {
	let best = -1;
	for (let i = 0; i < perCore.length; i++) if (best < 0 || clampPct(perCore[i]) > clampPct(perCore[best])) best = i;
	return best < 0 ? null : { core: best + 1, load: Math.round(clampPct(perCore[best])) };
}

export const percent = (part: number, total: number): number => (total > 0 ? clampPct((part / total) * 100) : 0);

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const nf = new Map<string, Intl.NumberFormat>();
function num(locale: string, digits: number): Intl.NumberFormat {
	const key = `${locale}|${digits}`;
	let f = nf.get(key);
	if (!f) {
		f = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
		nf.set(key, f);
	}
	return f;
}

/** Bytes → GiB with one decimal ("11.2", "11,2" in tr). */
export const gb = (bytes: number, locale: string, digits = 1): string => num(locale, digits).format(bytes / GIB);

/** Total memory, whole GiB unless that hides a fraction worth showing ("32", "15.5"). */
export function gbTotal(bytes: number, locale: string): string {
	const v = bytes / GIB;
	return num(locale, Math.abs(v - Math.round(v)) < 0.05 ? 0 : 1).format(v);
}

/** Process RAM: "820 MB" below 1 GiB, "1.4 GB" above. */
export const memLabel = (bytes: number, locale: string): string =>
	bytes < GIB ? `${num(locale, 0).format(bytes / MIB)} MB` : `${gb(bytes, locale)} GB`;

const RATE_UNITS = ['B/s', 'KB/s', 'MB/s', 'GB/s'];

/** Byte rate → { num, unit }: 1024 steps, one decimal below 10 ("1.2 MB/s", "1,2 MB/s" in tr), none above. */
export function rateParts(bps: number, locale: string): { num: string; unit: string } {
	let v = Number.isFinite(bps) ? Math.max(0, bps) : 0;
	let i = 0;
	while (v >= 1024 && i < RATE_UNITS.length - 1) {
		v /= 1024;
		i++;
	}
	// 1023.6 KB/s would print "1024": roll it over.
	if (Math.round(v) >= 1024 && i < RATE_UNITS.length - 1) {
		v /= 1024;
		i++;
	}
	return { num: num(locale, i > 0 && v < 10 ? 1 : 0).format(v), unit: RATE_UNITS[i] };
}

export const formatRate = (bps: number, locale: string): string => {
	const { num: n, unit } = rateParts(bps, locale);
	return `${n} ${unit}`;
};

/** Narrow-tile form of `formatRate`: "4.6M", "512K", "0B" (the "/s" is implied by the R / W label). */
export const compactRate = (bps: number, locale: string): string => {
	const { num: n, unit } = rateParts(bps, locale);
	return `${n}${unit[0]}`;
};

/** Disk sizes: GiB with one decimal below 100, whole above ("48.2", "931"). */
export const diskGb = (bytes: number, locale: string): string => num(locale, bytes >= 100 * GIB ? 0 : 1).format(bytes / GIB);

/** i18n templates for a duration; `{h}` and `{m}` are replaced. */
export interface TimeTemplates {
	hm: string;
	h: string;
	m: string;
}

/** Seconds → "2 h 15 min" / "45 min" through the locale's templates. Rounds to the nearest minute, at least 1 min. */
export function formatTimeLeft(seconds: number, tpl: TimeTemplates): string {
	const total = Math.max(1, Math.round(Math.max(0, seconds) / 60));
	const h = Math.floor(total / 60);
	const m = total % 60;
	const pick = h > 0 ? (m > 0 ? tpl.hm : tpl.h) : tpl.m;
	return pick.replace('{h}', String(h)).replace('{m}', String(m));
}
