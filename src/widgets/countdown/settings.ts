import type { Appearance } from '#lib/ipc/index.ts';

export type Repeat = 'none' | 'weekly' | 'yearly';

/** The backend notifier reads exactly `target`, `notify` and `repeat` from the workspace JSON. */
export interface CountdownSettings {
	title: string;
	/** Local wall time "YYYY-MM-DDTHH:mm"; "" = not set. */
	target: string;
	notify: boolean;
	repeat: Repeat;
	appearance?: Appearance;
}

export const defaults: CountdownSettings = {
	title: '',
	target: '',
	notify: true,
	repeat: 'none'
};
