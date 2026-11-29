import type { Appearance } from '#lib/ipc/index.ts';
import type { SlotValue } from './logic';

export interface SystemSettings {
	/** Percent; a metric above it for 3 consecutive samples turns the warning on. */
	threshold: number;
	/** The six metric slots, in order. Duplicates show once, unavailable metrics are hidden. */
	slot1: SlotValue;
	slot2: SlotValue;
	slot3: SlotValue;
	slot4: SlotValue;
	slot5: SlotValue;
	slot6: SlotValue;
	/** Battery percent below which a discharging battery warns. */
	batteryLow: number;
	appearance?: Appearance;
}

export const defaults: SystemSettings = {
	threshold: 85,
	slot1: 'cpu',
	slot2: 'memory',
	slot3: 'gpu',
	slot4: 'none',
	slot5: 'none',
	slot6: 'none',
	batteryLow: 20
};
