/** Launcher widget logic: slots per size, UI hints that mirror the backend rules, error mapping, editor list ops. Pure, tested. */

export type Kind = 'app' | 'url' | 'folder' | 'file';
export type LauncherSize = '2x1' | '2x2' | '4x2';

/** Backend limit; mirrors `LAUNCHER_MAX_ITEMS` in `#lib/ipc/index.ts` (kept local so tests need no IPC mock). */
export const MAX_ITEMS = 8;
export const LABEL_MAX = 40;
export const KINDS: readonly Kind[] = ['app', 'url', 'folder', 'file'];
/** Icon keys offered in the editor (all exist in `#lib/ui/icons.ts`); the empty choice means "glyph of the kind". */
export const ICON_CHOICES = ['window', 'globe', 'folder', 'file', 'music', 'video', 'image', 'keyboard'] as const;
/** How long the inline error stays on the card. */
export const ERROR_MS = 3000;

/** Buttons each size shows (DESIGN §5.14). */
const SLOTS: Record<LauncherSize, number> = { '2x1': 2, '2x2': 4, '4x2': 8 };
export const slotCount = (size: string): number => (size in SLOTS ? SLOTS[size as LauncherSize] : 0);
/** Columns × rows of the button grid per size. */
export const gridShape = (size: string): { cols: number; rows: number } =>
	size === '2x1' ? { cols: 2, rows: 1 } : size === '4x2' ? { cols: 4, rows: 2 } : { cols: 2, rows: 2 };

export const visibleItems = <T>(items: readonly T[], size: string): T[] => items.slice(0, slotCount(size));
/** How many saved shortcuts this size cannot show. */
export const hiddenCount = (total: number, size: string): number => Math.max(0, total - slotCount(size));

// ── error codes ──
const CODES = ['unknown-workspace', 'too-many', 'bad-label', 'invalid-url', 'not-found', 'blocked-type', 'blocked-path', 'launch-failed'] as const;
export type ErrorCode = (typeof CODES)[number];

/** Pulls the backend code out of whatever a rejected invoke produced (string, Error, or text around the code). */
export function errorCode(e: unknown): ErrorCode | null {
	const text = typeof e === 'string' ? e : e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e);
	return CODES.find((c) => text.includes(c)) ?? null;
}
/** i18n key under `widgets.launcher.errors`; unknown errors map to `generic`. */
export const errorKey = (e: unknown): ErrorCode | 'generic' => errorCode(e) ?? 'generic';

// ── UI hints (the backend is the authority; these only light up the row before saving) ──
/** Documents, pictures and media a "file" shortcut may open (allowlist; everything else is blocked-type). */
export const FILE_EXTENSIONS: readonly string[] = [
	...['pdf', 'txt', 'md', 'csv', 'log', 'json', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'odg', 'epub'],
	...['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic'],
	...['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi']
];
/** Scripts and installers an "app" shortcut must not point at (hint only; the backend decides). */
const APP_BLOCKED_EXT = ['bat', 'cmd', 'com', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'msi', 'msp', 'reg', 'scr', 'sh', 'jar', 'lnk'];

const extensionOf = (target: string): string => {
	const name = target.trim().split(/[\\/]/).pop() ?? '';
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/** File: not on the allowlist. App: a script or installer. Folders have no type. */
export function isBlockedType(target: string, kind: Kind = 'file'): boolean {
	if (kind === 'folder' || kind === 'url') return false;
	const ext = extensionOf(target);
	return kind === 'file' ? !FILE_EXTENSIONS.includes(ext) : APP_BLOCKED_EXT.includes(ext);
}

/** Network or device path: starts with two slashes/backslashes (UNC, `\\?\`, `\\.\`). */
export const isNetworkPath = (target: string): boolean => /^[\\/]{2}/.test(target.trim());

export const isWindows = (): boolean => typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent);

/** Windows only: app/file/folder need a drive-letter path (`C:\` or `C:/`). */
export const hasDriveLetter = (target: string): boolean => /^[a-zA-Z]:[\\/]/.test(target.trim());

export function isHttpUrl(target: string): boolean {
	try {
		const u = new URL(target.trim());
		return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '' && u.username === '' && u.password === '';
	} catch {
		return false;
	}
}

export interface Draft {
	/** Local key for the keyed each-block (not the backend id). */
	key: number;
	label: string;
	kind: Kind;
	target: string;
	icon: string;
}

export type RowError = 'bad-label' | 'invalid-url' | 'not-found' | 'blocked-type' | 'blocked-path';

export function validateRow(r: Pick<Draft, 'label' | 'kind' | 'target'>, windows: boolean = isWindows()): RowError | null {
	const label = r.label.trim();
	if (label === '' || [...label].length > LABEL_MAX) return 'bad-label';
	const target = r.target.trim();
	if (r.kind === 'url') return isHttpUrl(target) ? null : 'invalid-url';
	if (target === '') return 'not-found';
	if (isNetworkPath(target) || (windows && !hasDriveLetter(target))) return 'blocked-path';
	return isBlockedType(target, r.kind) ? 'blocked-type' : null;
}

/** First row with a problem, or null. */
export function firstInvalid(rows: readonly Draft[]): { index: number; code: RowError } | null {
	for (let i = 0; i < rows.length; i++) {
		const code = validateRow(rows[i]);
		if (code) return { index: i, code };
	}
	return null;
}

// ── editor list ops (pure; the component owns the state) ──
let keySeq = 0;
export const newKey = () => ++keySeq;

export const emptyRow = (): Draft => ({ key: newKey(), label: '', kind: 'app', target: '', icon: '' });

export const fromItems = (items: readonly { label: string; kind: Kind; target: string; icon: string | null }[]): Draft[] =>
	items.map((i) => ({ key: newKey(), label: i.label, kind: i.kind, target: i.target, icon: i.icon ?? '' }));

export const canAdd = (rows: readonly unknown[]): boolean => rows.length < MAX_ITEMS;

export function addRow(rows: readonly Draft[]): Draft[] {
	return canAdd(rows) ? [...rows, emptyRow()] : [...rows];
}

export function removeRow(rows: readonly Draft[], index: number): Draft[] {
	return rows.filter((_, i) => i !== index);
}

/** Moves a row one step (dir -1 up, 1 down); out-of-range moves return the list unchanged. */
export function moveRow(rows: readonly Draft[], index: number, dir: -1 | 1): Draft[] {
	const to = index + dir;
	if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return [...rows];
	const next = [...rows];
	[next[index], next[to]] = [next[to], next[index]];
	return next;
}

export const toPayload = (rows: readonly Draft[]) =>
	rows.map((r) => ({
		label: r.label.trim(),
		kind: r.kind,
		target: r.target.trim(),
		...(r.icon ? { icon: r.icon } : {})
	}));

/** Same content as the saved list (Save stays disabled until something changed). */
export const sameAsSaved = (rows: readonly Draft[], saved: readonly Draft[]): boolean =>
	JSON.stringify(toPayload(rows)) === JSON.stringify(toPayload(saved));

/** Glyph of each kind when no icon is chosen (shared by the card and the editor list). */
export const KIND_GLYPH = { app: 'window', url: 'globe', folder: 'folder', file: 'file' } as const;

/**
 * Short form of a target for the compact list row: web addresses lose the scheme and a trailing slash;
 * long values are cut in the middle so the host or file name stays visible (`C:/Users/…/Notepad.exe`).
 */
export function shortenTarget(target: string, max = 40): string {
	let t = target.trim();
	t = t.replace(/^https?:\/\//i, '').replace(/\/$/, '');
	const chars = [...t];
	if (chars.length <= max) return t;
	const name = t.split(/[\\/]/).pop() ?? '';
	const nameLen = [...name].length;
	if (nameLen > 0 && nameLen <= max - 5) {
		const head = chars.slice(0, max - nameLen - 2).join('');
		const sep = t[t.length - nameLen - 1] ?? '/';
		return `${head}…${sep}${name}`;
	}
	const keep = max - 1;
	const front = Math.ceil(keep * 0.6);
	return `${chars.slice(0, front).join('')}…${chars.slice(chars.length - (keep - front)).join('')}`;
}

/** Label suggestion from a picked path (a Notepad.exe path becomes "Notepad"). */
export function labelFromPath(path: string): string {
	const name = path.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
	const dot = name.lastIndexOf('.');
	return (dot > 0 ? name.slice(0, dot) : name).slice(0, LABEL_MAX);
}
