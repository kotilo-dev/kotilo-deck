<script lang="ts">
	import '../app.css';
	import { applyTheme, getTheme, DEFAULT_THEME_ID } from '#lib/theme/index.ts';
	import { onMount } from 'svelte';
	import { lockBrowserChrome } from '#lib/ui/browser-chrome.ts';
	import { isTauri } from '#lib/ipc/index.ts';

	let { children } = $props();

	applyTheme(getTheme(DEFAULT_THEME_ID));
	// Deck and Settings windows: no webview right-click menu or reload/print keys in release builds.
	// Only inside Tauri: a LAN tablet or ?demo runs in a real browser, where F5 and zoom must work.
	onMount(() => (isTauri() ? lockBrowserChrome() : undefined));
</script>

{@render children()}
