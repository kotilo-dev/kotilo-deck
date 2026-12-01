/** Transient deck UI state (not persisted) + registry helpers shared by the shell components. */
import { getContext, setContext } from 'svelte';
import type { Capability, LookStyle, SizeKey, WidgetInstance } from '#lib/ipc/index.ts';
import { t } from '#lib/i18n/index.ts';
import { parseSize, type WidgetDefinition } from '../../widgets/index';
import { allWidgets, builtinWidgets, getWidget, pluginWidgets, type PluginDefinition } from '#lib/plugins/registry.svelte.ts';
import type { Size } from '#lib/grid/index.ts';
import type { WorkspaceStore } from '#lib/workspace/index.ts';
import { CompanionWatch } from './companion.svelte';

export interface NoticeAction {
	label: string;
	run: () => void;
	/** An Undo: Ctrl+Z runs it too. Other actions (e.g. "Show") are tap-only. */
	undo?: boolean;
}

export interface Notice {
	id: number;
	text: string;
	tone: 'info' | 'warning';
	action?: NoticeAction;
}

export type DrawerSide = 'left' | 'right';

const DRAWER_SIDE_KEY = 'kotilo-deck:drawerSide';

function loadDrawerSide(): DrawerSide {
	try {
		return globalThis.localStorage?.getItem(DRAWER_SIDE_KEY) === 'left' ? 'left' : 'right';
	} catch {
		return 'right';
	}
}

/**
 * Which edge the drawer should leave for a card at `card` so the card stays visible, or null to stay put.
 * Only horizontal overlap counts (the drawer is full height); a card too wide to clear either side keeps
 * the current edge.
 */
export function clearDrawerSide(
	side: DrawerSide,
	card: { left: number; right: number },
	viewport: number,
	width: number
): DrawerSide | null {
	const covers = (s: DrawerSide) => (s === 'right' ? card.right > viewport - width : card.left < width);
	if (!covers(side)) return null;
	const other: DrawerSide = side === 'right' ? 'left' : 'right';
	return covers(other) ? null : other;
}

export class DeckUi {
	editing = $state(false);
	drawerOpen = $state(false);
	/** Edge the Add widget drawer docks to; the user's choice is kept per device (DESIGN §6). */
	drawerSide = $state<DrawerSide>(loadDrawerSide());
	/** Instance whose settings sheet is open. */
	settingsFor = $state<string | null>(null);
	/**
	 * Raw, not deep: a notice is replaced, never mutated. A deep $state would hand back a proxy,
	 * so comparing it with the object we assigned never matched and toasts stayed forever.
	 */
	notice = $state.raw<Notice | null>(null);
	/** null until the backend answered, so widgets don't flash "Not available" at boot. */
	capabilities = $state<ReadonlySet<Capability> | null>(null);
	/** Resolved appearance for cards without their own override (written by the deck page). */
	look = $state<{ surfaceOpacity: number; blur: number; look: LookStyle }>({ surfaceOpacity: 0.85, blur: 0, look: 'flat' });
	/** Instance to flash after placing it from the drawer. */
	highlight = $state<string | null>(null);
	reducedMotion = $state(false);
	/** Live companion server status; the page calls `companion.start()` on mount. */
	readonly companion = new CompanionWatch();

	#noticeTimer: ReturnType<typeof setTimeout> | null = null;
	#noticeSeq = 0;
	#highlightTimer: ReturnType<typeof setTimeout> | null = null;

	say(text: string, tone: 'info' | 'warning' = 'info', ms = 4000, action?: NoticeAction) {
		if (this.#noticeTimer) clearTimeout(this.#noticeTimer);
		// A counter, not Date.now(): two toasts in the same millisecond must still re-key the view.
		const id = ++this.#noticeSeq;
		this.notice = { id, text, tone, action };
		this.#noticeTimer = setTimeout(() => {
			if (this.notice?.id === id) this.notice = null;
		}, ms);
	}

	dismiss() {
		if (this.#noticeTimer) clearTimeout(this.#noticeTimer);
		this.notice = null;
	}

	/** Runs the visible toast's action; with `undoOnly` (the Ctrl+Z binding) only an Undo action. */
	runAction(undoOnly = false): boolean {
		const action = this.notice?.action;
		if (!action || (undoOnly && !action.undo)) return false;
		this.dismiss();
		action.run();
		return true;
	}

	/** Docks the drawer to `side`; `remember` keeps it for the next session (the header button does). */
	setDrawerSide(side: DrawerSide, remember = false) {
		this.drawerSide = side;
		if (!remember) return;
		try {
			localStorage.setItem(DRAWER_SIDE_KEY, side);
		} catch {
			// Storage blocked: the choice just lasts for this session.
		}
	}

	flash(instance: string) {
		if (this.#highlightTimer) clearTimeout(this.#highlightTimer);
		this.highlight = instance;
		this.#highlightTimer = setTimeout(() => (this.highlight = null), 1600);
	}

	/** Why edit mode can't open right now (shown as a toast), or null. The deck page wires it to the store. */
	editBlock: () => string | null = () => null;

	/** Enters edit mode unless `editBlock` refuses (then says why); returns whether it did. */
	enterEdit(): boolean {
		const reason = this.editBlock();
		if (reason) {
			this.say(reason);
			return false;
		}
		this.editing = true;
		return true;
	}

	exitEdit() {
		this.editing = false;
		this.drawerOpen = false;
		this.settingsFor = null;
	}

	/** "unknown" while capabilities are still loading and the widget needs some. */
	availability(def: WidgetDefinition | undefined): 'yes' | 'no' | 'unknown' {
		if (!def) return 'no';
		const needs = def.manifest.capabilities;
		if (needs.length === 0) return 'yes';
		const caps = this.capabilities;
		if (caps === null) return 'unknown';
		return needs.every((c) => caps.has(c)) ? 'yes' : 'no';
	}

	available(def: WidgetDefinition | undefined): boolean {
		return this.availability(def) === 'yes';
	}
}

export interface DeckContext {
	store: WorkspaceStore;
	ui: DeckUi;
}

const KEY = Symbol('kotilo-deck');
export const setDeck = (ctx: DeckContext) => setContext(KEY, ctx);
export const getDeck = () => getContext<DeckContext>(KEY);

/** Toast duration for removals with Undo. */
export const UNDO_MS = 5000;

/** Removes a widget instance and offers Undo for 5 s (edit-mode Delete, trash zone, sheet button, hidden list). */
export function removeWithUndo({ store, ui }: DeckContext, instance: string): void {
	const removed = store.removeWidget(instance);
	if (!removed) return;
	const name = widgetName(removed.widget.widget);
	if (ui.settingsFor === instance) ui.settingsFor = null;
	ui.say(t('shell.edit.removed', { name }), 'info', UNDO_MS, {
		label: t('shell.edit.undo'),
		undo: true,
		run: () => {
			if (store.restoreWidget(removed.workspace, removed.widget, removed.hidden)) {
				const back = store.active?.widgets.at(-1)?.instance;
				if (back) ui.flash(back);
			} else {
				ui.say(t('shell.edit.undoNoRoom', { name }), 'warning', 6000);
			}
		}
	});
}

// ── registry helpers ────────────────────────────────────────────────────────

/** Built-in or `ext.*` plugin definition (reactive: plugins come and go at runtime). */
export const definition = (widget: string): WidgetDefinition | undefined => getWidget(widget);

export const sizesOf = (widget: string): Size[] | undefined => getWidget(widget)?.manifest.sizes.map(parseSize);

/** "2×2" (DESIGN size chip). */
export const fmtSize = (s: Size | SizeKey): string => {
	const { w, h } = typeof s === 'string' ? parseSize(s) : s;
	return `${w}×${h}`;
};

const tOr = (key: string, fallback: string) => {
	const v = t(key);
	return v === key ? fallback : v;
};

/** Localised widget name: `widgets.<id>.name`, else the manifest name, else the raw id. */
export const widgetName = (widget: string): string => tOr(`widgets.${widget}.name`, getWidget(widget)?.manifest.name ?? widget);

/** Generic settings label: `widgets.<id>.settings.<key>`, else schema title, else the key. */
export const settingLabel = (widget: string, key: string, title?: string) => tOr(`widgets.${widget}.settings.${key}`, title ?? key);

/** Enum option label: `widgets.<id>.options.<key>.<value>`, else the value. */
export const optionLabel = (widget: string, key: string, value: string) => tOr(`widgets.${widget}.options.${key}.${value}`, value);

/** Whether the settings sheet shows a field for an instance of `size` ("2x1"). */
export const settingApplies = (schema: { sizes?: string[] }, size: string): boolean => !schema.sizes || schema.sizes.includes(size);

/** Enum values offered on `size`; the sheet hides the field when fewer than two are left. */
export const sizeOptions = (schema: { enum?: string[]; enumSizes?: Record<string, string[]> }, size: string): string[] =>
	(schema.enum ?? []).filter((v) => !schema.enumSizes?.[v] || schema.enumSizes[v].includes(size));

export const mergedSettings = (inst: WidgetInstance): Record<string, unknown> => ({
	...(getWidget(inst.widget)?.defaults ?? {}),
	...(inst.settings ?? {})
});

const byName = (a: WidgetDefinition, b: WidgetDefinition) => widgetName(a.manifest.id).localeCompare(widgetName(b.manifest.id));

/** Every placeable widget (built-ins + valid plugins), by localised name. */
export const allDefinitions = (): WidgetDefinition[] => allWidgets().sort(byName);
/** Drawer sections (DESIGN §6): built-ins first, then "External" plugins. */
export const builtinDefinitions = (): WidgetDefinition[] => builtinWidgets().sort(byName);
export const pluginDefinitions = (): PluginDefinition[] => pluginWidgets().sort(byName);

/** Surface opacity a widget gets without its own override (workspace > global setting > theme). */
export const surfaceDefault = (ui: DeckUi): number => ui.look.surfaceOpacity;

/** "2 widgets don't fit this grid: Clock, Weather" (singular/plural). */
export const unplacedText = (names: string[]): string =>
	t(names.length === 1 ? 'shell.edit.unplacedOne' : 'shell.edit.unplaced', { count: names.length, names: names.join(', ') });
