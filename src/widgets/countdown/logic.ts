import type { Repeat } from './settings';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The first minute after the target shows "Time's up" before it turns into "N days ago". */
export const UP_WINDOW_MS = MINUTE;

export interface Wall {
	year: number;
	month: number; // 0-11
	day: number;
	hour: number;
	minute: number;
}

const TARGET_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y: number, m: number) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m];

/** Parses "YYYY-MM-DDTHH:mm" (local wall time); null for anything else, including impossible dates. */
export function parseTarget(raw: unknown): Wall | null {
	if (typeof raw !== 'string') return null;
	const m = TARGET_RE.exec(raw.trim());
	if (!m) return null;
	const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])];
	if (year < 1000) return null;
	if (hour > 23 || minute > 59 || month > 11) return null;
	if (day < 1 || day > daysInMonth(year, month)) return null;
	return { year, month, day, hour, minute };
}

/** Local wall time to Date (the platform resolves DST gaps). */
const at = (w: Wall, dayOffset = 0, year = w.year, day = w.day): Date =>
	new Date(year, w.month, day + dayOffset, w.hour, w.minute, 0, 0);

/**
 * The moment the countdown runs to. Without repeat it is the target itself. Weekly/yearly: the target while it
 * is still ahead, else the first occurrence strictly after `now` (same rule as the backend notifier).
 * Yearly Feb 29 falls on Feb 28 in non-leap years.
 */
export function nextOccurrence(w: Wall, repeat: Repeat, now: Date): Date {
	const first = at(w);
	if (repeat === 'none' || first.getTime() > now.getTime()) return first;
	if (repeat === 'weekly') {
		let k = Math.max(1, Math.floor((now.getTime() - first.getTime()) / (7 * DAY)));
		let d = at(w, 7 * k);
		while (d.getTime() <= now.getTime()) d = at(w, 7 * ++k);
		return d;
	}
	for (let year = Math.max(w.year + 1, now.getFullYear()); ; year++) {
		const day = w.month === 1 && w.day === 29 && !isLeap(year) ? 28 : w.day;
		const d = at(w, 0, year, day);
		if (d.getTime() > now.getTime()) return d;
	}
}

export type CountdownState =
	| { kind: 'unset' }
	| { kind: 'future'; at: Date; ms: number }
	/** Within the first minute after the target. */
	| { kind: 'up'; at: Date; ms: number }
	| { kind: 'past'; at: Date; ms: number };

/** `ms` is the distance to the target, always >= 0 (remaining for future, elapsed for up/past). */
export function resolveCountdown(target: unknown, repeat: unknown, now: Date): CountdownState {
	const w = parseTarget(target);
	if (!w) return { kind: 'unset' };
	const rep: Repeat = repeat === 'weekly' || repeat === 'yearly' ? repeat : 'none';
	// Looking from a minute ago keeps a just-passed occurrence in the `up` state before it counts to the next one.
	const when = nextOccurrence(w, rep, new Date(now.getTime() - UP_WINDOW_MS));
	const diff = when.getTime() - now.getTime();
	if (diff > 0) return { kind: 'future', at: when, ms: diff };
	const ms = Math.max(0, -diff);
	return { kind: ms < UP_WINDOW_MS ? 'up' : 'past', at: when, ms };
}

export type Unit = 'd' | 'h' | 'min' | 's';
export interface UnitValue {
	value: number;
	unit: Unit;
}

/**
 * Two units: days + hours from one day, hours + minutes from one hour, else minutes + seconds. Remaining time
 * rounds up to whole seconds, so a minute-aligned tick right after a boundary still shows the exact minute.
 */
export function breakdown(ms: number): [UnitValue, UnitValue] {
	const total = Math.max(0, Math.ceil(ms / 1000));
	const days = Math.floor(total / 86_400);
	const hours = Math.floor((total % 86_400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (days >= 1)
		return [
			{ value: days, unit: 'd' },
			{ value: hours, unit: 'h' }
		];
	if (total >= 3600)
		return [
			{ value: hours, unit: 'h' },
			{ value: minutes, unit: 'min' }
		];
	return [
		{ value: minutes, unit: 'min' },
		{ value: seconds, unit: 's' }
	];
}

/** "12d 4h" with the given unit labels. */
export const formatBreakdown = (parts: readonly UnitValue[], units: Record<Unit, string>): string =>
	parts.map((p) => `${p.value}${units[p.unit]}`).join(' ');

/**
 * Timer step for the shared tick: 1 s in the last hour before the target, 1 min otherwise, none when there is
 * nothing to update (no date set). Idle CPU matters on an always-on deck.
 */
export function tickIntervalMs(state: CountdownState): 1000 | 60000 | null {
	if (state.kind === 'unset') return null;
	return state.kind === 'future' && state.ms <= HOUR ? 1000 : 60000;
}

/** Relative past time ("3 days ago") with the largest fitting unit. */
export function formatAgo(ms: number, locale: string): string {
	const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
	const minutes = Math.floor(ms / MINUTE);
	if (minutes < 60) return rtf.format(-minutes, 'minute');
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return rtf.format(-hours, 'hour');
	const days = Math.floor(hours / 24);
	if (days < 60) return rtf.format(-days, 'day');
	const months = Math.floor(days / 30.44);
	if (months < 24) return rtf.format(-months, 'month');
	return rtf.format(-Math.floor(days / 365.25), 'year');
}

/** The Done button shows for a one-off countdown that has run out ("Time's up" or "N min ago"); repeating ones never do. */
export const canDismiss = (cd: CountdownState, repeat: unknown): boolean =>
	(cd.kind === 'up' || cd.kind === 'past') && repeat !== 'weekly' && repeat !== 'yearly';
