import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDrawerSide, DeckUi } from './deck.svelte';

const VW = 1920;
const W = 340;

describe('clearDrawerSide', () => {
	it('stays put when the card is clear of the drawer', () => {
		expect(clearDrawerSide('right', { left: 100, right: 500 }, VW, W)).toBeNull();
		expect(clearDrawerSide('left', { left: 400, right: 900 }, VW, W)).toBeNull();
	});

	it('moves to the other edge when the card is under the drawer', () => {
		expect(clearDrawerSide('right', { left: 1500, right: 1900 }, VW, W)).toBe('left');
		expect(clearDrawerSide('left', { left: 10, right: 400 }, VW, W)).toBe('right');
	});

	it('counts a partial overlap as covered', () => {
		expect(clearDrawerSide('right', { left: 1200, right: 1600 }, VW, W)).toBe('left');
	});

	it('stays put when the card is too wide to clear either edge', () => {
		expect(clearDrawerSide('right', { left: 0, right: VW }, VW, W)).toBeNull();
	});
});

describe('DeckUi drawer side', () => {
	afterEach(() => vi.unstubAllGlobals());

	function stubStorage(initial: Record<string, string> = {}) {
		const data = new Map(Object.entries(initial));
		vi.stubGlobal('localStorage', {
			getItem: (k: string) => data.get(k) ?? null,
			setItem: (k: string, v: string) => void data.set(k, v)
		});
		return data;
	}

	it('defaults to the right edge', () => {
		stubStorage();
		expect(new DeckUi().drawerSide).toBe('right');
	});

	it('loads a saved left edge', () => {
		stubStorage({ 'kotilo-deck:drawerSide': 'left' });
		expect(new DeckUi().drawerSide).toBe('left');
	});

	it('saves only when asked to remember', () => {
		const data = stubStorage();
		const ui = new DeckUi();
		ui.setDrawerSide('left');
		expect(ui.drawerSide).toBe('left');
		expect(data.has('kotilo-deck:drawerSide')).toBe(false);
		ui.setDrawerSide('left', true);
		expect(data.get('kotilo-deck:drawerSide')).toBe('left');
	});

	it('survives blocked storage', () => {
		vi.stubGlobal('localStorage', {
			getItem: () => {
				throw new Error('blocked');
			},
			setItem: () => {
				throw new Error('blocked');
			}
		});
		const ui = new DeckUi();
		expect(ui.drawerSide).toBe('right');
		expect(() => ui.setDrawerSide('left', true)).not.toThrow();
	});
});
