import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, CompanionStatus } from '#lib/ipc/index.ts';
import { APPROVAL_UNDO_MS, ApprovalController, isConnected, type ApprovalEvent, type Decision } from './approvals';

const approval = (id: string, requestedAt = 0): Approval => ({ id, agentId: 'a1', summary: `Run ${id}`, detail: null, requestedAt });

function setup(ids = ['a', 'b']) {
	const sent: [string, Decision][] = [];
	const events: string[] = [];
	const settle: { ok: () => void; fail: () => void }[] = [];
	const ctl = new ApprovalController({
		send: (id, decision) => {
			sent.push([id, decision]);
			return new Promise((ok, no) => settle.push({ ok: () => ok(), fail: () => no(new Error('x')) }));
		},
		delay: (fn, ms) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		},
		changed: () => {},
		event: (e: ApprovalEvent) => events.push(`${e.type}:${e.approval.id}`)
	});
	ctl.setConnected(true);
	ctl.setApprovals(ids.map((id, i) => approval(id, i)));
	return { ctl, sent, events, settle, open: () => ctl.open.map((a) => a.id) };
}
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
	vi.useFakeTimers();
	return () => vi.useRealTimers();
});

describe('approval undo window', () => {
	it('sends only when the window ends', () => {
		const { ctl, sent, events } = setup();
		expect(ctl.decide('a', 'approve')).toBe(true);
		vi.advanceTimersByTime(APPROVAL_UNDO_MS - 1);
		expect(sent).toEqual([]);
		expect(ctl.phase('a')).toEqual({ kind: 'undo', decision: 'approve' });
		vi.advanceTimersByTime(1);
		expect(sent).toEqual([['a', 'approve']]);
		expect(events).toEqual(['deciding:a', 'sending:a']);
	});

	it('undo sends nothing, and a late undo is refused', () => {
		const { ctl, sent, open } = setup();
		ctl.decide('a', 'deny');
		expect(ctl.undo('b')).toBe(false);
		expect(ctl.undo('a')).toBe(true);
		vi.advanceTimersByTime(APPROVAL_UNDO_MS * 2);
		expect(sent).toEqual([]);
		expect(open()).toEqual(['a', 'b']);
		ctl.decide('a', 'approve');
		ctl.flush();
		expect(ctl.undo('a')).toBe(false);
		expect(sent).toEqual([['a', 'approve']]);
	});

	it('a second decision sends the first and opens its own window', () => {
		const { ctl, sent } = setup();
		ctl.decide('a', 'approve');
		ctl.decide('b', 'deny');
		expect(sent).toEqual([['a', 'approve']]);
		expect(ctl.phase('b')?.kind).toBe('undo');
		vi.advanceTimersByTime(APPROVAL_UNDO_MS);
		expect(sent).toEqual([
			['a', 'approve'],
			['b', 'deny']
		]);
	});

	it('flush (deck hidden, quit, unload) sends at once and only once', () => {
		const { ctl, sent } = setup();
		ctl.decide('a', 'approve');
		ctl.flush();
		ctl.flush();
		vi.advanceTimersByTime(APPROVAL_UNDO_MS);
		expect(sent).toEqual([['a', 'approve']]);
	});

	it('ignores a decision that is already under way, unknown or offline', () => {
		const { ctl, sent } = setup();
		ctl.decide('a', 'approve');
		expect(ctl.decide('a', 'deny')).toBe(false);
		expect(ctl.decide('nope', 'deny')).toBe(false);
		ctl.flush();
		expect(ctl.decide('a', 'deny')).toBe(false);
		ctl.setConnected(false);
		expect(ctl.decide('b', 'deny')).toBe(false);
		expect(sent).toEqual([['a', 'approve']]);
	});

	it('answered elsewhere or disconnected cancels the window', () => {
		const one = setup();
		one.ctl.decide('a', 'approve');
		one.ctl.setApprovals([approval('b')]);
		const two = setup();
		two.ctl.decide('a', 'approve');
		two.ctl.setConnected(false);
		two.ctl.setApprovals([]);
		vi.advanceTimersByTime(APPROVAL_UNDO_MS);
		expect(one.sent).toEqual([]);
		expect(one.events).toEqual(['deciding:a', 'answered-elsewhere:a']);
		expect(two.sent).toEqual([]);
		expect(two.events).toEqual(['deciding:a', 'disconnected:a']);
		expect(two.open()).toEqual([]);
	});
});

describe('sending', () => {
	it('our own answer leaving the snapshot is not "answered elsewhere", in either order', async () => {
		const before = setup();
		before.ctl.decide('a', 'approve');
		before.ctl.flush();
		before.ctl.setApprovals([approval('b')]);
		before.settle[0].ok();
		await tick();
		const after = setup();
		after.ctl.decide('a', 'approve');
		after.ctl.flush();
		after.settle[0].ok();
		await tick();
		expect(after.open()).toEqual(['b']);
		after.ctl.setApprovals([approval('b')]);
		for (const { ctl, events } of [before, after]) {
			expect(events).toEqual(['deciding:a', 'sending:a']);
			// The desktop could not apply it: listed again means pending again.
			ctl.setApprovals([approval('a'), approval('b', 1)]);
			expect(ctl.open.map((a) => a.id)).toEqual(['a', 'b']);
			expect(ctl.phase('a')).toBeNull();
		}
	});

	it('stays open (counted) until it is delivered', async () => {
		const { ctl, settle, open } = setup(['a']);
		ctl.decide('a', 'approve');
		expect(open()).toEqual(['a']);
		ctl.flush();
		expect(open()).toEqual(['a']);
		settle[0].ok();
		await tick();
		expect(open()).toEqual([]);
	});

	it('a failed send survives other snapshots and can be decided again', async () => {
		const { ctl, settle, events, open } = setup();
		ctl.decide('a', 'approve');
		ctl.flush();
		settle[0].fail();
		await tick();
		expect(events.at(-1)).toBe('failed:a');
		ctl.setApprovals([approval('a'), approval('b', 1), approval('c', 2)]);
		expect(ctl.phase('a')).toEqual({ kind: 'failed' });
		expect(open()).toEqual(['a', 'b', 'c']);
		expect(ctl.decide('a', 'deny')).toBe(true);
		ctl.undo('a');
		ctl.setApprovals([]);
		expect(ctl.phase('a')).toBeNull();
	});

	it('resync after a pause trusts the next snapshot', async () => {
		const { ctl, settle, open } = setup();
		ctl.decide('a', 'approve');
		ctl.flush();
		settle[0].ok();
		await tick();
		ctl.resync();
		ctl.setApprovals([approval('a'), approval('b', 1)]);
		expect(open()).toEqual(['a', 'b']);
	});
});

describe('open list', () => {
	it('is oldest first', () => {
		const { ctl, open } = setup();
		ctl.setApprovals([approval('late', 9), approval('early', 1)]);
		expect(open()).toEqual(['early', 'late']);
	});

	it('is connected only when enabled, listening and a client is attached', () => {
		const status = (over: Partial<CompanionStatus> = {}): CompanionStatus => ({
			enabled: true,
			listening: true,
			connected: true,
			client: '1.4.0',
			port: 47831,
			error: null,
			...over
		});
		expect(isConnected(null)).toBe(false);
		expect(isConnected(status())).toBe(true);
		for (const key of ['enabled', 'listening', 'connected'] as const) expect(isConnected(status({ [key]: false }))).toBe(false);
	});
});
