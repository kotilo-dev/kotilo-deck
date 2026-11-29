/** Note widget logic: autosave state machine, remote-apply rule, limit counter, caret clamp. Pure, tested. */

/** Backend limit (chars); mirrors `NOTE_MAX_CHARS` in `#lib/ipc/index.ts` (kept local so tests need no IPC mock). */
export const NOTE_LIMIT = 20_000;
/** Autosave fires this long after the last keystroke. */
export const SAVE_DELAY_MS = 1000;
/** The character counter appears from this length on (90 % of the limit). */
export const COUNTER_FROM = 18_000;

/** idle: nothing to say · dirty: edits waiting for the timer · saving: write in flight · saved · error. */
export type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
export type SaveEvent = 'edit' | 'start' | 'ok' | 'fail' | 'reset';

/**
 * Header status transitions. An edit during a write goes back to `dirty` (the write that is already
 * in flight reports `ok`, but the newer text still needs saving, so `ok` must not hide that).
 */
export function nextStatus(state: SaveStatus, event: SaveEvent, hasNewerEdits = false): SaveStatus {
	switch (event) {
		case 'edit':
			return 'dirty';
		case 'start':
			return 'saving';
		case 'ok':
			return hasNewerEdits ? 'dirty' : 'saved';
		case 'fail':
			return 'error';
		case 'reset':
			return 'idle';
	}
}

/** What the header meta shows; null = nothing. `dirty` already reads "Saving…" (the save is pending). */
export function statusLabelKey(status: SaveStatus): 'saving' | 'saved' | 'saveFailed' | null {
	if (status === 'dirty' || status === 'saving') return 'saving';
	if (status === 'saved') return 'saved';
	if (status === 'error') return 'saveFailed';
	return null;
}

/** Text that still has to be written. */
export const isDirty = (text: string, saved: string): boolean => text !== saved;

/**
 * Whether to start a write now. Never two writes at once (the next one starts when the current one
 * ends); nothing to write when the text equals what was last saved.
 */
export function shouldSave(o: { text: string; saved: string; inFlight: boolean; loaded: boolean }): boolean {
	return o.loaded && !o.inFlight && isDirty(o.text, o.saved);
}

/**
 * Apply an incoming `note://changed`? Only when it is not older than what we know, differs from what is
 * shown, and there are no unsaved local edits. `dirty` means "text not yet saved OR a write in flight":
 * both keep the local text (last write wins when the save lands), focused or not.
 */
export function shouldApplyRemote(o: { dirty: boolean; localText: string; remoteText: string; remoteAt: number; knownAt: number }): boolean {
	if (o.remoteAt < o.knownAt) return false;
	if (o.remoteText === o.localText) return false;
	return !o.dirty;
}

/** Keeps a caret/selection valid (and where it was) after the text length changed under it. */
export function clampSelection(start: number, end: number, length: number): [number, number] {
	const s = Math.min(Math.max(0, start), length);
	return [s, Math.min(Math.max(s, end), length)];
}

/** The counter shows only near the limit. */
export const showCounter = (length: number): boolean => length >= COUNTER_FROM;
export const atLimit = (length: number): boolean => length >= NOTE_LIMIT;
export const counterText = (length: number, locale?: string): string =>
	`${length.toLocaleString(locale)} / ${NOTE_LIMIT.toLocaleString(locale)}`;

export interface SaverOptions {
	/** Writes one text under the key captured by the caller; resolves with the stored note (null = deleted). */
	write: (text: string) => Promise<{ updatedAt: number } | null>;
	/** UI hooks; silenced after `dispose()` (a widget that is gone shows nothing, not even errors). */
	onStatus?: (status: SaveStatus) => void;
	onSaved?: (note: { updatedAt: number } | null) => void;
	delay?: number;
}

/**
 * Autosave controller for ONE (workspace, instance). Debounced `edit`, one write at a time, and a write
 * that ends with newer text chains the next one for the same key, even after the widget moved on
 * (`dispose`): typing during a write is never dropped. `flush` while a write is in flight is remembered
 * and written as soon as that write ends.
 */
export function createSaver(opts: SaverOptions) {
	const delay = opts.delay ?? SAVE_DELAY_MS;
	let text = '';
	let saved = '';
	let loaded = false;
	let inFlight = false;
	let flushRequested = false;
	let disposed = false;
	let status: SaveStatus = 'idle';
	let timer: ReturnType<typeof setTimeout> | null = null;

	const setStatus = (next: SaveStatus) => {
		status = next;
		if (!disposed) opts.onStatus?.(next);
	};
	const clearTimer = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	};
	const schedule = () => {
		clearTimer();
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, delay);
	};

	async function flush(): Promise<void> {
		clearTimer();
		if (!loaded || !isDirty(text, saved)) return;
		if (inFlight) {
			flushRequested = true;
			return;
		}
		const sent = text;
		inFlight = true;
		flushRequested = false;
		setStatus(nextStatus(status, 'start'));
		try {
			const note = await opts.write(sent);
			saved = sent;
			if (!disposed) opts.onSaved?.(note);
			inFlight = false;
			setStatus(nextStatus(status, 'ok', isDirty(text, saved)));
		} catch {
			inFlight = false;
			setStatus(nextStatus(status, 'fail'));
			return;
		}
		if (isDirty(text, saved)) {
			if (flushRequested || disposed) await flush();
			else if (timer === null) schedule();
		}
	}

	return {
		/** The backend text after load (or an adopted remote text): nothing to save. */
		setSaved(next: string) {
			clearTimer();
			text = saved = next;
			loaded = true;
			setStatus('idle');
		},
		edit(next: string) {
			text = next;
			setStatus(nextStatus(status, 'edit'));
			schedule();
		},
		flush,
		/** Unsaved text or a write in flight: a remote update must not overwrite the local text. */
		hasUnsaved: () => inFlight || isDirty(text, saved),
		/** Unmount / workspace switch: write what is left, silently. */
		dispose() {
			disposed = true;
			return flush();
		},
		get status() {
			return status;
		}
	};
}

export type Saver = ReturnType<typeof createSaver>;
