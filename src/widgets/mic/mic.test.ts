import { describe, expect, it } from 'vitest';
import {
	createFetchGuard,
	createOptimistic,
	defaultDeviceId,
	deviceName,
	deviceRows,
	deviceStatus,
	fromPct,
	muteActionKey,
	remoteWins,
	statusKey,
	toPct
} from './logic';
import { defaults } from './settings';
import manifest from './manifest.json';

const dev = (id: string, isDefault = false) => ({ id, name: id.toUpperCase(), isDefault });

describe('mic labels', () => {
	it('names the action, not the state', () => {
		expect(muteActionKey(false)).toBe('mute');
		expect(muteActionKey(true)).toBe('unmute');
	});

	it('has a text status for both states', () => {
		expect(statusKey(true)).toBe('muted');
		expect(statusKey(false)).toBe('live');
	});
});

describe('mic level', () => {
	it('converts 0–1 to a clamped percent and back', () => {
		expect(toPct(0.74)).toBe(74);
		expect(toPct(1.2)).toBe(100);
		expect(toPct(-1)).toBe(0);
		expect(toPct(Number.NaN)).toBe(0);
		expect(fromPct(74)).toBe(0.74);
		expect(fromPct(130)).toBe(1);
	});
});

describe('mic devices', () => {
	const ds = [dev('a'), dev('b', true), dev('c')];

	it('finds the default device and its name', () => {
		expect(defaultDeviceId(ds)).toBe('b');
		expect(defaultDeviceId([dev('a')])).toBeNull();
		expect(defaultDeviceId([])).toBeNull();
		expect(deviceName(ds, 'c')).toBe('C');
		expect(deviceName(ds, 'gone')).toBe('B');
		expect(deviceName([], null)).toBe('');
	});

	it('lists the selected device first and reserves a "more" slot when they do not fit', () => {
		expect(deviceRows(ds, 'b', 3)).toEqual({ rows: [dev('b', true), dev('a'), dev('c')], more: false });
		expect(deviceRows(ds, 'b', 2)).toEqual({ rows: [dev('b', true)], more: true });
	});
});

describe('mic manifest', () => {
	it('matches DESIGN §5.11', () => {
		expect(manifest.sizes).toEqual(['2x1', '2x2']);
		expect(manifest.defaultSize).toBe('2x1');
		expect(manifest.capabilities).toEqual(['microphone']);
		expect(manifest.multiInstance).toBe(true);
		expect(defaults.devicePicker).toBe(true);
	});
});

describe('device status', () => {
	it('tells no devices from devices without a default', () => {
		expect(deviceStatus([])).toBe('none');
		expect(deviceStatus([dev('a'), dev('b')])).toBe('noDefault');
		expect(deviceStatus([dev('a'), dev('b', true)])).toBe('ready');
	});
});

describe('remoteWins', () => {
	it('drops a local mute that disagrees with the pushed state', () => {
		const o = createOptimistic<boolean>(() => {});
		o.set(true);
		expect(remoteWins(o, false)).toBe(true);
		expect(o.active).toBe(false);
		expect(o.value(false)).toBe(false);
		o.dispose();
	});

	it('keeps a local value that matches, and does nothing without one', () => {
		const o = createOptimistic<boolean>(() => {});
		expect(remoteWins(o, true)).toBe(false);
		o.set(true);
		expect(remoteWins(o, true)).toBe(false);
		expect(o.active).toBe(true);
		o.dispose();
	});
});

describe('createFetchGuard', () => {
	it('accepts a fetch with no event in between', () => {
		const g = createFetchGuard();
		const ok = g.begin();
		expect(ok()).toBe(true);
	});

	it('rejects a fetch that started before a pushed event, accepts the next one', () => {
		const g = createFetchGuard();
		const stale = g.begin();
		g.event();
		expect(stale()).toBe(false);
		const fresh = g.begin();
		expect(fresh()).toBe(true);
	});
});
