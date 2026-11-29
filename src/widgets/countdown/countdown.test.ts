import { describe, expect, it } from 'vitest';
import { breakdown, canDismiss, formatAgo, formatBreakdown, nextOccurrence, parseTarget, resolveCountdown, tickIntervalMs } from './logic';

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const w = (s: string) => parseTarget(s)!;
const units = { d: 'd', h: 'h', min: 'min', s: 's' };

describe('parseTarget', () => {
	it('accepts local wall time', () => {
		expect(parseTarget('2026-12-31T23:59')).toEqual({ year: 2026, month: 11, day: 31, hour: 23, minute: 59 });
	});
	it('rejects empty, malformed and impossible values', () => {
		for (const bad of ['', 'x', '2026-12-31', '2026-13-01T10:00', '2026-02-30T10:00', '2026-01-01T24:00', '2026-01-01T10:60', null, 5, undefined])
			expect(parseTarget(bad)).toBeNull();
		expect(parseTarget('2027-02-29T10:00')).toBeNull();
		expect(parseTarget('2028-02-29T10:00')).not.toBeNull();
		expect(parseTarget('0026-05-05T10:00')).toBeNull();
		expect(parseTarget('0999-05-05T10:00')).toBeNull();
		expect(parseTarget('1000-05-05T10:00')).not.toBeNull();
	});
});

describe('nextOccurrence', () => {
	it('none: the target itself, past or not', () => {
		expect(nextOccurrence(w('2020-01-01T08:00'), 'none', local(2026, 11, 29))).toEqual(local(2020, 1, 1, 8));
	});
	it('repeat keeps a future target as is', () => {
		expect(nextOccurrence(w('2027-03-01T08:00'), 'weekly', local(2026, 11, 29))).toEqual(local(2027, 3, 1, 8));
		expect(nextOccurrence(w('2027-03-01T08:00'), 'yearly', local(2026, 11, 29))).toEqual(local(2027, 3, 1, 8));
	});
	it('weekly: next same weekday and time strictly after now', () => {
		// Mon 2026-11-02 09:00; now Sun 29 Nov -> Mon 30 Nov.
		expect(nextOccurrence(w('2026-11-02T09:00'), 'weekly', local(2026, 11, 29, 12))).toEqual(local(2026, 11, 30, 9));
		// Exactly on an occurrence is not "after now".
		expect(nextOccurrence(w('2026-11-02T09:00'), 'weekly', local(2026, 11, 30, 9))).toEqual(local(2026, 12, 7, 9));
		expect(nextOccurrence(w('2026-11-02T09:00'), 'weekly', local(2026, 11, 30, 8, 59, 59))).toEqual(local(2026, 11, 30, 9));
	});
	it('weekly keeps the wall time across DST changes', () => {
		const next = nextOccurrence(w('2026-03-01T09:00'), 'weekly', local(2026, 4, 2));
		expect(next.getHours()).toBe(9);
		expect(next.getDay()).toBe(local(2026, 3, 1).getDay());
	});
	it('yearly: this year if still ahead, else next year', () => {
		expect(nextOccurrence(w('2020-12-25T10:00'), 'yearly', local(2026, 11, 29))).toEqual(local(2026, 12, 25, 10));
		expect(nextOccurrence(w('2020-03-15T10:00'), 'yearly', local(2026, 11, 29))).toEqual(local(2027, 3, 15, 10));
		expect(nextOccurrence(w('2020-03-15T10:00'), 'yearly', local(2026, 3, 15, 10))).toEqual(local(2027, 3, 15, 10));
	});
	it('yearly Feb 29 falls on Feb 28 in non-leap years and Feb 29 in leap years', () => {
		expect(nextOccurrence(w('2024-02-29T10:00'), 'yearly', local(2026, 11, 29))).toEqual(local(2027, 2, 28, 10));
		expect(nextOccurrence(w('2024-02-29T10:00'), 'yearly', local(2027, 3, 1))).toEqual(local(2028, 2, 29, 10));
		expect(nextOccurrence(w('2024-02-29T10:00'), 'yearly', local(2026, 1, 1))).toEqual(local(2026, 2, 28, 10));
		expect(nextOccurrence(w('2024-02-29T10:00'), 'yearly', local(2028, 2, 28, 11))).toEqual(local(2028, 2, 29, 10));
	});
});

describe('resolveCountdown', () => {
	const now = local(2026, 11, 29, 12, 0, 0);
	it('is unset for empty or invalid targets', () => {
		expect(resolveCountdown('', 'none', now).kind).toBe('unset');
		expect(resolveCountdown('garbage', 'weekly', now).kind).toBe('unset');
		expect(resolveCountdown(undefined, undefined, now).kind).toBe('unset');
	});
	it('future with the remaining ms', () => {
		expect(resolveCountdown('2026-11-29T14:00', 'none', now)).toMatchObject({ kind: 'future', ms: 2 * 3600_000 });
	});
	it('up for the first minute, then past', () => {
		expect(resolveCountdown('2026-11-29T12:00', 'none', now)).toMatchObject({ kind: 'up', ms: 0 });
		expect(resolveCountdown('2026-11-29T11:59', 'none', now).kind).toBe('past');
		expect(resolveCountdown('2026-11-29T11:59', 'none', local(2026, 11, 29, 11, 59, 59)).kind).toBe('up');
		expect(resolveCountdown('2026-11-26T12:00', 'none', now)).toMatchObject({ kind: 'past', ms: 3 * 86_400_000 });
	});
	it('repeat shows "up" right after an occurrence, then counts to the next', () => {
		const t = '2026-11-02T09:00'; // a Monday
		expect(resolveCountdown(t, 'weekly', local(2026, 11, 30, 9, 0, 10))).toMatchObject({ kind: 'up', ms: 10_000 });
		expect(resolveCountdown(t, 'weekly', local(2026, 11, 30, 9, 1, 1)).kind).toBe('future');
		expect(resolveCountdown('2020-03-15T10:00', 'yearly', local(2026, 3, 15, 10, 0, 10)).kind).toBe('up');
		expect(resolveCountdown('2020-03-15T10:00', 'yearly', local(2026, 3, 15, 10, 1, 1)).kind).toBe('future');
	});
	it('repeat never goes past', () => {
		expect(resolveCountdown('2026-11-26T12:00', 'weekly', now).kind).toBe('future');
		expect(resolveCountdown('2020-01-01T00:00', 'yearly', now).kind).toBe('future');
		expect(resolveCountdown('2020-01-01T00:00', 'bogus', now).kind).toBe('past');
	});
});

describe('breakdown', () => {
	const f = (ms: number) => formatBreakdown(breakdown(ms), units);
	it('days + hours from one day', () => {
		expect(f(12 * 86_400_000 + 4 * 3600_000 + 59 * 60_000)).toBe('12d 4h');
		expect(f(86_400_000)).toBe('1d 0h');
	});
	it('hours + minutes from one hour', () => {
		expect(f(86_400_000 - 1000)).toBe('23h 59min');
		expect(f(3600_000)).toBe('1h 0min');
	});
	it('minutes + seconds in the last hour', () => {
		expect(f(3600_000 - 1000)).toBe('59min 59s');
		expect(f(61_000)).toBe('1min 1s');
		expect(f(500)).toBe('0min 1s');
		expect(f(0)).toBe('0min 0s');
	});
	it('rounds a just-after-boundary tick up, so minute ticks show whole minutes', () => {
		expect(f(2 * 3600_000 - 5)).toBe('2h 0min');
	});
	it('uses the given unit labels', () => {
		expect(formatBreakdown(breakdown(3 * 86_400_000), { d: 'g', h: 'sa', min: 'dk', s: 'sn' })).toBe('3g 0sa');
	});
});

describe('tickIntervalMs', () => {
	const now = local(2026, 11, 29, 12);
	const s = (t: string) => resolveCountdown(t, 'none', now);
	it('none when nothing is set', () => expect(tickIntervalMs(s(''))).toBeNull());
	it('per minute until the last hour', () => {
		expect(tickIntervalMs(s('2026-11-29T14:00'))).toBe(60000);
		expect(tickIntervalMs(s('2026-11-29T13:01'))).toBe(60000);
	});
	it('per second in the last hour', () => {
		expect(tickIntervalMs(s('2026-11-29T13:00'))).toBe(1000);
		expect(tickIntervalMs(s('2026-11-29T12:05'))).toBe(1000);
	});
	it('per minute once it is over', () => {
		expect(tickIntervalMs(s('2026-11-29T12:00'))).toBe(60000);
		expect(tickIntervalMs(s('2026-11-20T12:00'))).toBe(60000);
	});
});

describe('formatAgo', () => {
	it('picks the largest fitting unit', () => {
		expect(formatAgo(5 * 60_000, 'en')).toBe('5 minutes ago');
		expect(formatAgo(3 * 3600_000, 'en')).toBe('3 hours ago');
		expect(formatAgo(3 * 86_400_000, 'en')).toBe('3 days ago');
		expect(formatAgo(90 * 86_400_000, 'en')).toBe('2 months ago');
		expect(formatAgo(800 * 86_400_000, 'en')).toBe('2 years ago');
	});
	it('localises', () => {
		expect(formatAgo(3 * 86_400_000, 'tr')).toBe('3 gün önce');
	});
});

describe('canDismiss', () => {
	const target = '2026-06-10T12:00';
	const at = (min: number) => local(2026, 6, 10, 12, min);
	it('shows for a one-off countdown that is up or past', () => {
		expect(canDismiss(resolveCountdown(target, 'none', at(0)), 'none')).toBe(true);
		expect(canDismiss(resolveCountdown(target, 'none', at(30)), 'none')).toBe(true);
		expect(canDismiss(resolveCountdown(target, undefined, at(30)), undefined)).toBe(true);
	});
	it('hides while counting down and when unset', () => {
		expect(canDismiss(resolveCountdown(target, 'none', at(-5)), 'none')).toBe(false);
		expect(canDismiss(resolveCountdown('', 'none', at(0)), 'none')).toBe(false);
	});
	it('never shows for repeating countdowns', () => {
		for (const rep of ['weekly', 'yearly'] as const) {
			expect(canDismiss(resolveCountdown(target, rep, at(0)), rep)).toBe(false);
			expect(canDismiss(resolveCountdown(target, rep, at(30)), rep)).toBe(false);
		}
	});
});
