import type { Appearance } from '#lib/ipc/index.ts';

export interface VideoSettings {
	/** The address as the user typed it (trimmed); parsed again on every load. */
	url: string;
	appearance?: Appearance;
}

export const defaults: VideoSettings = { url: '' };
