import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	atLimit,
	clampSelection,
	COUNTER_FROM,
	counterText,
	createSaver,
	isDirty,
	nextStatus,
	NOTE_LIMIT,
	SAVE_DELAY_MS,
	shouldApplyRemote,
	shouldSave,
	showCounter,
	statusLabelKey
} from './logic';
import manifest from './manifest.json';

describe('manifest', () => {
	it('matches DESIGN §5.13', () => {
		expect(manifest.sizes).toEqual(['2x2', '4x2', '4x4']);
		expect(manifest.defaultSize).toBe('2x2');
		expect(manifest.multiInstance).toBe(true);
		expect(manifest.capabilities).toEqual([]);
	});
});

describe('save state machine', () => {
	it('edit -> saving -> saved', () => {
		let s = nextStatus('idle', 'edit');
		expect(s).toBe('dirty');
		s = nextStatus(s, 'start');
		expect(s).toBe('saving');
		expect(nextStatus(s, 'ok')).toBe('saved');
	});

	it('an edit during a write keeps the status dirty after the write ends', () => {
		expect(nextStatus('saving', 'ok', true)).toBe('dirty');
	});

	it('failure shows the error; a new edit clears it', () => {
		const e = nextStatus('saving', 'fail');
		expect(e).toBe('error');
		expect(nextStatus(e, 'edit')).toBe('dirty');
	});

	it('labels: pending reads "saving", idle shows nothing', () => {
		expect(statusLabelKey('idle')).toBeNull();
		expect(statusLabelKey('dirty')).toBe('saving');
		expect(statusLabelKey('saving')).toBe('saving');
		expect(statusLabelKey('saved')).toBe('saved');
		expect(statusLabelKey('error')).toBe('saveFailed');
	});
});

describe('debounce decision', () => {
	it('waits one second after the last keystroke', () => {
		expect(SAVE_DELAY_MS).toBe(1000);
	});

	it('saves only changed text, one write at a time, after load', () => {
		const base = { text: 'a', saved: '', inFlight: false, loaded: true };
		expect(shouldSave(base)).toBe(true);
		expect(shouldSave({ ...base, saved: 'a' })).toBe(false);
		expect(shouldSave({ ...base, inFlight: true })).toBe(false);
		expect(shouldSave({ ...base, loaded: false })).toBe(false);
	});

	it('clearing the text is a save (the backend deletes the note)', () => {
		expect(shouldSave({ text: '', saved: 'x', inFlight: false, loaded: true })).toBe(true);
		expect(isDirty('', 'x')).toBe(true);
	});
});

describe('remote apply rule', () => {
	const base = { dirty: false, localText: 'a', remoteText: 'b', remoteAt: 10, knownAt: 5 };

	it('applies when nothing is unsaved (focused or not)', () => {
		expect(shouldApplyRemote(base)).toBe(true);
	});

	it('keeps local text while edits are unsaved or a write is in flight', () => {
		expect(shouldApplyRemote({ ...base, dirty: true })).toBe(false);
	});

	it('ignores stale events and echoes of the text already shown', () => {
		expect(shouldApplyRemote({ ...base, remoteAt: 4 })).toBe(false);
		expect(shouldApplyRemote({ ...base, remoteText: 'a' })).toBe(false);
		expect(shouldApplyRemote({ ...base, remoteAt: 5 })).toBe(true);
	});

	it('a deleted note (empty text) clears an idle textarea', () => {
		expect(shouldApplyRemote({ ...base, remoteText: '' })).toBe(true);
	});
});

describe('saver (autosave controller)', () => {
	/** A backend whose writes finish when the test says so. */
	function backend() {
		const calls: { key: string; text: string; done: (ok?: boolean) => void }[] = [];
		const make = (key: string, extra: Partial<Parameters<typeof createSaver>[0]> = {}) =>
			createSaver({
				write: (text) =>
					new Promise((resolve, reject) => {
						calls.push({ key, text, done: (ok = true) => (ok ? resolve({ updatedAt: calls.length }) : reject('rejected')) });
					}),
				...extra
			});
		return { calls, make };
	}
	const settle = () => vi.advanceTimersByTimeAsync(0);

	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('saves 1 s after the last keystroke, not before', async () => {
		const b = backend();
		const s = b.make('w/a');
		s.setSaved('');
		s.edit('h');
		await vi.advanceTimersByTimeAsync(900);
		s.edit('hi');
		await vi.advanceTimersByTimeAsync(900);
		expect(b.calls).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(100);
		expect(b.calls.map((c) => c.text)).toEqual(['hi']);
	});

	it('typing during a write is saved after it, then the status is saved', async () => {
		const b = backend();
		const seen: string[] = [];
		const s = b.make('w/a', { onStatus: (v) => seen.push(v) });
		s.setSaved('');
		s.edit('one');
		await vi.advanceTimersByTimeAsync(1000);
		s.edit('one two');
		await vi.advanceTimersByTimeAsync(1000); // timer fires while busy
		b.calls[0].done();
		await settle();
		expect(b.calls.map((c) => c.text)).toEqual(['one', 'one two']);
		b.calls[1].done();
		await settle();
		expect(seen.at(-1)).toBe('saved');
		expect(s.hasUnsaved()).toBe(false);
	});

	it('type during in-flight, then leave (workspace switch): the second text is saved under the old key', async () => {
		const b = backend();
		const old = b.make('ws1/note-1');
		old.setSaved('');
		old.edit('first');
		await vi.advanceTimersByTimeAsync(1000);
		old.edit('first and more');
		void old.dispose(); // widget now shows another workspace
		b.calls[0].done();
		await settle();
		expect(b.calls.map((c) => [c.key, c.text])).toEqual([
			['ws1/note-1', 'first'],
			['ws1/note-1', 'first and more']
		]);
	});

	it('quit during in-flight: the final text is written right after', async () => {
		const b = backend();
		const s = b.make('ws1/note-1');
		s.setSaved('');
		s.edit('a');
		await vi.advanceTimersByTimeAsync(1000);
		s.edit('ab');
		void s.flush(); // deck://quitting
		expect(b.calls).toHaveLength(1);
		b.calls[0].done();
		await settle();
		expect(b.calls.map((c) => c.text)).toEqual(['a', 'ab']);
	});

	it('hasUnsaved covers a write in flight (remote text must not overwrite it)', async () => {
		const b = backend();
		const s = b.make('w/a');
		s.setSaved('');
		s.edit('x');
		await vi.advanceTimersByTimeAsync(1000);
		expect(s.hasUnsaved()).toBe(true);
		b.calls[0].done();
		await settle();
		expect(s.hasUnsaved()).toBe(false);
	});

	it('a failed write shows the error and does not loop; retry writes again', async () => {
		const b = backend();
		const seen: string[] = [];
		const s = b.make('w/a', { onStatus: (v) => seen.push(v) });
		s.setSaved('');
		s.edit('x');
		await vi.advanceTimersByTimeAsync(1000);
		b.calls[0].done(false);
		await settle();
		expect(seen.at(-1)).toBe('error');
		await vi.advanceTimersByTimeAsync(5000);
		expect(b.calls).toHaveLength(1);
		void s.flush();
		expect(b.calls).toHaveLength(2);
	});

	it('after dispose a rejected write is silent (deleted workspace)', async () => {
		const b = backend();
		const seen: string[] = [];
		const s = b.make('gone/n', { onStatus: (v) => seen.push(v) });
		s.setSaved('');
		s.edit('x');
		const n = seen.length;
		void s.dispose();
		b.calls[0].done(false);
		await settle();
		expect(seen.length).toBe(n);
	});

	it('does not write before load or when nothing changed', async () => {
		const b = backend();
		const s = b.make('w/a');
		void s.flush();
		s.setSaved('same');
		void s.flush();
		expect(b.calls).toHaveLength(0);
	});
});

describe('caret clamp', () => {
	it('keeps the selection when the text grows', () => {
		expect(clampSelection(3, 5, 20)).toEqual([3, 5]);
	});
	it('pulls it back inside a shorter text', () => {
		expect(clampSelection(8, 12, 6)).toEqual([6, 6]);
		expect(clampSelection(2, 12, 6)).toEqual([2, 6]);
	});
	it('never goes negative or inverted', () => {
		expect(clampSelection(-3, -1, 6)).toEqual([0, 0]);
		expect(clampSelection(4, 1, 6)).toEqual([4, 4]);
	});
});

describe('limit counter', () => {
	it('is hidden until 90 % of the limit', () => {
		expect(NOTE_LIMIT).toBe(20_000);
		expect(COUNTER_FROM).toBe(18_000);
		expect(showCounter(0)).toBe(false);
		expect(showCounter(COUNTER_FROM - 1)).toBe(false);
		expect(showCounter(COUNTER_FROM)).toBe(true);
	});
	it('flags the limit itself', () => {
		expect(atLimit(NOTE_LIMIT - 1)).toBe(false);
		expect(atLimit(NOTE_LIMIT)).toBe(true);
	});
	it('formats used / limit', () => {
		expect(counterText(18_500, 'en')).toBe('18,500 / 20,000');
	});
});
