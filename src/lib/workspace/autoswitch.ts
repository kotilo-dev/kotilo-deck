/**
 * Workspace auto-switch rules (SPEC §4.1), evaluated on the deck. Pure logic: the deck page feeds it
 * the shared minute tick, pomodoro events and calendar data; no timers of its own.
 *
 * - `time`: fires once when the clock crosses `at` (local) on a listed weekday. The last evaluation time is
 *   persisted, so a restart within the same minute doesn't fire again. While the deck is hidden the tick
 *   pauses; the first tick after showing catches up and applies only the latest due rule.
 * - `calendar-start`: an event start crossing now (same window as `time`, timed events only, event still
 *   running).
 * - `pomodoro-start`: state changes to running focus from anything that wasn't running focus.
 * - `pomodoro-end`: `pomodoro://phase-end` with phase focus.
 * - `idle`: level-based, not edge-based (`idleState`). The backend reports the highest crossed idle
 *   threshold of the whole computer; the target is the enabled, valid idle rule with the largest
 *   `minutes` that level reaches (5 min "Calm", then 30 min "Night" escalates). The workspace the user was
 *   on is remembered once (`returnTo`); on return it is restored when an involved rule has `restore` and
 *   the idle workspace is still shown (a manual switch wins). Time/calendar/pomodoro firings while
 *   idle-switched don't break the screensaver: they are redirected into `returnTo`. Edit mode does not
 *   defer idle switches (they are skipped; a later level change re-evaluates).
 *
 * - `approval-pending`: the number of waiting approvals goes from 0 to at least 1 (`approvalsWaiting`). Nothing
 *   happens when the workspace shown (or, while idle, the one to return to) already has an Agents card. With
 *   `restore` the previous workspace comes back at 0, if the rule's target is still shown and no other rule
 *   fired meanwhile. The first count only seeds.
 *
 * Rules are only triggers: a manual switch stays until the next trigger fires. Disabled rules and rules
 * targeting a missing workspace are ignored (they never shadow a valid rule).
 *
 * While `held()` (edit mode) a firing is deferred, not dropped: only the latest one is kept and `resume()`
 * applies it when the hold ends, unless it is older than `DEFER_MAX_MS`, its rule is gone or disabled, or
 * the active workspace changed meanwhile (a manual switch wins, as above).
 */
import type { AutoSwitchRule, CalendarEvent, PomodoroPhase, PomodoroState } from '#lib/ipc/index.ts';

/** Catch-up window after a long hide or downtime. */
export const MAX_CATCH_UP_MS = 24 * 60 * 60 * 1000;

/**
 * A switch deferred by edit mode is dropped when the edit session outlasts this. Triggers mark a moment
 * (a time, an event start, a focus block); after a long edit the user is clearly at the deck and in charge.
 */
export const DEFER_MAX_MS = 15 * 60 * 1000;

export interface Firing {
	rule: AutoSwitchRule;
	/** Unix ms of the crossing. */
	at: number;
}

/** "HH:MM" → minutes since midnight, or null. */
export function parseAt(value: string): number | null {
	const m = /^(\d{1,2}):(\d{2})$/.exec(value);
	if (!m) return null;
	const h = Number(m[1]);
	const min = Number(m[2]);
	return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Every `time` rule crossing in the window (from, to], local time. */
export function timeCrossings(rules: readonly AutoSwitchRule[], from: number, to: number): Firing[] {
	if (!(to > from)) return [];
	const start = Math.max(from, to - MAX_CATCH_UP_MS);
	const out: Firing[] = [];
	for (const rule of rules) {
		const tr = rule.trigger;
		if (!rule.enabled || tr.type !== 'time') continue;
		const minutes = parseAt(tr.at);
		if (minutes === null) continue;
		const day = new Date(start);
		day.setHours(0, 0, 0, 0);
		for (; day.getTime() <= to; day.setDate(day.getDate() + 1)) {
			const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60).getTime();
			if (at <= start || at > to) continue;
			if (tr.days.length > 0 && !tr.days.includes(new Date(at).getDay())) continue;
			out.push({ rule, at });
		}
	}
	return out;
}

/** Event starts in (from, to] for `calendar-start` rules; all-day and already ended events never trigger. */
export function calendarCrossings(
	rules: readonly AutoSwitchRule[],
	events: readonly CalendarEvent[],
	from: number,
	to: number
): Firing[] {
	if (!(to > from)) return [];
	const start = Math.max(from, to - MAX_CATCH_UP_MS);
	const out: Firing[] = [];
	for (const rule of rules) {
		const tr = rule.trigger;
		if (!rule.enabled || tr.type !== 'calendar-start') continue;
		for (const ev of events) {
			if (ev.allDay || ev.start <= start || ev.start > to || ev.end <= to) continue;
			if (tr.feedId !== null && ev.feedId !== tr.feedId) continue;
			out.push({ rule, at: ev.start });
		}
	}
	return out;
}

/** Latest crossing wins; on a tie the rule listed first. */
export function pickLatest(firings: readonly Firing[], rules: readonly AutoSwitchRule[]): Firing | null {
	let best: Firing | null = null;
	for (const f of firings) {
		if (
			!best ||
			f.at > best.at ||
			(f.at === best.at && rules.indexOf(f.rule) < rules.indexOf(best.rule))
		)
			best = f;
	}
	return best;
}

const runningFocus = (s: PomodoroState | null) => !!s && s.phase === 'focus' && s.running;

/** True when `next` is running focus and `prev` wasn't (start, resume, auto-start after a break). */
export const pomodoroStarted = (prev: PomodoroState | null, next: PomodoroState): boolean =>
	runningFocus(next) && !runningFocus(prev);

export interface AutoSwitchDeps {
	rules(): readonly AutoSwitchRule[];
	hasWorkspace(id: string): boolean;
	activeId(): string;
	/** Switch and tell the user (toast). Only called when the target differs from the active workspace. */
	switchTo(id: string, rule: AutoSwitchRule): void;
	/** Idle switch: no toast, and not persisted (a restart must not boot into the screensaver workspace). */
	idleSwitchTo(id: string): void;
	/** Back from idle: show `id` again, no toast. */
	idleRestoreTo(id: string): void;
	/** An idle episode ended without a restore (restore off, return target gone, manual switch): keep what is shown and persist it. */
	idleSettle(): void;
	/** A trigger fired while idle-switched: `id` is now the workspace to return to; persist it as the active one. */
	idleRememberReturn(id: string): void;
	/** Whether a workspace has an Agents card (approvals can be answered there). */
	hasAgents?(id: string): boolean;
	/** Persisted last evaluation time (Unix ms), null when unknown. */
	loadLast(): number | null;
	saveLast(ms: number): void;
	/** True while switches must wait (edit mode); the firing is kept for `resume()`. */
	held?(): boolean;
	/** Clock for pomodoro firings (they carry no time of their own). Default `Date.now`. */
	now?(): number;
}

/** The idle switch in effect. */
interface IdleSwitched {
	/** The workspace to go back to. */
	returnTo: string;
	/** The idle workspace currently shown by us. */
	target: string;
	/** Any involved rule asked to come back. */
	restore: boolean;
}

interface Pending {
	rule: AutoSwitchRule;
	at: number;
	/** Active workspace when the firing was deferred. */
	from: string;
}

export class AutoSwitcher {
	#deps: AutoSwitchDeps;
	#last: number | null = null;
	#savedMinute = -1;
	#events: CalendarEvent[] = [];
	#pomodoro: PomodoroState | null = null;
	#pomodoroKnown = false;
	#pending: Pending | null = null;
	#idleLevel: number | null = null;
	#idle: IdleSwitched | null = null;
	#waiting: number | null = null;
	/** Workspace shown when an approval switch was held back; `resume()` catches up while approvals still wait. */
	#missedFrom: string | null = null;
	/** The approval switch to take back once nothing is waiting. */
	#approval: { returnTo: string; target: string; rule: AutoSwitchRule } | null = null;

	constructor(deps: AutoSwitchDeps) {
		this.#deps = deps;
	}

	/** First evaluation at boot: catches up from the persisted time (first run ever: nothing to catch up). */
	start(now: number): void {
		const stored = this.#deps.loadLast();
		this.#last = stored !== null && stored <= now ? stored : now;
		this.evaluate(now);
	}

	/** Shared tick (also fires right after the deck is shown again). */
	evaluate(now: number): void {
		const from = this.#last ?? now;
		this.#last = now;
		const minute = Math.floor(now / 60000);
		if (minute !== this.#savedMinute) {
			this.#savedMinute = minute;
			this.#deps.saveLast(now);
		}
		if (now <= from) return; // clock went backwards or same instant
		const rules = this.#valid();
		const best = pickLatest([...timeCrossings(rules, from, now), ...calendarCrossings(rules, this.#events, from, now)], rules);
		if (best) this.#apply(best.rule, best.at);
	}

	/** The hold ended (edit mode closed): applies the latest deferred switch if it still makes sense. */
	resume(now: number): void {
		const p = this.#pending;
		const missed = this.#missedFrom !== null && this.#missedFrom === this.#deps.activeId();
		this.#pending = null;
		this.#missedFrom = null;
		if (p && now - p.at <= DEFER_MAX_MS && this.#deps.activeId() === p.from) {
			const rule = this.#valid().find((r) => r.id === p.rule.id && r.workspace === p.rule.workspace);
			// An approval answered while the switch was held needs no switch any more.
			if (rule && !(rule.trigger.type === 'approval-pending' && !this.#waiting)) this.#apply(rule, p.at);
		}
		// The one deferred slot may have gone to another rule or expired, but the approval still waits.
		if (missed && this.#waiting) this.#approvalArrived();
		this.#evalApprovalReturn();
		this.#evalIdle(); // an idle switch skipped while held (level-based, no deferral state)
	}

	/**
	 * `idle://state`: the highest crossed idle threshold in seconds, `null` when the computer is active.
	 * Level-based: every call re-derives the target from the level, so a skipped switch (edit mode) or an
	 * escalation needs no extra state.
	 */
	idleState(level: number | null): void {
		this.#idleLevel = level;
		this.#evalIdle();
	}

	/** Number of approvals waiting. The caller smooths over reconnects (`null` counts are not passed on). */
	approvalsWaiting(count: number): void {
		const prev = this.#waiting;
		this.#waiting = count;
		if (count === 0) this.#evalApprovalReturn();
		else if (prev === 0) this.#approvalArrived();
	}

	#approvalArrived() {
		const active = this.#deps.activeId();
		const shown = this.#idle && active === this.#idle.target ? this.#idle.returnTo : active;
		if (this.#deps.hasAgents?.(shown)) return;
		if (this.#deps.held?.()) this.#missedFrom = active;
		this.#first('approval-pending');
	}

	/** The workspace on screen changed. Leaving the approval target by hand ends the pending return. */
	workspaceShown(id: string): void {
		const a = this.#approval;
		if (a && id !== a.target && id !== this.#idle?.target) this.#approval = null;
	}

	#evalApprovalReturn() {
		const a = this.#approval;
		if (!a || this.#waiting !== 0 || this.#deps.held?.()) return;
		this.#approval = null;
		if (!this.#deps.hasWorkspace(a.returnTo)) return;
		const idle = this.#idle;
		const active = this.#deps.activeId();
		if (idle && active === idle.target) {
			if (idle.returnTo !== a.target) return;
			idle.returnTo = a.returnTo;
			this.#deps.idleRememberReturn(a.returnTo);
		} else if (active === a.target) this.#deps.switchTo(a.returnTo, a.rule);
	}

	/** Upcoming calendar events (refreshed on `calendar://changed`). */
	setEvents(events: readonly CalendarEvent[]): void {
		this.#events = [...events];
	}

	/** Seeds the pomodoro state at boot without firing. */
	seedPomodoro(state: PomodoroState | null): void {
		if (this.#pomodoroKnown) return;
		this.#pomodoro = state;
		this.#pomodoroKnown = true;
	}

	/** `pomodoro://state`. The very first state, if not seeded, only seeds. */
	pomodoroState(next: PomodoroState): void {
		const prev = this.#pomodoro;
		const known = this.#pomodoroKnown;
		this.#pomodoro = next;
		this.#pomodoroKnown = true;
		if (known && pomodoroStarted(prev, next)) this.#first('pomodoro-start');
	}

	/** `pomodoro://phase-end`. */
	phaseEnd(phase: Exclude<PomodoroPhase, 'idle'>): void {
		if (phase === 'focus') this.#first('pomodoro-end');
	}

	#evalIdle() {
		const level = this.#idleLevel;
		const idle = this.#idle;
		const active = this.#deps.activeId();
		if (idle && active !== idle.target) {
			// Manual switch while idle-switched: it wins, nothing to restore.
			this.#idle = null;
			this.#deps.idleSettle();
			return;
		}
		const target = level === null ? null : this.#idleTarget(level);
		if (!target) {
			if (!idle) return;
			// Never restore under the user's hands in edit mode; `resume()` re-evaluates.
			if (this.#deps.held?.()) return;
			// Back to active (or no rule reached any more): maybe return, always forget.
			this.#idle = null;
			if (idle.restore && idle.returnTo !== active && this.#deps.hasWorkspace(idle.returnTo)) {
				this.#deps.idleRestoreTo(idle.returnTo);
			} else {
				this.#deps.idleSettle(); // the idle workspace stays: it becomes the real one
			}
			return;
		}
		if (this.#deps.held?.()) return; // never yank the layout mid-edit; the next level change re-evaluates
		const ws = target.workspace;
		const wantsBack = target.trigger.type === 'idle' && target.trigger.restore;
		if (!idle) {
			if (ws === active) return; // already there: nothing to come back from
			this.#idle = { returnTo: active, target: ws, restore: wantsBack };
			this.#deps.idleSwitchTo(ws);
			return;
		}
		// Escalation: returnTo stays.
		this.#idle = { returnTo: idle.returnTo, target: ws, restore: idle.restore || wantsBack };
		if (ws !== active) this.#deps.idleSwitchTo(ws);
	}

	/** Largest `minutes` the level reaches among valid idle rules; a tie goes to the rule listed first. */
	#idleTarget(level: number): AutoSwitchRule | null {
		let best: AutoSwitchRule | null = null;
		let bestMinutes = 0;
		for (const r of this.#valid()) {
			if (r.trigger.type !== 'idle') continue;
			const minutes = r.trigger.minutes;
			if (!(minutes >= 1) || minutes * 60 > level) continue;
			if (!best || minutes > bestMinutes) {
				best = r;
				bestMinutes = minutes;
			}
		}
		return best;
	}

	#valid(): AutoSwitchRule[] {
		return this.#deps.rules().filter((r) => r.enabled && this.#deps.hasWorkspace(r.workspace));
	}

	#first(type: 'pomodoro-start' | 'pomodoro-end' | 'approval-pending') {
		const rule = this.#valid().find((r) => r.trigger.type === type);
		if (rule) this.#apply(rule, this.#deps.now?.() ?? Date.now());
	}

	/** Called right before a rule changes the workspace from `from`; any other rule ends a pending return. */
	#noteApproval(rule: AutoSwitchRule, from: string) {
		const tr = rule.trigger;
		this.#approval = tr.type === 'approval-pending' && tr.restore ? { returnTo: from, target: rule.workspace, rule } : null;
	}

	#apply(rule: AutoSwitchRule, at: number) {
		const idle = this.#idle;
		if (idle && this.#deps.activeId() === idle.target) {
			// The screensaver stays; waking lands on the workspace this trigger asked for.
			if (rule.workspace !== idle.returnTo) {
				this.#noteApproval(rule, idle.returnTo);
				idle.returnTo = rule.workspace;
				this.#deps.idleRememberReturn(rule.workspace);
			}
			this.#pending = null;
			return;
		}
		const active = this.#deps.activeId();
		if (this.#deps.held?.()) {
			// Latest firing wins, even one for the workspace already shown (it cancels an older one).
			// A manual switch before it is superseded, as outside edit mode.
			this.#pending = rule.workspace === active ? null : { rule, at, from: active };
			return;
		}
		if (rule.workspace === active) {
			if (rule.trigger.type !== 'approval-pending') this.#approval = null; // this rule wants it shown, too
			return;
		}
		this.#noteApproval(rule, active);
		this.#deps.switchTo(rule.workspace, rule);
	}
}

/** Fresh rule id, unique among `taken`. */
export function ruleId(taken: readonly string[]): string {
	let n = taken.length + 1;
	while (taken.includes(`rule-${n}`)) n++;
	return `rule-${n}`;
}

/** Whether any enabled rule needs calendar data (so the deck only fetches events when needed). */
export const needsCalendar = (rules: readonly AutoSwitchRule[]): boolean =>
	rules.some((r) => r.enabled && r.trigger.type === 'calendar-start');
