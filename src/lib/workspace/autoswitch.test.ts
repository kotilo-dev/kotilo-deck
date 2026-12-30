import { describe, expect, it } from 'vitest';
import type { AutoSwitchRule, CalendarEvent, PomodoroState } from '#lib/ipc/index.ts';
import {
	AutoSwitcher,
	calendarCrossings,
	DEFER_MAX_MS,
	needsCalendar,
	parseAt,
	pickLatest,
	pomodoroStarted,
	ruleId,
	timeCrossings,
	type AutoSwitchDeps
} from './autoswitch';

/** Local time, so the tests don't depend on the machine's zone. 2026-11-02 is a Monday. */
const at = (day: number, h: number, m = 0, s = 0) => new Date(2026, 10, day, h, m, s).getTime();
const MON = 2;
/** getDay() of Monday. */
const MONDAY = 1;

const timeRule = (id: string, time: string, workspace: string, days: number[] = [], enabled = true): AutoSwitchRule => ({
	id,
	enabled,
	trigger: { type: 'time', at: time, days },
	workspace
});

const pomo = (phase: PomodoroState['phase'], running: boolean): PomodoroState => ({
	phase,
	running,
	endsAt: running ? 1 : null,
	remaining: 60,
	duration: 1500,
	session: 1,
	sessionsPerCycle: 4,
	taskId: null
});

const event = (id: string, start: number, end: number, feedId = 'work', allDay = false): CalendarEvent => ({
	id,
	feedId,
	title: id,
	start,
	end,
	allDay,
	location: null
});

function harness(rules: AutoSwitchRule[], opts: { workspaces?: string[]; active?: string; last?: number | null } = {}) {
	const workspaces = opts.workspaces ?? ['focus', 'ops', 'agents', 'evening'];
	const state = {
		active: opts.active ?? 'ops',
		stored: opts.last ?? null,
		switches: [] as string[],
		idleSwitches: [] as string[],
		restores: [] as string[],
		settles: 0,
		remembered: [] as string[],
		editing: false,
		now: 0
	};
	const deps: AutoSwitchDeps = {
		rules: () => rules,
		hasWorkspace: (id) => workspaces.includes(id),
		activeId: () => state.active,
		switchTo: (id) => {
			state.active = id;
			state.switches.push(id);
		},
		idleSwitchTo: (id) => {
			state.active = id;
			state.idleSwitches.push(id);
		},
		idleRestoreTo: (id) => {
			state.active = id;
			state.restores.push(id);
		},
		idleRememberReturn: (id) => state.remembered.push(id),
		idleSettle: () => void state.settles++,
		loadLast: () => state.stored,
		saveLast: (ms) => (state.stored = ms),
		hasAgents: (id) => id === 'agents',
		held: () => state.editing,
		now: () => state.now
	};
	return { sw: new AutoSwitcher(deps), state };
}

describe('time crossings', () => {
	it('parses HH:MM', () => {
		expect(parseAt('09:05')).toBe(545);
		expect(parseAt('9:05')).toBe(545);
		expect(parseAt('24:00')).toBeNull();
		expect(parseAt('nope')).toBeNull();
	});

	it('fires when the clock crosses `at` on a listed weekday only', () => {
		const rules = [timeRule('a', '09:00', 'focus', [MONDAY])];
		expect(timeCrossings(rules, at(MON, 8, 59), at(MON, 9, 0, 0) + 5)).toHaveLength(1);
		expect(timeCrossings(rules, at(MON, 9, 0) + 5, at(MON, 9, 1) + 5)).toHaveLength(0);
		// Tuesday is not listed.
		expect(timeCrossings(rules, at(3, 8, 59), at(3, 9, 1))).toHaveLength(0);
		// Empty days = every day.
		expect(timeCrossings([timeRule('b', '09:00', 'focus')], at(3, 8, 59), at(3, 9, 1))).toHaveLength(1);
	});

	it('ignores disabled and malformed rules', () => {
		const rules = [timeRule('a', '09:00', 'focus', [], false), timeRule('b', '9am', 'focus')];
		expect(timeCrossings(rules, at(MON, 8), at(MON, 10))).toEqual([]);
	});

	it('lists every crossing across midnight within the catch-up window', () => {
		const rules = [timeRule('a', '23:30', 'evening'), timeRule('b', '07:00', 'focus')];
		const out = timeCrossings(rules, at(MON, 23), at(MON + 1, 8));
		expect(out.map((f) => f.rule.id).sort()).toEqual(['a', 'b']);
	});

	it('picks the latest crossing, ties go to the first rule', () => {
		const a = timeRule('a', '09:00', 'focus');
		const b = timeRule('b', '10:00', 'ops');
		const c = timeRule('c', '10:00', 'agents');
		const rules = [a, c, b];
		expect(pickLatest(timeCrossings(rules, at(MON, 8), at(MON, 11)), rules)?.rule.id).toBe('c');
		expect(pickLatest([], rules)).toBeNull();
	});
});

describe('calendar crossings', () => {
	const rule: AutoSwitchRule = { id: 'c', enabled: true, trigger: { type: 'calendar-start', feedId: null }, workspace: 'agents' };
	const onlyHome: AutoSwitchRule = { ...rule, id: 'h', trigger: { type: 'calendar-start', feedId: 'home' } };

	it('fires for a timed event starting in the window, filtered by feed', () => {
		const evs = [event('standup', at(MON, 10), at(MON, 10, 15))];
		expect(calendarCrossings([rule], evs, at(MON, 9, 59), at(MON, 10) + 5)).toHaveLength(1);
		expect(calendarCrossings([onlyHome], evs, at(MON, 9, 59), at(MON, 10) + 5)).toHaveLength(0);
		expect(calendarCrossings([onlyHome], [event('x', at(MON, 10), at(MON, 11), 'home')], at(MON, 9, 59), at(MON, 10, 1))).toHaveLength(1);
	});

	it('skips all-day events and events that already ended', () => {
		const evs = [event('holiday', at(MON, 0), at(MON + 1, 0), 'work', true), event('short', at(MON, 10), at(MON, 10, 5))];
		expect(calendarCrossings([rule], evs, at(MON - 1, 23), at(MON, 10, 30))).toEqual([]);
	});

	it('needsCalendar only for enabled calendar rules', () => {
		expect(needsCalendar([rule])).toBe(true);
		expect(needsCalendar([{ ...rule, enabled: false }, timeRule('t', '09:00', 'focus')])).toBe(false);
	});
});

const idleRule = (id: string, minutes: number, workspace: string, restore = true, enabled = true): AutoSwitchRule => ({
	id,
	enabled,
	trigger: { type: 'idle', minutes, restore },
	workspace
});
const MIN = 60;

describe('approval trigger', () => {
	const rule = (restore = true): AutoSwitchRule => ({ id: 'ap', enabled: true, trigger: { type: 'approval-pending', restore }, workspace: 'agents' });

	it('switches on 0 → 1 and returns at 0', () => {
		const { sw, state } = harness([rule()]);
		sw.approvalsWaiting(0);
		sw.approvalsWaiting(1);
		sw.approvalsWaiting(3);
		expect(state.switches).toEqual(['agents']);
		sw.approvalsWaiting(1);
		sw.approvalsWaiting(0);
		expect(state.switches).toEqual(['agents', 'ops']);
	});

	it('only seeds from the first count', () => {
		const { sw, state } = harness([rule()]);
		sw.approvalsWaiting(2);
		sw.approvalsWaiting(3);
		expect(state.switches).toEqual([]);
	});

	it('stays put where an Agents card is on screen, without restore, and after a manual switch', () => {
		const there = harness([{ ...rule(), workspace: 'ops' }], { active: 'agents' });
		there.sw.approvalsWaiting(0);
		there.sw.approvalsWaiting(1);
		expect(there.state.switches).toEqual([]);
		const stay = harness([rule(false)]);
		stay.sw.approvalsWaiting(0);
		stay.sw.approvalsWaiting(1);
		stay.sw.approvalsWaiting(0);
		expect(stay.state.active).toBe('agents');
		const manual = harness([rule()]);
		manual.sw.approvalsWaiting(0);
		manual.sw.approvalsWaiting(1);
		manual.state.active = 'focus';
		manual.sw.approvalsWaiting(0);
		expect(manual.state.active).toBe('focus');
	});

	it('waits while held, and drops the switch when the approval is gone by then', () => {
		const { sw, state } = harness([rule()]);
		sw.approvalsWaiting(0);
		state.editing = true;
		sw.approvalsWaiting(1);
		sw.approvalsWaiting(0);
		state.editing = false;
		sw.resume(0);
		expect(state.switches).toEqual([]);
		sw.approvalsWaiting(1);
		expect(state.active).toBe('agents');
		state.editing = true;
		sw.approvalsWaiting(0);
		expect(state.active).toBe('agents');
		state.editing = false;
		sw.resume(0);
		expect(state.active).toBe('ops');
	});

	it('is not lost when another rule takes the deferred slot', () => {
		const { sw, state } = harness([rule(), { id: 'p', enabled: true, trigger: { type: 'pomodoro-start' }, workspace: 'focus' }]);
		sw.approvalsWaiting(0);
		sw.seedPomodoro(pomo('idle', false));
		state.editing = true;
		sw.approvalsWaiting(1);
		sw.pomodoroState(pomo('focus', true));
		state.editing = false;
		sw.resume(0);
		expect(state.switches).toEqual(['focus', 'agents']);
		sw.approvalsWaiting(0);
		expect(state.active).toBe('focus');
	});

	it('is not lost when the hold outlasts the deferral, and does not repeat after a manual switch', () => {
		const { sw, state } = harness([rule()]);
		sw.approvalsWaiting(0);
		state.editing = true;
		sw.approvalsWaiting(1);
		state.editing = false;
		sw.resume(DEFER_MAX_MS + 1);
		expect(state.active).toBe('agents');
		state.active = 'focus';
		sw.workspaceShown('focus');
		sw.resume(DEFER_MAX_MS + 2);
		expect(state.active).toBe('focus');
		// Back on the target by hand: nothing to return to.
		state.active = 'agents';
		sw.workspaceShown('agents');
		sw.approvalsWaiting(0);
		expect(state.active).toBe('agents');
	});

	it('another rule for the same workspace cancels the return', () => {
		const { sw, state } = harness([rule(), { id: 'p', enabled: true, trigger: { type: 'pomodoro-start' }, workspace: 'agents' }]);
		sw.approvalsWaiting(0);
		sw.approvalsWaiting(1);
		sw.seedPomodoro(pomo('idle', false));
		sw.pomodoroState(pomo('focus', true));
		sw.approvalsWaiting(0);
		expect(state.active).toBe('agents');
	});

	it('while idle-switched it changes only the workspace to return to', () => {
		const { sw, state } = harness([rule(), idleRule('i', 5, 'evening')]);
		sw.approvalsWaiting(0);
		sw.idleState(5 * MIN);
		sw.approvalsWaiting(1);
		expect(state.active).toBe('evening');
		expect(state.remembered).toEqual(['agents']);
		sw.approvalsWaiting(0);
		expect(state.remembered).toEqual(['agents', 'ops']);
		sw.idleState(null);
		expect(state.active).toBe('ops');
	});
});

describe('idle trigger', () => {
	it('switches at the level a rule reaches, without a toast-style switchTo, and returns on activity', () => {
		const { sw, state } = harness([idleRule('i', 10, 'evening')], { active: 'ops' });
		sw.idleState(null);
		expect(state.idleSwitches).toEqual([]);
		sw.idleState(10 * MIN);
		expect(state.idleSwitches).toEqual(['evening']);
		expect(state.switches).toEqual([]);
		sw.idleState(null);
		expect(state.restores).toEqual(['ops']);
		expect(state.active).toBe('ops');
	});

	it('does not switch below the threshold', () => {
		const { sw, state } = harness([idleRule('i', 10, 'evening')]);
		sw.idleState(9 * MIN);
		expect(state.idleSwitches).toEqual([]);
		sw.idleState(null);
		expect(state.restores).toEqual([]);
	});

	it('stays put on return when restore is off', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening', false)]);
		sw.idleState(5 * MIN);
		sw.idleState(null);
		expect(state.restores).toEqual([]);
		expect(state.active).toBe('evening');
		// Forgotten: a later wake does nothing either.
		sw.idleState(null);
		expect(state.restores).toEqual([]);
	});

	it('escalates to the rule with the largest reached minutes and keeps the first returnTo', () => {
		const rules = [idleRule('night', 30, 'agents'), idleRule('calm', 5, 'evening')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(5 * MIN);
		expect(state.idleSwitches).toEqual(['evening']);
		sw.idleState(30 * MIN);
		expect(state.idleSwitches).toEqual(['evening', 'agents']);
		sw.idleState(null);
		expect(state.restores).toEqual(['ops']); // not 'evening'
	});

	it('goes straight to the deepest rule when the first level reported is already high', () => {
		const rules = [idleRule('calm', 5, 'evening'), idleRule('night', 30, 'agents')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(40 * MIN);
		expect(state.idleSwitches).toEqual(['agents']);
	});

	it('restores when any involved rule asked for it, even if the deepest did not', () => {
		const rules = [idleRule('calm', 5, 'evening', true), idleRule('night', 30, 'agents', false)];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(5 * MIN);
		sw.idleState(30 * MIN);
		sw.idleState(null);
		expect(state.restores).toEqual(['ops']);
	});

	it('breaks ties by list order', () => {
		const rules = [idleRule('a', 10, 'evening'), idleRule('b', 10, 'agents')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(10 * MIN);
		expect(state.idleSwitches).toEqual(['evening']);
	});

	it('ignores disabled rules and rules whose workspace is gone', () => {
		const rules = [idleRule('off', 5, 'evening', true, false), idleRule('gone', 5, 'deleted'), idleRule('ok', 20, 'agents')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(10 * MIN);
		expect(state.idleSwitches).toEqual([]);
		sw.idleState(20 * MIN);
		expect(state.idleSwitches).toEqual(['agents']);
	});

	it('does not remember or restore when already on the idle workspace', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening')], { active: 'evening' });
		sw.idleState(5 * MIN);
		sw.idleState(null);
		expect(state.idleSwitches).toEqual([]);
		expect(state.restores).toEqual([]);
	});

	it('a manual switch while idle-switched wins: no restore', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening')], { active: 'ops' });
		sw.idleState(5 * MIN);
		state.active = 'focus'; // the user picked a workspace
		sw.idleState(null);
		expect(state.restores).toEqual([]);
		expect(state.active).toBe('focus');
		// returnTo was cleared: the next idle period captures the new workspace.
		sw.idleState(5 * MIN);
		sw.idleState(null);
		expect(state.restores).toEqual(['focus']);
	});

	it('does not yank the user with a stale escalation after a manual switch', () => {
		const rules = [idleRule('calm', 5, 'evening'), idleRule('night', 30, 'agents')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.idleState(5 * MIN);
		state.active = 'focus';
		sw.idleState(30 * MIN);
		expect(state.idleSwitches).toEqual(['evening']);
		expect(state.active).toBe('focus');
	});

	it('does not defer idle switches in edit mode: skipped, re-evaluated by level', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening')], { active: 'ops' });
		state.editing = true;
		sw.idleState(5 * MIN);
		expect(state.idleSwitches).toEqual([]);
		// Still idle when edit mode ends: level-based evaluation applies it.
		state.editing = false;
		sw.resume(0);
		expect(state.idleSwitches).toEqual(['evening']);
		sw.idleState(null);
		expect(state.restores).toEqual(['ops']);
	});

	it('an idle level that ended while held leaves nothing behind', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening')], { active: 'ops' });
		state.editing = true;
		sw.idleState(5 * MIN);
		sw.idleState(null);
		state.editing = false;
		sw.resume(0);
		expect(state.idleSwitches).toEqual([]);
		expect(state.restores).toEqual([]);
	});

	it('keeps the existing deferral for other triggers', () => {
		const rules = [timeRule('t', '09:00', 'focus'), idleRule('i', 5, 'evening')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.start(at(MON, 8, 59));
		state.editing = true;
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual([]);
		state.editing = false;
		sw.resume(at(MON, 9, 1));
		expect(state.switches).toEqual(['focus']);
	});

	it('redirects a time firing while idle-switched into returnTo instead of leaving the screensaver', () => {
		const rules = [timeRule('t', '09:00', 'focus'), idleRule('i', 5, 'evening')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.start(at(MON, 8, 58));
		sw.idleState(5 * MIN);
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual([]);
		expect(state.active).toBe('evening');
		expect(state.remembered).toEqual(['focus']);
		sw.idleState(null);
		expect(state.restores).toEqual(['focus']);
	});

	it('redirects pomodoro and calendar firings too', () => {
		const rules: AutoSwitchRule[] = [
			{ id: 'p', enabled: true, trigger: { type: 'pomodoro-end' }, workspace: 'agents' },
			{ id: 'c', enabled: true, trigger: { type: 'calendar-start', feedId: null }, workspace: 'agents' },
			idleRule('i', 5, 'evening')
		];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.setEvents([event('e', at(MON, 9, 0), at(MON, 10, 0))]);
		sw.start(at(MON, 8, 58));
		sw.idleState(5 * MIN);
		sw.phaseEnd('focus');
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual([]);
		expect(state.remembered).toEqual(['agents']); // the second firing is the same target
		sw.idleState(null);
		expect(state.restores).toEqual(['agents']);
	});

	it('a trigger firing while idle but not idle-switched behaves as usual', () => {
		const { sw, state } = harness([timeRule('t', '09:00', 'focus'), idleRule('i', 5, 'evening')], { active: 'ops' });
		sw.start(at(MON, 8, 58));
		sw.idleState(2 * MIN);
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual(['focus']);
	});

	it('a deferred trigger is dropped when an idle switch happened meanwhile', () => {
		const rules = [timeRule('t', '09:00', 'focus'), idleRule('i', 5, 'evening')];
		const { sw, state } = harness(rules, { active: 'ops' });
		sw.start(at(MON, 8, 59));
		state.editing = true;
		sw.evaluate(at(MON, 9, 0) + 5);
		state.editing = false;
		sw.idleState(5 * MIN);
		sw.resume(at(MON, 9, 1));
		expect(state.switches).toEqual([]);
		expect(state.active).toBe('evening');
	});

	it('does not restore into a workspace that was deleted meanwhile', () => {
		const workspaces = ['ops', 'evening'];
		const state = { active: 'ops' };
		const restores: string[] = [];
		const sw = new AutoSwitcher({
			rules: () => [idleRule('i', 5, 'evening')],
			hasWorkspace: (id) => workspaces.includes(id),
			activeId: () => state.active,
			switchTo: () => {},
			idleSwitchTo: (id) => (state.active = id),
			idleRestoreTo: (id) => restores.push(id),
			idleRememberReturn: () => {},
			idleSettle: () => {},
			loadLast: () => null,
			saveLast: () => {}
		});
		sw.idleState(5 * MIN);
		workspaces.splice(0, 1);
		sw.idleState(null);
		expect(restores).toEqual([]);
	});

	it('settles (keeps and persists what is shown) when an idle episode ends without a restore', () => {
		// restore off
		const a = harness([idleRule('i', 5, 'evening', false)], { active: 'ops' });
		a.sw.idleState(5 * MIN);
		expect(a.state.settles).toBe(0);
		a.sw.idleState(null);
		expect(a.state.settles).toBe(1);
		// a later wake with nothing in effect does not settle again
		a.sw.idleState(null);
		expect(a.state.settles).toBe(1);

		// returnTo is the idle workspace after a redirect
		const rules = [timeRule('t', '09:00', 'evening'), idleRule('i', 5, 'evening')];
		const b = harness(rules, { active: 'ops' });
		b.sw.start(at(MON, 8, 58));
		b.sw.idleState(5 * MIN);
		b.sw.evaluate(at(MON, 9, 0) + 5);
		b.sw.idleState(null);
		expect(b.state.restores).toEqual([]);
		expect(b.state.settles).toBe(1);

		// manual switch while idle-switched
		const c = harness([idleRule('i', 5, 'evening')], { active: 'ops' });
		c.sw.idleState(5 * MIN);
		c.state.active = 'focus';
		c.sw.idleState(null);
		expect(c.state.settles).toBe(1);
	});

	it('settles instead of restoring when the return workspace is gone, and not when it restores', () => {
		const workspaces = ['ops', 'evening'];
		const state = { active: 'ops', settles: 0, restores: 0 };
		const sw = new AutoSwitcher({
			rules: () => [idleRule('i', 5, 'evening')],
			hasWorkspace: (id) => workspaces.includes(id),
			activeId: () => state.active,
			switchTo: () => {},
			idleSwitchTo: (id) => (state.active = id),
			idleRestoreTo: () => state.restores++,
			idleRememberReturn: () => {},
			idleSettle: () => state.settles++,
			loadLast: () => null,
			saveLast: () => {}
		});
		sw.idleState(5 * MIN);
		workspaces.splice(0, 1);
		sw.idleState(null);
		expect(state).toMatchObject({ settles: 1, restores: 0 });
		workspaces.push('ops');
		state.active = 'ops';
		sw.idleState(5 * MIN);
		sw.idleState(null);
		expect(state).toMatchObject({ settles: 1, restores: 1 });
	});

	it('does not restore while edit mode is held; resume() restores', () => {
		const { sw, state } = harness([idleRule('i', 5, 'evening')], { active: 'ops' });
		sw.idleState(5 * MIN);
		state.editing = true;
		sw.idleState(null);
		expect(state.restores).toEqual([]);
		expect(state.active).toBe('evening');
		state.editing = false;
		sw.resume(0);
		expect(state.restores).toEqual(['ops']);
	});

	it('needsCalendar ignores idle rules', () => {
		expect(needsCalendar([idleRule('i', 5, 'evening')])).toBe(false);
	});
});

describe('AutoSwitcher', () => {
	it('fires a time rule once on the minute tick and not again after a restart within the minute', () => {
		const rules = [timeRule('a', '09:00', 'focus')];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 8, 58));
		sw.evaluate(at(MON, 8, 59) + 5);
		expect(state.switches).toEqual([]);
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual(['focus']);
		sw.evaluate(at(MON, 9, 1) + 5);
		expect(state.switches).toEqual(['focus']);

		// Restart at 09:00:40 with the persisted time from the 09:00 tick: no refire.
		const again = harness(rules, { last: at(MON, 9, 0) + 5, active: 'ops' });
		again.sw.start(at(MON, 9, 0, 40));
		expect(again.state.switches).toEqual([]);
	});

	it('does not catch up on the very first run', () => {
		const { sw, state } = harness([timeRule('a', '00:01', 'focus')]);
		sw.start(at(MON, 12));
		expect(state.switches).toEqual([]);
	});

	it('catches up after downtime with only the latest due rule', () => {
		const rules = [timeRule('a', '09:00', 'focus'), timeRule('b', '12:00', 'agents'), timeRule('c', '18:00', 'evening')];
		const { sw, state } = harness(rules, { last: at(MON, 8) });
		sw.start(at(MON, 13));
		expect(state.switches).toEqual(['agents']);
	});

	it('catches up when the deck is shown again (tick paused while hidden)', () => {
		const rules = [timeRule('a', '09:00', 'focus'), timeRule('b', '12:00', 'agents')];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 8));
		// Hidden from 08:00 to 12:30: the next tick is the one fired on show.
		sw.evaluate(at(MON, 12, 30));
		expect(state.switches).toEqual(['agents']);
	});

	it('leaves a manual switch alone until the next trigger', () => {
		const rules = [timeRule('a', '09:00', 'focus'), timeRule('b', '10:00', 'agents')];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 8, 59));
		sw.evaluate(at(MON, 9, 0) + 5);
		state.active = 'ops'; // user picks Ops by hand
		for (let m = 1; m < 60; m++) sw.evaluate(at(MON, 9, m) + 5);
		expect(state.active).toBe('ops');
		sw.evaluate(at(MON, 10, 0) + 5);
		expect(state.active).toBe('agents');
	});

	it('ignores rules targeting a missing workspace without shadowing valid ones', () => {
		const rules = [timeRule('gone', '09:00', 'deleted'), timeRule('ok', '09:00', 'focus')];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 8, 59));
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual(['focus']);
	});

	it('does nothing when the target is already active', () => {
		const { sw, state } = harness([timeRule('a', '09:00', 'focus')], { active: 'focus' });
		sw.start(at(MON, 8, 59));
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual([]);
	});

	it('ignores a clock that went backwards', () => {
		const { sw, state } = harness([timeRule('a', '09:00', 'focus')]);
		sw.start(at(MON, 9, 30));
		sw.evaluate(at(MON, 8, 30));
		sw.evaluate(at(MON, 8, 59));
		expect(state.switches).toEqual([]);
	});

	it('pomodoro-start fires on a transition to running focus only', () => {
		const rules: AutoSwitchRule[] = [{ id: 'p', enabled: true, trigger: { type: 'pomodoro-start' }, workspace: 'focus' }];
		const { sw, state } = harness(rules);
		sw.seedPomodoro(pomo('idle', false));
		sw.pomodoroState(pomo('focus', true));
		expect(state.switches).toEqual(['focus']);
		state.active = 'ops';
		sw.pomodoroState(pomo('focus', true)); // same state again (settings change): no refire
		expect(state.active).toBe('ops');
		sw.pomodoroState(pomo('short-break', true));
		sw.pomodoroState(pomo('focus', true)); // auto-started next focus
		expect(state.switches).toEqual(['focus', 'focus']);
		expect(pomodoroStarted(pomo('focus', false), pomo('focus', true))).toBe(true);
	});

	it('the first unseeded pomodoro state only seeds', () => {
		const rules: AutoSwitchRule[] = [{ id: 'p', enabled: true, trigger: { type: 'pomodoro-start' }, workspace: 'focus' }];
		const { sw, state } = harness(rules);
		sw.pomodoroState(pomo('focus', true));
		expect(state.switches).toEqual([]);
	});

	it('pomodoro-end fires on the end of a focus phase', () => {
		const rules: AutoSwitchRule[] = [{ id: 'e', enabled: true, trigger: { type: 'pomodoro-end' }, workspace: 'evening' }];
		const { sw, state } = harness(rules);
		sw.phaseEnd('short-break');
		expect(state.switches).toEqual([]);
		sw.phaseEnd('focus');
		expect(state.switches).toEqual(['evening']);
	});

	it('calendar-start fires from loaded events on the tick', () => {
		const rules: AutoSwitchRule[] = [{ id: 'c', enabled: true, trigger: { type: 'calendar-start', feedId: null }, workspace: 'agents' }];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 9, 58));
		sw.setEvents([event('standup', at(MON, 10), at(MON, 10, 30))]);
		sw.evaluate(at(MON, 9, 59) + 5);
		expect(state.switches).toEqual([]);
		sw.evaluate(at(MON, 10, 0) + 5);
		expect(state.switches).toEqual(['agents']);
	});

	it('defers a switch fired during edit mode and applies it when editing ends', () => {
		const { sw, state } = harness([timeRule('a', '09:00', 'focus')]);
		sw.start(at(MON, 8, 59));
		state.editing = true;
		sw.evaluate(at(MON, 9, 0) + 5);
		expect(state.switches).toEqual([]);
		state.editing = false;
		sw.resume(at(MON, 9, 3));
		expect(state.switches).toEqual(['focus']);
		sw.resume(at(MON, 9, 4)); // applied once
		expect(state.switches).toEqual(['focus']);
	});

	it('applies only the latest deferred switch; a later one for the shown workspace cancels it', () => {
		const rules = [timeRule('a', '09:00', 'focus'), timeRule('b', '09:05', 'agents'), timeRule('c', '09:10', 'ops')];
		const { sw, state } = harness(rules);
		sw.start(at(MON, 8, 59));
		state.editing = true;
		sw.evaluate(at(MON, 9, 0) + 5);
		sw.evaluate(at(MON, 9, 5) + 5);
		state.editing = false;
		sw.resume(at(MON, 9, 6));
		expect(state.switches).toEqual(['agents']);

		const { sw: sw2, state: s2 } = harness(rules);
		sw2.start(at(MON, 8, 59));
		s2.editing = true;
		sw2.evaluate(at(MON, 9, 5) + 5); // → agents (deferred)
		sw2.evaluate(at(MON, 9, 10) + 5); // → ops, already shown: cancels it
		s2.editing = false;
		sw2.resume(at(MON, 9, 11));
		expect(s2.switches).toEqual([]);
	});

	it('drops a deferred switch that went stale, lost its rule, or after a manual switch', () => {
		const rules = [timeRule('a', '09:00', 'focus')];
		const stale = harness(rules);
		stale.sw.start(at(MON, 8, 59));
		stale.state.editing = true;
		stale.sw.evaluate(at(MON, 9, 0) + 5);
		stale.state.editing = false;
		stale.sw.resume(at(MON, 9, 0) + DEFER_MAX_MS + 1000);
		expect(stale.state.switches).toEqual([]);

		const manual = harness(rules);
		manual.sw.start(at(MON, 8, 59));
		manual.state.editing = true;
		manual.sw.evaluate(at(MON, 9, 0) + 5);
		manual.state.active = 'evening'; // hotkey / tray while editing
		manual.state.editing = false;
		manual.sw.resume(at(MON, 9, 1));
		expect(manual.state.active).toBe('evening');
		expect(manual.state.switches).toEqual([]);

		const list = [...rules];
		const gone = harness(list);
		gone.sw.start(at(MON, 8, 59));
		gone.state.editing = true;
		gone.sw.evaluate(at(MON, 9, 0) + 5);
		list[0] = { ...list[0], enabled: false };
		gone.state.editing = false;
		gone.sw.resume(at(MON, 9, 1));
		expect(gone.state.switches).toEqual([]);
	});

	it('defers pomodoro triggers too, timed by the injected clock', () => {
		const rules: AutoSwitchRule[] = [{ id: 'e', enabled: true, trigger: { type: 'pomodoro-end' }, workspace: 'evening' }];
		const { sw, state } = harness(rules);
		state.editing = true;
		state.now = at(MON, 10);
		sw.phaseEnd('focus');
		expect(state.switches).toEqual([]);
		state.editing = false;
		sw.resume(at(MON, 10, 2));
		expect(state.switches).toEqual(['evening']);
	});

	it('makes unique rule ids', () => {
		expect(ruleId([])).toBe('rule-1');
		expect(ruleId(['rule-2', 'rule-3'])).toBe('rule-4');
		expect(ruleId(['rule-1', 'rule-3'])).toBe('rule-4');
		expect(ruleId(['rule-3'])).toBe('rule-2');
	});
});
