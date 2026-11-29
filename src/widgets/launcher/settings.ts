import type { Appearance } from '#lib/ipc/index.ts';

/** The shortcuts themselves live in the backend (launcher_list / launcher_save), never here. */
export interface LauncherSettings {
	appearance?: Appearance;
}

export const defaults: LauncherSettings = {};
