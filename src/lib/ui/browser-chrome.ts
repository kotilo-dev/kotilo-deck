/**
 * The deck is an app, not a web page: in production builds the webview's own browser UI is
 * switched off — the right-click menu (Back, Refresh, Save as, Print, More tools) and the
 * reload / print / find / devtools / zoom shortcuts. Dev builds keep both for debugging.
 */

/** Editable targets keep their native menu (copy / paste in a text field). */
function editable(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	return !!target.closest('input, textarea, [contenteditable=""], [contenteditable="true"]');
}

/** True for browser shortcuts the deck never uses itself (reload, print, find, save, devtools, zoom). */
export function isBrowserShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): boolean {
	// Chromium sends key-less synthetic keydowns (autofill).
	if (typeof e.key !== 'string') return false;
	const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	if (key === 'F3' || key === 'F5' || key === 'F7' || key === 'F12' || key === 'BrowserRefresh') return true;
	// Alt+←/→ is history navigation; Ctrl+Alt+←/→ is the deck's own workspace cycle, so keep it.
	if (e.altKey && !e.ctrlKey && !e.metaKey && (key === 'ArrowLeft' || key === 'ArrowRight')) return true;
	if (key === 'BrowserBack' || key === 'BrowserForward') return true;
	if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
	// Shifted: devtools (I, J, C), hard reload (R), find previous (G), system print (P), zoom in (+).
	if (e.shiftKey) return ['i', 'j', 'c', 'r', 'g', 'p', '+'].includes(key);
	return ['r', 'p', 's', 'f', 'g', 'u', '+', '=', '-', '0'].includes(key);
}

/**
 * Installs the guards on this document; returns the cleanup. No-op in dev builds.
 * The deck page's own keydown handler skips `defaultPrevented` events, so a key listed in
 * `isBrowserShortcut` can never be an app shortcut too.
 */
export function lockBrowserChrome(doc: Document = document, enabled = import.meta.env.PROD): () => void {
	if (!enabled) return () => {};
	const onMenu = (e: MouseEvent) => {
		if (!editable(e.target)) e.preventDefault();
	};
	const onKey = (e: KeyboardEvent) => {
		if (isBrowserShortcut(e)) e.preventDefault();
	};
	doc.addEventListener('contextmenu', onMenu);
	doc.addEventListener('keydown', onKey);
	return () => {
		doc.removeEventListener('contextmenu', onMenu);
		doc.removeEventListener('keydown', onKey);
	};
}
