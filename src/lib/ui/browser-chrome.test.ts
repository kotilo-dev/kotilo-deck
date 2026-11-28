import { describe, expect, it } from 'vitest';
import { isBrowserShortcut, lockBrowserChrome } from './browser-chrome';

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) => ({
	key: k,
	ctrlKey: false,
	metaKey: false,
	shiftKey: false,
	altKey: false,
	...mods
});

describe('browser chrome lock', () => {
	it('blocks reload, print, find, save, devtools, zoom and history keys', () => {
		for (const k of ['F5', 'F12', 'BrowserRefresh', 'BrowserBack']) expect(isBrowserShortcut(key(k)), k).toBe(true);
		for (const k of ['r', 'R', 'p', 's', 'f', 'u', '+', '-', '0']) expect(isBrowserShortcut(key(k, { ctrlKey: true })), k).toBe(true);
		for (const k of ['F3', 'F7']) expect(isBrowserShortcut(key(k)), k).toBe(true);
		for (const k of ['I', 'G', 'P', '+']) expect(isBrowserShortcut(key(k, { ctrlKey: true, shiftKey: true })), k).toBe(true);
		expect(isBrowserShortcut({ ...key('x'), key: undefined as unknown as string })).toBe(false);
		expect(isBrowserShortcut(key('ArrowLeft', { altKey: true }))).toBe(true);
	});

	it("keeps the deck's own shortcuts and plain typing", () => {
		expect(isBrowserShortcut(key(',', { ctrlKey: true }))).toBe(false); // Settings
		expect(isBrowserShortcut(key('z', { ctrlKey: true }))).toBe(false); // Undo
		expect(isBrowserShortcut(key('ArrowLeft', { ctrlKey: true, altKey: true }))).toBe(false); // workspace cycle
		expect(isBrowserShortcut(key('e'))).toBe(false); // edit mode
		expect(isBrowserShortcut(key('r'))).toBe(false);
		expect(isBrowserShortcut(key('c', { ctrlKey: true }))).toBe(false); // copy
		expect(isBrowserShortcut(key('v', { ctrlKey: true }))).toBe(false); // paste
	});

	it('does nothing when disabled (dev builds)', () => {
		const calls: string[] = [];
		const doc = { addEventListener: (t: string) => calls.push(t), removeEventListener: () => {} } as unknown as Document;
		lockBrowserChrome(doc, false)();
		expect(calls).toEqual([]);
		lockBrowserChrome(doc, true);
		expect(calls).toEqual(['contextmenu', 'keydown']);
	});
});
