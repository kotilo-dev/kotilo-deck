import { describe, expect, it } from 'vitest';
import {
	capacity,
	clampCount,
	countText,
	daysKind,
	daysText,
	dayKey,
	fromReminder,
	hasErrors,
	ICON_CHOICES,
	makeId,
	mostRelevant,
	moveItem,
	moveRaw,
	removeRaw,
	upsertRaw,
	rawIndex,
	newDraft,
	nextFire,
	parseHM,
	parseItem,
	parseItems,
	parseSchedule,
	pickRows,
	progress,
	reached,
	rowsPerColumn,
	scheduleSummary,
	slots,
	toggleDay,
	toReminder,
	validateDraft,
	weekdayShort,
	whenText,
	type Reminder,
	type Schedule
} from './logic';
import { ICONS } from '#lib/ui/icons.ts';
import { defaults } from './settings';
import en from '../../i18n/en.json';
import tr from '../../i18n/tr.json';
import manifest from './manifest.json';

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const interval = (every: number, from: string, to: string, days = [1, 2, 3, 4, 5, 6, 7]): Schedule => ({ kind: 'interval', every, from, to, days });
const times = (list: string[], days = [1, 2, 3, 4, 5, 6, 7]): Schedule => ({ kind: 'times', times: list, days });
const item = (id: string, schedule: Schedule, goal = 8): Reminder => ({ id, label: id, icon: 'droplet', goal, schedule });

// 2026-11-29 is a Sunday, 2026-11-30 a Monday.
const SUN = (h = 0, mi = 0, s = 0) => local(2026, 11, 29, h, mi, s);

describe('manifest and defaults', () => {
	it('matches DESIGN §5.15', () => {
		expect(manifest.sizes).toEqual(['2x1', '2x2', '4x2']);
		expect(manifest.defaultSize).toBe('2x2');
		expect(manifest.capabilities).toEqual([]);
		expect(Object.keys(manifest.settings.properties)).toEqual(['title', 'notify', 'items']);
	});
	it('starts with an empty list', () => {
		expect(defaults).toEqual({ title: '', notify: true, items: [] });
	});
	it('every editor icon exists in the icon set', () => {
		for (const ic of ICON_CHOICES) expect(ICONS).toHaveProperty(ic);
		expect(ICONS).toHaveProperty(manifest.icon);
	});
});

describe('i18n', () => {
	const keys = (d: Record<string, unknown>, p = ''): string[] =>
		Object.entries(d).flatMap(([k, v]) => (typeof v === 'object' && v ? keys(v as Record<string, unknown>, `${p}${k}.`) : [`${p}${k}`]));
	it('en and tr carry the same reminders keys', () => {
		expect(keys(tr.widgets.reminders)).toEqual(keys(en.widgets.reminders));
	});
	it('has a name for every icon and an error text for every draft error', () => {
		for (const ic of ICON_CHOICES) expect(en.widgets.reminders.icons).toHaveProperty(ic);
		for (const code of ['label', 'goal', 'every', 'time', 'range', 'days']) expect(en.widgets.reminders.errors).toHaveProperty(code);
	});
});

describe('parseHM', () => {
	it('accepts strict HH:MM only', () => {
		expect(parseHM('09:05')).toBe(545);
		expect(parseHM('00:00')).toBe(0);
		expect(parseHM('23:59')).toBe(1439);
		for (const bad of ['9:05', '24:00', '12:60', '12-30', '', ' ', null, 5, undefined]) expect(parseHM(bad)).toBeNull();
	});
});

describe('parseSchedule / parseItem / parseItems (backend rules)', () => {
	const goodInterval = { kind: 'interval', every: 60, from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] };
	it('accepts an interval and a times schedule', () => {
		expect(parseSchedule(goodInterval)).toEqual(goodInterval);
		expect(parseSchedule({ kind: 'times', times: ['13:00', '09:00', '13:00'], days: [7, 1, 1] })).toEqual({ kind: 'times', times: ['09:00', '13:00'], days: [1, 7] });
	});
	it('rejects what the backend rejects', () => {
		const bad = [
			{ ...goodInterval, every: 14 },
			{ ...goodInterval, every: 241 },
			{ ...goodInterval, every: 60.5 },
			{ ...goodInterval, from: '18:00', to: '09:00' },
			{ ...goodInterval, from: '9:00' },
			{ ...goodInterval, days: [] },
			{ ...goodInterval, days: [0] },
			{ ...goodInterval, days: [8] },
			{ ...goodInterval, days: undefined },
			{ kind: 'times', times: [], days: [1] },
			{ kind: 'times', times: ['01:00', '02:00', '03:00', '04:00', '05:00'], days: [1] },
			{ kind: 'times', times: ['25:00'], days: [1] },
			{ kind: 'nope', days: [1] },
			null,
			'x'
		];
		for (const b of bad) expect(parseSchedule(b)).toBeNull();
	});
	it('equal from and to is one slot, allowed', () => {
		expect(parseSchedule({ ...goodInterval, from: '09:00', to: '09:00' })).not.toBeNull();
	});
	const base = { id: 'abc-1_X', label: ' Water ', icon: 'droplet', goal: 8, schedule: goodInterval };
	it('trims the label, defaults the goal and keeps the icon text', () => {
		expect(parseItem(base)).toMatchObject({ id: 'abc-1_X', label: 'Water', goal: 8, icon: 'droplet' });
		expect(parseItem({ ...base, goal: undefined })?.goal).toBe(0);
		expect(parseItem({ ...base, goal: null })?.goal).toBe(0);
		expect(parseItem({ ...base, icon: undefined })?.icon).toBe('');
	});
	it('rejects bad ids, labels and goals', () => {
		for (const bad of [{ id: '' }, { id: 'a b' }, { id: 'x'.repeat(33) }, { label: '  ' }, { label: 'x'.repeat(41) }, { label: 5 }, { goal: 51 }, { goal: -1 }, { goal: 2.5 }, { goal: '3' }])
			expect(parseItem({ ...base, ...bad })).toBeNull();
		expect(parseItem({ ...base, label: 'x'.repeat(40) })).not.toBeNull();
		expect(parseItem({ ...base, id: 'x'.repeat(32) })).not.toBeNull();
		expect(parseItem({ ...base, goal: 50 })).not.toBeNull();
	});
	it('drops invalid items, keeps the first of a repeated id and reads at most eight', () => {
		const ok = (id: string) => ({ ...base, id });
		expect(parseItems([ok('a'), { nope: 1 }, ok('a'), ok('b')]).map((i) => i.id)).toEqual(['a', 'b']);
		expect(parseItems(Array.from({ length: 12 }, (_, i) => ok(`i${i}`)))).toHaveLength(8);
		expect(parseItems([{ x: 1 }, ok('late')].concat(Array.from({ length: 8 }, (_, i) => ok(`z${i}`))))).toHaveLength(7);
		expect(parseItems(undefined)).toEqual([]);
		expect(parseItems('x')).toEqual([]);
	});
});

describe('slots', () => {
	it('interval: from, from + every, ... up to and including to', () => {
		expect(slots(interval(60, '09:00', '12:00'))).toEqual([540, 600, 660, 720]);
		expect(slots(interval(60, '09:00', '11:59'))).toEqual([540, 600, 660]);
		expect(slots(interval(45, '09:00', '09:00'))).toEqual([540]);
	});
	it('times: sorted and de-duplicated', () => {
		expect(slots(times(['13:00', '09:30', '13:00']))).toEqual([570, 780]);
	});
});

describe('nextFire', () => {
	it('is strictly after now: exactly on a slot moves to the next one', () => {
		const s = interval(60, '09:00', '12:00');
		expect(nextFire(s, SUN(8, 59, 59))?.minutes).toBe(540);
		expect(nextFire(s, SUN(9, 0, 0))?.minutes).toBe(600);
		expect(nextFire(s, SUN(9, 0, 1))?.minutes).toBe(600);
		expect(nextFire(s, SUN(10, 30))?.at).toEqual(SUN(11));
	});
	it('today while a slot is left', () => {
		const n = nextFire(times(['09:00', '14:00']), SUN(10));
		expect(n).toMatchObject({ dayOffset: 0, minutes: 840 });
		expect(n?.at).toEqual(SUN(14));
	});
	it('tomorrow when nothing is left today', () => {
		const n = nextFire(times(['09:00', '14:00']), SUN(15));
		expect(n).toMatchObject({ dayOffset: 1, minutes: 540 });
		expect(n?.at).toEqual(local(2026, 11, 30, 9));
	});
	it('skips unselected days: weekdays only from a Friday evening goes to Monday', () => {
		const weekdays = [1, 2, 3, 4, 5];
		const n = nextFire(times(['09:00'], weekdays), local(2026, 11, 27, 18)); // Friday
		expect(n).toMatchObject({ dayOffset: 3 });
		expect(n?.at).toEqual(local(2026, 11, 30, 9));
		// On a Sunday with weekdays selected the first slot is tomorrow.
		expect(nextFire(times(['09:00'], weekdays), SUN(8))).toMatchObject({ dayOffset: 1 });
		// A selected weekday that is today still counts.
		expect(nextFire(times(['09:00'], [7]), SUN(8))).toMatchObject({ dayOffset: 0 });
	});
	it('one selected weekday: next week when it was today and passed', () => {
		const n = nextFire(times(['09:00'], [7]), SUN(10));
		expect(n).toMatchObject({ dayOffset: 7 });
		expect(n?.at).toEqual(local(2026, 12, 6, 9));
	});
	it('crosses month and year ends', () => {
		const n = nextFire(times(['09:00']), local(2026, 12, 31, 23, 30));
		expect(n?.at).toEqual(local(2027, 1, 1, 9));
	});
	it('has no next fire without slots', () => {
		expect(nextFire({ kind: 'times', times: [], days: [1] }, SUN())).toBeNull();
	});
});

describe('tally helpers', () => {
	it('reached / progress / count text', () => {
		expect(reached(8, 7)).toBe(false);
		expect(reached(1, 1)).toBe(true); // a reached goal blocks the next tap (B8)
		expect(reached(0, 99)).toBe(false); // no goal = no limit
		expect(reached(8, 8)).toBe(true);
		expect(reached(8, 9)).toBe(true);
		expect(reached(0, 100)).toBe(false);
		expect(progress(8, 2)).toBe(0.25);
		expect(progress(8, 20)).toBe(1);
		expect(progress(0, 5)).toBe(0);
		expect(countText(3, 8)).toBe('3/8');
		expect(countText(3, 0)).toBe('3');
		expect(clampCount(-3)).toBe(0);
		expect(clampCount(1500)).toBe(999);
		expect(clampCount(4)).toBe(4);
	});
	it('day key changes at local midnight', () => {
		expect(dayKey(local(2026, 11, 29, 23, 59, 59))).not.toBe(dayKey(local(2026, 11, 30, 0, 0, 0)));
		expect(dayKey(local(2026, 11, 29, 0, 0))).toBe(dayKey(local(2026, 11, 29, 23, 59)));
	});
});

describe('rows per size', () => {
	const a = item('a', times(['09:00']));
	const b = item('b', times(['15:00']));
	const c = item('c', times(['11:00']));
	it('capacity per size', () => {
		expect(capacity('2x1')).toBe(1);
		expect(capacity('2x2')).toBe(4);
		expect(capacity('4x2')).toBe(8);
		expect(capacity('4x4')).toBe(0);
	});
	it('most relevant: soonest next fire among open items', () => {
		expect(mostRelevant([a, b, c], {}, SUN(10))?.id).toBe('c'); // 11:00
		expect(mostRelevant([a, b, c], {}, SUN(12))?.id).toBe('b'); // 15:00
		// c is at its goal: skipped.
		expect(mostRelevant([a, b, c], { c: 8 }, SUN(10))?.id).toBe('b');
	});
	it('most relevant: with nothing open the first item; open items without a next fire fall back to the first open one', () => {
		expect(mostRelevant([a, b], { a: 8, b: 8 }, SUN(10))?.id).toBe('a');
		const never: Reminder = item('n', { kind: 'times', times: [], days: [1] });
		expect(mostRelevant([never, a], { a: 8 }, SUN(10))?.id).toBe('n');
		expect(mostRelevant([], {}, SUN())).toBeNull();
	});
	it('an item without a goal is never done', () => {
		const free = item('f', times(['15:00']), 0);
		expect(mostRelevant([a, free], { f: 99 }, SUN(14))?.id).toBe('f');
	});
	it('picks rows per size and the 2x1 single one', () => {
		const many = Array.from({ length: 8 }, (_, i) => item(`i${i}`, times(['09:00'])));
		expect(pickRows(many, {}, SUN(), '2x2')).toHaveLength(4);
		expect(pickRows(many, {}, SUN(), '4x2')).toHaveLength(8);
		expect(pickRows(many.slice(0, 3), {}, SUN(), '4x2')).toHaveLength(3);
		expect(pickRows(many, {}, SUN(10), '2x1')).toHaveLength(1);
		expect(pickRows([], {}, SUN(), '2x1')).toEqual([]);
		expect(pickRows(many, {}, SUN(), '2x2').map((i) => i.id)).toEqual(['i0', 'i1', 'i2', 'i3']);
	});
	it('rows per column: 2x2 stacks, 4x2 splits in two', () => {
		expect(rowsPerColumn(4, '2x2')).toBe(4);
		expect(rowsPerColumn(8, '4x2')).toBe(4);
		expect(rowsPerColumn(5, '4x2')).toBe(3);
		expect(rowsPerColumn(1, '4x2')).toBe(1);
		expect(rowsPerColumn(1, '2x1')).toBe(1);
	});
});

describe('formatting', () => {
	// A translator that shows its key and params, so the test does not depend on the dictionary.
	const tr_ = (key: string, p: Record<string, string | number> = {}) => `${key.replace('widgets.reminders.', '')}${Object.keys(p).length ? JSON.stringify(p) : ''}`;
	// ICU versions differ on a leading zero (9:00 / 09:00); compare without it.
	const norm = (v: string) => v.replace(/(^|D)0(d:dd)/g, '$1$2');
	it('weekday names follow the locale', () => {
		expect(weekdayShort(1, 'en-US')).toBe('Mon');
		expect(weekdayShort(7, 'en-US')).toBe('Sun');
		expect(weekdayShort(1, 'tr')).toBe('Pzt');
	});
	it('when text: today time, tomorrow, later weekday', () => {
		const s = times(['09:00']);
		expect(norm(whenText(nextFire(s, SUN(8))!, 'en-GB', tr_))).toBe('9:00');
		expect(norm(whenText(nextFire(s, SUN(10))!, 'en-GB', tr_))).toBe('tomorrow{"time":"9:00"}');
		expect(norm(whenText(nextFire(times(['09:00'], [3]), SUN(10))!, 'en-GB', tr_))).toBe('Wed 9:00');
	});
	it('days kind and text', () => {
		expect(daysKind([1, 2, 3, 4, 5, 6, 7])).toBe('all');
		expect(daysKind([5, 4, 3, 2, 1])).toBe('weekdays');
		expect(daysKind([7, 6])).toBe('weekend');
		expect(daysKind([1, 3])).toBe('custom');
		expect(daysText([1, 2, 3, 4, 5], 'en-US', tr_)).toBe('daysSummary.weekdays');
		expect(daysText([1, 3, 5], 'en-US', tr_)).toBe('Mon, Wed, Fri');
	});
	it('schedule summary', () => {
		expect(norm(scheduleSummary(interval(60, '09:00', '18:00', [1, 2, 3, 4, 5]), 'en-GB', tr_))).toBe('everyMin{"n":60} · 9:00–18:00 · daysSummary.weekdays');
		expect(norm(scheduleSummary(times(['09:00', '13:00']), 'en-GB', tr_))).toBe('9:00, 13:00 · daysSummary.all');
	});
	it('the real strings read naturally', () => {
		const real = (dict: typeof en) => (key: string, p: Record<string, string | number> = {}) => {
			let node: unknown = dict;
			for (const part of key.split('.')) node = (node as Record<string, unknown>)[part];
			return String(node).replace(/\{(\w+)\}/g, (_, k) => String(p[k]));
		};
		expect(norm(scheduleSummary(interval(60, '09:00', '18:00', [1, 2, 3, 4, 5]), 'en-GB', real(en)))).toBe('Every 60 min · 9:00–18:00 · Mon–Fri');
		expect(norm(scheduleSummary(interval(60, '09:00', '18:00', [1, 2, 3, 4, 5]), 'tr', real(tr as typeof en)))).toBe('Her 60 dk · 9:00–18:00 · Hafta içi');
		expect(norm(scheduleSummary(times(['09:00', '13:00']), 'tr', real(tr as typeof en)))).toBe('9:00, 13:00 · Her gün');
		expect(norm(whenText(nextFire(times(['09:00']), SUN(10))!, 'tr', real(tr as typeof en)))).toBe('yarın 9:00');
	});
});

describe('editor drafts', () => {
	const fixed = () => 'abcd1234-ffff';
	it('a new draft is a valid-but-unnamed interval item', () => {
		const d = newDraft(['x'], fixed);
		expect(d.id).toBe('abcd1234');
		expect(d).toMatchObject({ kind: 'interval', every: 60, goal: 8, days: [1, 2, 3, 4, 5, 6, 7] });
		expect(validateDraft(d)).toEqual({ label: 'label' });
		expect(validateDraft({ ...d, label: 'Water' })).toEqual({});
	});
	it('ids stay unique and inside the backend alphabet', () => {
		let n = 0;
		const seq = () => ['dup', 'dup', 'fresh!!'][n++] ?? 'z';
		expect(makeId(['dup'], seq)).toBe('fresh');
		expect(/^[A-Za-z0-9_-]{1,32}$/.test(makeId([]))).toBe(true);
	});
	it('validates like the backend', () => {
		const ok = { ...newDraft([]), label: 'Water' };
		expect(validateDraft({ ...ok, label: '   ' }).label).toBe('label');
		expect(validateDraft({ ...ok, label: 'x'.repeat(41) }).label).toBe('label');
		expect(validateDraft({ ...ok, label: 'x'.repeat(40) })).toEqual({});
		expect(validateDraft({ ...ok, goal: null }).goal).toBe('goal');
		expect(validateDraft({ ...ok, goal: 51 }).goal).toBe('goal');
		expect(validateDraft({ ...ok, goal: -1 }).goal).toBe('goal');
		expect(validateDraft({ ...ok, goal: 0 })).toEqual({});
		expect(validateDraft({ ...ok, every: 10 }).every).toBe('every');
		expect(validateDraft({ ...ok, every: 250 }).every).toBe('every');
		expect(validateDraft({ ...ok, every: 15 })).toEqual({});
		expect(validateDraft({ ...ok, every: 240 })).toEqual({});
		expect(validateDraft({ ...ok, from: '' }).from).toBe('time');
		expect(validateDraft({ ...ok, from: '18:00', to: '09:00' }).to).toBe('range');
		expect(validateDraft({ ...ok, from: '09:00', to: '09:00' })).toEqual({});
		expect(validateDraft({ ...ok, days: [] }).days).toBe('days');
		const t4 = { ...ok, kind: 'times' as const };
		expect(validateDraft({ ...t4, times: [] }).times).toBe('time');
		expect(validateDraft({ ...t4, times: ['09:00', ''] }).times).toBe('time');
		expect(validateDraft({ ...t4, times: ['01:00', '02:00', '03:00', '04:00', '05:00'] }).times).toBe('time');
		expect(validateDraft({ ...t4, times: ['01:00', '02:00', '03:00', '04:00'] })).toEqual({});
		// Interval-only fields do not matter for a times schedule, and vice versa.
		expect(validateDraft({ ...t4, times: ['09:00'], every: null, from: '' })).toEqual({});
		expect(hasErrors({})).toBe(false);
		expect(hasErrors({ days: 'days' })).toBe(true);
	});
	it('what a valid draft becomes passes the backend rules', () => {
		const d = { ...newDraft([]), label: '  Water ', days: [5, 1, 3] };
		const r = toReminder(d);
		expect(r).toMatchObject({ label: 'Water', goal: 8, schedule: { kind: 'interval', every: 60, days: [1, 3, 5] } });
		expect(parseItem(r)).toEqual(r);
		const t = toReminder({ ...d, kind: 'times', times: ['13:00', '09:00', '13:00'] });
		expect(t.schedule).toEqual({ kind: 'times', times: ['09:00', '13:00'], days: [1, 3, 5] });
		expect(parseItem(t)).toEqual(t);
		// Only the active schedule's fields are stored.
		expect(Object.keys(t.schedule).sort()).toEqual(['days', 'kind', 'times']);
		expect(Object.keys(r.schedule).sort()).toEqual(['days', 'every', 'from', 'kind', 'to']);
	});
	it('round-trips through the form', () => {
		const a = item('a', interval(30, '08:00', '20:00', [1, 3]));
		const b = item('b', times(['07:30', '21:00'], [6, 7]), 0);
		expect(toReminder(fromReminder(a))).toEqual({ ...a, icon: 'droplet' });
		expect(toReminder(fromReminder(b))).toEqual(b);
		expect(fromReminder({ ...a, icon: '' }).icon).toBe('bell');
	});
	it('toggles days and keeps them sorted', () => {
		expect(toggleDay([1, 3], 2)).toEqual([1, 2, 3]);
		expect(toggleDay([1, 2, 3], 2)).toEqual([1, 3]);
		expect(toggleDay([], 7)).toEqual([7]);
	});
	it('moves items one step and ignores out-of-range moves', () => {
		expect(moveItem(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
		expect(moveItem(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
		expect(moveItem(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
		expect(moveItem(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
	});
});

describe('raw list ops (entries the editor cannot parse stay untouched)', () => {
	const good = (id: string) => ({ id, label: id, icon: 'bell', goal: 1, schedule: times(['09:00']) });
	const junk = { nonsense: true };
	it('replaces by id and keeps junk in place', () => {
		const raw = [junk, good('a'), good('b')];
		const out = upsertRaw(raw, { ...good('b'), label: 'B2' });
		expect(out[0]).toBe(junk);
		expect(out[2]).toMatchObject({ label: 'B2' });
		expect(raw[2]).toMatchObject({ label: 'b' });
	});
	it('appends when the id disappeared meanwhile', () => {
		const out = upsertRaw([good('a')], good('gone'));
		expect(parseItems(out).map((i) => i.id)).toEqual(['a', 'gone']);
	});
	it('an append past eight drops junk first so the new item is read', () => {
		const raw = [junk, ...Array.from({ length: 7 }, (_, i) => good(`i${i}`))];
		const out = upsertRaw(raw, good('new'));
		expect(out).toHaveLength(8);
		expect(out).not.toContain(junk);
		expect(parseItems(out).map((i) => i.id)).toContain('new');
	});
	it('removes by id only', () => {
		const raw = [junk, good('a'), good('b')];
		expect(removeRaw(raw, 'a')).toEqual([junk, good('b')]);
		expect(removeRaw(raw, 'zzz')).toEqual(raw);
	});
	it('moves past a junk entry without disturbing it', () => {
		const raw = [good('a'), junk, good('b')];
		expect(moveRaw(raw, 'b', -1)).toEqual([good('b'), junk, good('a')]);
		expect(moveRaw(raw, 'a', -1)).toEqual(raw);
		expect(rawIndex(raw, 'b')).toBe(2);
	});
});

describe('dayKey format', () => {
	it('is zero-padded like the backend date key', () => {
		expect(dayKey(local(2026, 3, 5))).toBe('2026-03-05');
	});
});
