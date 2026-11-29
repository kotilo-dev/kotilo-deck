import type { Appearance } from '#lib/ipc/index.ts';
import type { Reminder } from './logic';

/** The backend scheduler reads exactly `notify` and `items` (title is display only). */
export interface RemindersSettings {
	/** "" = the default title. */
	title: string;
	notify: boolean;
	/** At most 8; edited by the widget's own Settings.svelte. */
	items: Reminder[];
	appearance?: Appearance;
}

export const defaults: RemindersSettings = {
	title: '',
	notify: true,
	items: []
};
