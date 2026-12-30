/**
 * Reading size per monitor (DESIGN §7, APPROVALS-AND-SCALE §7.1). The backend zooms the deck webview
 * (`apply_zoom` in `src-tauri/src/window.rs`); the same limit is computed here only to disable steps.
 */
export const READING_SIZES = [0.9, 1, 1.15, 1.3, 1.5] as const;

/** The smallest screen the cards are designed for: below it the 2×1 cards clip.
 * Smallest layout viewport (long × short side, CSS px) a larger step may leave. Mirrors `ZOOM_MIN` in window.rs. */
export const MIN_VIEWPORT = { long: 1024, short: 600 };

/** Whether `scale` fits a screen of `width` × `height` physical px at the OS scale `scaleFactor`. */
export function fitsReadingSize(scale: number, m: { width: number; height: number; scaleFactor: number }): boolean {
	if (scale <= 1) return true;
	const f = scale * (m.scaleFactor > 0 ? m.scaleFactor : 1);
	return Math.max(m.width, m.height) / f >= MIN_VIEWPORT.long && Math.min(m.width, m.height) / f >= MIN_VIEWPORT.short;
}

/** The step in effect: the largest one up to the stored value that fits this screen (`fit_zoom` in window.rs). */
export function effectiveReadingSize(stored: number | undefined, m: { width: number; height: number; scaleFactor: number }): number {
	const want = stored ?? 1;
	return [...READING_SIZES].reverse().find((s) => s <= want && fitsReadingSize(s, m)) ?? READING_SIZES[0];
}
