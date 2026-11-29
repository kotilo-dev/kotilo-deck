/**
 * Pure helpers for the Mic widget. Throttle, optimistic values, percent conversion and the device
 * select rule are shared with Volume (same hold/throttle behaviour, same 0–1 ↔ percent rules).
 */
import type { AudioDevice } from '#lib/ipc/index.ts';

export { canPickDevice, createOptimistic, createThrottle, fromPct, toPct } from '../volume/logic';

/** Id of the default capture device, or null when none is flagged (never invents one). */
export const defaultDeviceId = (devices: readonly AudioDevice[]): string | null =>
	devices.find((d) => d.isDefault)?.id ?? null;

/** Display name of the device with `id`; falls back to the default device, then to ''. */
export function deviceName(devices: readonly AudioDevice[], id: string | null): string {
	return (devices.find((d) => d.id === id) ?? devices.find((d) => d.isDefault))?.name ?? '';
}

/** i18n key suffix of the toggle's action label: "Mute microphone" while live, "Unmute microphone" while muted. */
export const muteActionKey = (muted: boolean): 'mute' | 'unmute' => (muted ? 'unmute' : 'mute');

/** i18n key suffix of the state text shown next to the glyph (never colour only). */
export const statusKey = (muted: boolean): 'muted' | 'live' => (muted ? 'muted' : 'live');

/** What the card shows for a given device list: usable, nothing at all, or devices but no default. */
export type DeviceStatus = 'ready' | 'none' | 'noDefault';
export const deviceStatus = (devices: readonly AudioDevice[]): DeviceStatus =>
	devices.length === 0 ? 'none' : defaultDeviceId(devices) === null ? 'noDefault' : 'ready';

/** Anything with a local value that can be dropped (the shared Optimistic). */
interface Droppable<T> {
	readonly active: boolean;
	value(remote: T): T;
	dispose(): void;
}

/**
 * A pushed state is the truth for values the user does not hold (mute key on the keyboard, another
 * app): if it disagrees with the optimistic value, drop the optimistic one. Returns true if dropped.
 */
export function remoteWins<T>(opt: Droppable<T>, remote: T): boolean {
	if (!opt.active || opt.value(remote) === remote) return false;
	opt.dispose();
	return true;
}

/**
 * Orders `micState()` fetches against `mic://state` events: a fetch result is stale when an event
 * arrived after the fetch started (the event is newer), so it must be ignored.
 */
export function createFetchGuard() {
	let seq = 0;
	return {
		/** Call for every pushed event. */
		event(): void {
			seq++;
		},
		/** Call when a fetch starts; the returned check is true while its result is still current. */
		begin(): () => boolean {
			const at = seq;
			return () => seq === at;
		}
	};
}
