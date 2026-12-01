import type { Capability, SizeKey } from '#lib/ipc/index.ts';

/** `src/widgets/<id>/manifest.json` (SPEC §4.3). */
export interface WidgetManifest {
	id: string;
	name: string;
	/** Icon key understood by the shell's icon set (e.g. "clock", "calendar", "cloud", "cpu"). */
	icon: string;
	sizes: SizeKey[];
	defaultSize: SizeKey;
	capabilities: Capability[];
	multiInstance: boolean;
	/** JSON schema (object with `properties`); the shell renders boolean / enum / number / string fields generically. */
	settings: { type: 'object'; properties: Record<string, SettingSchema> };
	/** Marks companion widgets in the drawer (DESIGN §6). */
	companion?: boolean;
}

/** Built-in widgets only (plugin manifests drop unknown schema keys): sizes ("2x2") a field applies to. */
interface SizedSetting {
	/** The settings sheet shows the field only on these sizes; absent = every size. */
	sizes?: string[];
}

export type SettingSchema =
	| ({ type: 'boolean'; title?: string; default?: boolean } & SizedSetting)
	| ({
			type: 'string';
			title?: string;
			enum?: string[];
			/** Per enum value: the sizes it is offered on; values not listed are offered everywhere. */
			enumSizes?: Record<string, string[]>;
			default?: string;
			/** "time": an "HH:MM" picker; "datetime": a local "YYYY-MM-DDTHH:mm" picker. */
			format?: 'time' | 'datetime';
	  } & SizedSetting)
	| ({ type: 'number'; title?: string; minimum?: number; maximum?: number; step?: number; default?: number } & SizedSetting)
	| { type: 'array' | 'object'; title?: string };

/** Props every `Widget.svelte` receives from the grid. */
export interface WidgetProps<S = Record<string, unknown>> {
	size: SizeKey;
	/** Instance settings merged over `settings.ts` defaults. */
	settings: S;
	instance: string;
	/** Id of the workspace hosting this instance (instance ids are only unique per workspace). */
	workspace: string;
	/** True in edit mode: widgets should pause interactions (no taps, no drag conflicts). */
	editing: boolean;
	/** True when every capability in the manifest is available. */
	available: boolean;
	/**
	 * Merges `patch` into this instance's settings and persists it (same path as the settings sheet, so it also
	 * works from a LAN tablet). Absent for plugins; widgets that do not write settings ignore it.
	 */
	updateSettings?: (patch: Record<string, unknown>) => void;
}

/**
 * Optional `src/widgets/<id>/Settings.svelte` for settings the generic form cannot express
 * (city search, time-zone list). Rendered inside the gear sheet above the generic fields.
 */
export interface WidgetSettingsProps<S = Record<string, unknown>> {
	settings: S;
	onchange: (next: S) => void;
	/** Workspace and instance being edited, for widgets whose data lives in the backend (launcher). */
	workspace: string;
	instance: string;
}
