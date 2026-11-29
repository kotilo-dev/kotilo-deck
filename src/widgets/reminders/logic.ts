/**
 * Reminders widget logic (DESIGN §5.15): item parsing that mirrors the backend's validation, the next
 * fire time (local wall time, same slot rules as `widgets/reminders.rs`), the row pick per size,
 * formatting and the editor's draft helpers. Pure and tested; no IPC, no DOM.
 */

export const MAX_ITEMS = 8;
export const LABEL_MAX = 40;
export const GOAL_MAX = 50;
export const EVERY_MIN = 15;
export const EVERY_MAX = 240;
export const EVERY_STEP = 5;
export const TIMES_MAX = 4;
/** Long press that takes one off (ms). */
export const LONG_PRESS_MS = 500;

/** Icon keys offered in the editor (all exist in `#lib/ui/icons.ts`). The first is the default. */
export const ICON_CHOICES = ['droplet', 'dumbbell', 'walk', 'eye', 'pill', 'stretch', 'coffee', 'bell'] as const;
export const DEFAULT_ICON = 'bell';

/** ISO weekdays, 1 = Monday .. 7 = Sunday. */
export const ALL_DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
export const WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5];
export const WEEKEND: readonly number[] = [6, 7];

export type Schedule =
	| { kind: 'interval'; every: number; from: string; to: string; days: number[] }
	| { kind: 'times'; times: string[]; days: number[] };

export interface Reminder {
	id: string;
	label: string;
	icon: string;
	goal: number;
	schedule: Schedule;
}

export type RemindersSize = '2x1' | '2x2' | '4x2';

// ── parsing (the backend skips invalid items silently; so does the card) ──

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ID = /^[A-Za-z0-9_-]{1,32}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** "HH:MM" strict → minutes since midnight, else null. */
export function parseHM(v: unknown): number | null {
	if (typeof v !== 'string') return null;
	const m = TIME.exec(v.trim());
	return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const hm = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** Non-empty list of ISO weekdays → sorted and de-duplicated, else null. */
function parseDays(v: unknown): number[] | null {
	if (!Array.isArray(v) || v.length === 0) return null;
	if (!v.every((d) => isWhole(d) && d >= 1 && d <= 7)) return null;
	return [...new Set(v as number[])].sort((a, b) => a - b);
}

export function parseSchedule(v: unknown): Schedule | null {
	if (!isObject(v)) return null;
	const days = parseDays(v.days);
	if (!days) return null;
	if (v.kind === 'interval') {
		const from = parseHM(v.from);
		const to = parseHM(v.to);
		if (!isWhole(v.every) || v.every < EVERY_MIN || v.every > EVERY_MAX || from === null || to === null || to < from) return null;
		return { kind: 'interval', every: v.every, from: hm(from), to: hm(to), days };
	}
	if (v.kind === 'times') {
		if (!Array.isArray(v.times) || v.times.length === 0 || v.times.length > TIMES_MAX) return null;
		const minutes = v.times.map(parseHM);
		if (minutes.some((m) => m === null)) return null;
		return { kind: 'times', times: [...new Set(minutes as number[])].sort((a, b) => a - b).map(hm), days };
	}
	return null;
}

/** One item, or null when it is invalid in any way (same rules as the backend's `parse_item`). */
export function parseItem(v: unknown): Reminder | null {
	if (!isObject(v)) return null;
	if (typeof v.id !== 'string' || !ID.test(v.id)) return null;
	if (typeof v.label !== 'string') return null;
	const label = v.label.trim();
	if (label === '' || [...label].length > LABEL_MAX) return null;
	let goal = 0;
	if (v.goal !== undefined && v.goal !== null) {
		if (!isWhole(v.goal) || v.goal > GOAL_MAX) return null;
		goal = v.goal;
	}
	const schedule = parseSchedule(v.schedule);
	if (!schedule) return null;
	return { id: v.id, label, icon: typeof v.icon === 'string' ? v.icon : '', goal, schedule };
}

/** Valid items of a settings value: at most 8 are read and a repeated id keeps the first. */
export function parseItems(raw: unknown): Reminder[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: Reminder[] = [];
	for (const v of raw.slice(0, MAX_ITEMS)) {
		const item = parseItem(v);
		if (item && !seen.has(item.id)) {
			seen.add(item.id);
			out.push(item);
		}
	}
	return out;
}

// ── next fire ──

/** Minutes since midnight of every slot of one selected day, ascending. */
export function slots(s: Schedule): number[] {
	if (s.kind === 'times') return [...new Set(s.times.map((t) => parseHM(t) ?? -1).filter((m) => m >= 0))].sort((a, b) => a - b);
	const from = parseHM(s.from);
	const to = parseHM(s.to);
	if (from === null || to === null || s.every <= 0) return [];
	const out: number[] = [];
	for (let at = from; at <= to; at += s.every) out.push(at);
	return out;
}

export interface NextFire {
	at: Date;
	/** 0 = today, 1 = tomorrow, ... */
	dayOffset: number;
	/** Minutes since midnight. */
	minutes: number;
}

const isoWeekday = (d: Date): number => ((d.getDay() + 6) % 7) + 1;

/** First fire strictly after `now` in local wall time, looking at most a week ahead. */
export function nextFire(s: Schedule, now: Date): NextFire | null {
	const list = slots(s);
	if (list.length === 0) return null;
	const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
	for (let offset = 0; offset <= 7; offset++) {
		const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
		if (!s.days.includes(isoWeekday(day))) continue;
		const minutes = list.find((m) => offset > 0 || m * 60 > nowSec);
		if (minutes === undefined) continue;
		return { at: new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60), dayOffset: offset, minutes };
	}
	return null;
}

export const dayKey = (d: Date): string =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ── tally ──

export const COUNT_MAX = 999;
export const clampCount = (n: number): number => Math.min(COUNT_MAX, Math.max(0, Math.trunc(n)));
export const reached = (goal: number, count: number): boolean => goal > 0 && count >= goal;
/** Bar fill 0..1 (0 without a goal). */
export const progress = (goal: number, count: number): number => (goal > 0 ? Math.min(1, Math.max(0, count / goal)) : 0);

// ── which rows a size shows ──

const CAPACITY: Record<RemindersSize, number> = { '2x1': 1, '2x2': 4, '4x2': 8 };
export const capacity = (size: string): number => (size in CAPACITY ? CAPACITY[size as RemindersSize] : 0);

/**
 * The reminder 2×1 shows: the one whose next fire is soonest among those below their goal; when none of those
 * has a next fire, the first one below its goal; when everything is done, the first item.
 */
export function mostRelevant(items: readonly Reminder[], counts: Readonly<Record<string, number>>, now: Date): Reminder | null {
	if (items.length === 0) return null;
	const open = items.filter((i) => !reached(i.goal, counts[i.id] ?? 0));
	let best: Reminder | null = null;
	let bestAt = Infinity;
	for (const item of open) {
		const at = nextFire(item.schedule, now)?.at.getTime();
		if (at !== undefined && at < bestAt) {
			best = item;
			bestAt = at;
		}
	}
	return best ?? open[0] ?? items[0];
}

/** Rows shown by this size, in settings order (2×1: the single most relevant one). */
export function pickRows(items: readonly Reminder[], counts: Readonly<Record<string, number>>, now: Date, size: string): Reminder[] {
	if (size === '2x1') {
		const one = mostRelevant(items, counts, now);
		return one ? [one] : [];
	}
	return items.slice(0, capacity(size));
}

/** Rows per column: 2×2 stacks them, 4×2 splits them over two columns. */
export const rowsPerColumn = (shown: number, size: string): number => (size === '4x2' ? Math.ceil(shown / 2) : shown);

// ── formatting ──

export type Translate = (key: string, params?: Record<string, string | number>) => string;

const timeFormats = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
	const key = `${locale}|${JSON.stringify(opts)}`;
	let f = timeFormats.get(key);
	if (!f) {
		f = new Intl.DateTimeFormat(locale, opts);
		timeFormats.set(key, f);
	}
	return f;
}

/** "14:00" in the locale's clock style; `value` is "HH:MM" or minutes since midnight. */
export function formatTime(value: string | number, locale: string): string {
	const m = typeof value === 'number' ? value : (parseHM(value) ?? 0);
	return formatter(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(2000, 0, 1, Math.floor(m / 60), m % 60));
}

/** Short weekday name for an ISO weekday ("Mon" / "Pzt"). */
export function weekdayShort(iso: number, locale: string): string {
	// 1 Jan 2024 was a Monday.
	return formatter(locale, { weekday: 'short' }).format(new Date(2024, 0, iso));
}

/** Full weekday name for an ISO weekday (accessible names of the day chips). */
export function weekdayLong(iso: number, locale: string): string {
	return formatter(locale, { weekday: 'long' }).format(new Date(2024, 0, iso));
}

/** "14:00", "tomorrow 09:00" or "Mon 09:00": the part after "Next". */
export function whenText(next: NextFire, locale: string, tr: Translate): string {
	const time = formatTime(next.minutes, locale);
	if (next.dayOffset === 0) return time;
	if (next.dayOffset === 1) return tr('widgets.reminders.tomorrow', { time });
	return `${formatter(locale, { weekday: 'short' }).format(next.at)} ${time}`;
}

/** "3/8" or just "3" without a goal. */
export const countText = (count: number, goal: number): string => (goal > 0 ? `${count}/${goal}` : String(count));

export type DaysKind = 'all' | 'weekdays' | 'weekend' | 'custom';
const sameDays = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((d, i) => d === b[i]);
export function daysKind(days: readonly number[]): DaysKind {
	const sorted = [...new Set(days)].sort((a, b) => a - b);
	if (sameDays(sorted, ALL_DAYS)) return 'all';
	if (sameDays(sorted, WEEKDAYS)) return 'weekdays';
	if (sameDays(sorted, WEEKEND)) return 'weekend';
	return 'custom';
}

export function daysText(days: readonly number[], locale: string, tr: Translate): string {
	const kind = daysKind(days);
	if (kind !== 'custom') return tr(`widgets.reminders.daysSummary.${kind}`);
	return [...new Set(days)]
		.sort((a, b) => a - b)
		.map((d) => weekdayShort(d, locale))
		.join(', ');
}

/** "Every 60 min · 09:00–18:00 · Mon–Fri" or "09:00, 13:00 · Daily". */
export function scheduleSummary(s: Schedule, locale: string, tr: Translate): string {
	const days = daysText(s.days, locale, tr);
	if (s.kind === 'times') return `${s.times.map((t) => formatTime(t, locale)).join(', ')} · ${days}`;
	return [tr('widgets.reminders.everyMin', { n: s.every }), `${formatTime(s.from, locale)}–${formatTime(s.to, locale)}`, days].join(' · ');
}

// ── editor ──

export interface Draft {
	id: string;
	label: string;
	icon: string;
	/** `null` while the number field is empty. */
	goal: number | null;
	kind: 'interval' | 'times';
	every: number | null;
	from: string;
	to: string;
	times: string[];
	days: number[];
}

export type DraftField = 'label' | 'goal' | 'every' | 'from' | 'to' | 'times' | 'days';
export type DraftError = 'label' | 'goal' | 'every' | 'time' | 'range' | 'days';
export type DraftErrors = Partial<Record<DraftField, DraftError>>;

/** An id of the backend's alphabet that no item in `taken` uses. */
export function makeId(taken: Iterable<string>, random: () => string = defaultRandom): string {
	const used = new Set(taken);
	for (let i = 0; i < 50; i++) {
		const id = random().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8);
		if (id && !used.has(id)) return id;
	}
	return `r${Date.now().toString(36)}`;
}
function defaultRandom(): string {
	return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10);
}

export const newDraft = (taken: Iterable<string>, random?: () => string): Draft => ({
	id: makeId(taken, random),
	label: '',
	icon: ICON_CHOICES[0],
	goal: 8,
	kind: 'interval',
	every: 60,
	from: '09:00',
	to: '18:00',
	times: ['09:00'],
	days: [...ALL_DAYS]
});

export function fromReminder(r: Reminder): Draft {
	const base = { id: r.id, label: r.label, icon: r.icon || DEFAULT_ICON, goal: r.goal, days: [...r.schedule.days] };
	return r.schedule.kind === 'interval'
		? { ...base, kind: 'interval', every: r.schedule.every, from: r.schedule.from, to: r.schedule.to, times: ['09:00'] }
		: { ...base, kind: 'times', every: 60, from: '09:00', to: '18:00', times: [...r.schedule.times] };
}

export function validateDraft(d: Draft): DraftErrors {
	const errors: DraftErrors = {};
	const label = d.label.trim();
	if (label === '' || [...label].length > LABEL_MAX) errors.label = 'label';
	if (d.goal === null || !Number.isInteger(d.goal) || d.goal < 0 || d.goal > GOAL_MAX) errors.goal = 'goal';
	if (d.days.length === 0) errors.days = 'days';
	if (d.kind === 'interval') {
		if (d.every === null || !Number.isInteger(d.every) || d.every < EVERY_MIN || d.every > EVERY_MAX) errors.every = 'every';
		const from = parseHM(d.from);
		const to = parseHM(d.to);
		if (from === null) errors.from = 'time';
		if (to === null) errors.to = 'time';
		if (from !== null && to !== null && to < from) errors.to = 'range';
	} else if (d.times.length === 0 || d.times.length > TIMES_MAX || d.times.some((t) => parseHM(t) === null)) {
		errors.times = 'time';
	}
	return errors;
}

export const hasErrors = (e: DraftErrors): boolean => Object.keys(e).length > 0;

/** The stored shape of a valid draft (callers check `validateDraft` first). */
export function toReminder(d: Draft): Reminder {
	const days = [...new Set(d.days)].sort((a, b) => a - b);
	const schedule: Schedule =
		d.kind === 'interval'
			? { kind: 'interval', every: d.every ?? 60, from: d.from, to: d.to, days }
			: { kind: 'times', times: [...new Set(d.times)].sort(), days };
	return { id: d.id, label: d.label.trim(), icon: d.icon, goal: d.goal ?? 0, schedule };
}

export const toggleDay = (days: readonly number[], day: number): number[] =>
	days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b);

export const canAdd = (items: readonly unknown[]): boolean => items.length < MAX_ITEMS;

/** Moves an entry one step (dir -1 up, 1 down); out-of-range moves return the list unchanged. */
export function moveItem<T>(list: readonly T[], index: number, dir: -1 | 1): T[] {
	const to = index + dir;
	if (index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
	const next = [...list];
	[next[index], next[to]] = [next[to], next[index]];
	return next;
}

// ── raw list ops: the editor changes the stored array by id and leaves entries it cannot parse untouched ──

/** Position of the entry that parses to item `id` (only the first eight entries count, like `parseItems`). */
export const rawIndex = (raw: readonly unknown[], id: string): number => raw.slice(0, MAX_ITEMS).findIndex((v) => parseItem(v)?.id === id);

/**
 * Replaces the entry of `item.id`, or appends it when there is none (a removal elsewhere meanwhile).
 * An append that would push the list past eight drops unparsable entries (oldest first) so the new item is read.
 */
export function upsertRaw(raw: readonly unknown[], item: Reminder): unknown[] {
	const out = [...raw];
	const at = rawIndex(out, item.id);
	if (at >= 0) {
		out[at] = item;
		return out;
	}
	out.push(item);
	while (out.length > MAX_ITEMS) {
		const bad = out.findIndex((v) => parseItem(v) === null);
		if (bad < 0) break;
		out.splice(bad, 1);
	}
	return out;
}

export function removeRaw(raw: readonly unknown[], id: string): unknown[] {
	const at = rawIndex(raw, id);
	return at < 0 ? [...raw] : raw.filter((_, i) => i !== at);
}

/** Swaps an item with its visible neighbour (dir -1 up, 1 down); unparsable entries keep their places. */
export function moveRaw(raw: readonly unknown[], id: string, dir: -1 | 1): unknown[] {
	const visible = parseItems(raw);
	const i = visible.findIndex((v) => v.id === id);
	const j = i + dir;
	if (i < 0 || j < 0 || j >= visible.length) return [...raw];
	const a = rawIndex(raw, visible[i].id);
	const b = rawIndex(raw, visible[j].id);
	const out = [...raw];
	[out[a], out[b]] = [out[b], out[a]];
	return out;
}
