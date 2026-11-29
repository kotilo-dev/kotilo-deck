import type { Appearance } from '#lib/ipc/index.ts';

export interface MicSettings {
	/** 2×2: the input-device radio list. */
	devicePicker: boolean;
	appearance?: Appearance;
}

export const defaults: MicSettings = {
	devicePicker: true
};
