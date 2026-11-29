import type { Appearance } from '#lib/ipc/index.ts';

export interface MicSettings {
	/** Device `<select>` (2×1 and 2×2); off, or with a single device, the name shows as plain text. */
	devicePicker: boolean;
	appearance?: Appearance;
}

export const defaults: MicSettings = {
	devicePicker: true
};
