import type { Appearance } from '#lib/ipc/index.ts';

export interface NoteSettings {
	appearance?: Appearance;
}

export const defaults: NoteSettings = {};
