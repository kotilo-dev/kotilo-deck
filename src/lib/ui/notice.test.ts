import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeckUi } from './deck.svelte';

describe('DeckUi notices', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('clears a notice when its duration ends', () => {
		const ui = new DeckUi();
		ui.say('Saved', 'info', 4000);
		expect(ui.notice?.text).toBe('Saved');
		vi.advanceTimersByTime(3999);
		expect(ui.notice).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(ui.notice).toBeNull();
	});

	it('a newer notice replaces the old one and keeps its own full duration', () => {
		const ui = new DeckUi();
		ui.say('First', 'info', 4000);
		vi.advanceTimersByTime(3000);
		ui.say('Second', 'warning', 4000);
		vi.advanceTimersByTime(1500);
		expect(ui.notice?.text).toBe('Second');
		vi.advanceTimersByTime(2500);
		expect(ui.notice).toBeNull();
	});

	it('dismiss() clears at once and runAction() runs the action once', () => {
		const ui = new DeckUi();
		const run = vi.fn();
		ui.say('Removed', 'info', 5000, { label: 'Undo', run });
		expect(ui.runAction()).toBe(true);
		expect(run).toHaveBeenCalledOnce();
		expect(ui.notice).toBeNull();
		expect(ui.runAction()).toBe(false);
		ui.say('Other');
		ui.dismiss();
		expect(ui.notice).toBeNull();
	});

	it('Ctrl+Z (undoOnly) runs an Undo action but not a tap-only one like "Show"', () => {
		const ui = new DeckUi();
		const show = vi.fn();
		ui.say('2 widgets don’t fit', 'warning', 6000, { label: 'Show', run: show });
		expect(ui.runAction(true)).toBe(false);
		expect(show).not.toHaveBeenCalled();
		expect(ui.notice).not.toBeNull();
		const undo = vi.fn();
		ui.say('Removed', 'info', 5000, { label: 'Undo', run: undo, undo: true });
		expect(ui.runAction(true)).toBe(true);
		expect(undo).toHaveBeenCalledOnce();
	});

	it('two notices in the same millisecond get distinct ids (the view re-keys on id)', () => {
		const ui = new DeckUi();
		ui.say('A');
		const first = ui.notice?.id;
		ui.say('B');
		expect(ui.notice?.id).not.toBe(first);
	});
});
