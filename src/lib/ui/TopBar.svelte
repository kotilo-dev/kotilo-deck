<script lang="ts">
	/** Deck top bar, 56 px (DESIGN §4.2). Normal and edit variants. */
	import { tick } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import { approvals } from '#lib/companion/index.ts';
	import { layout, nextDensity } from '#lib/grid/index.ts';
	import Icon from './Icon.svelte';
	import Mark from './Mark.svelte';
	import Popover from './Popover.svelte';
	import ThemePicker from './ThemePicker.svelte';
	import WorkspaceMenu from './WorkspaceMenu.svelte';
	import WorkspaceSwitcher from './WorkspaceSwitcher.svelte';
	import { fmtSize, getDeck, removeWithUndo, unplacedText, widgetName } from './deck.svelte';
	import { canOpenSettings, companionText, companionView, openSettingsAt } from './companion.svelte';

	const deck = getDeck();
	const { store, ui } = deck;
	const companion = ui.companion;
	const ws = $derived(store.active);
	const view = $derived(companionView(store.settings.companion.enabled, companion.status));
	const text = $derived(companionText(view, companion.status));
	/** On a LAN tablet the status is shown but can't open Settings (they live on the host). */
	const linkSettings = canOpenSettings();
	/** Pending approvals, including one in its undo window (0 while disconnected). */
	const waiting = $derived(approvals.open.length);
	const waitingText = $derived(waiting > 0 ? t('shell.approvals.waiting', { n: waiting }) : '');

	function openCompanion() {
		void openSettingsAt('companion').catch((e) => ui.say(String(e), 'warning'));
	}

	function openSettings() {
		void openSettingsAt().catch((e) => ui.say(String(e), 'warning'));
	}

	const unplaced = $derived(ws ? layout(ws.widgets, ws.grid).unplaced : []);
	let hiddenMenu = $state<HTMLDivElement>();

	/** Hidden (unplaced) widgets can't be dragged to the trash: remove them from the list instead (Undo as usual). */
	function removeHidden(instance: string) {
		const last = unplaced.length <= 1;
		if (last) hiddenMenu?.hidePopover();
		removeWithUndo(deck, instance);
		// The row (or the whole list) is gone: keep focus somewhere useful for keyboard users.
		if (last) document.querySelector<HTMLElement>('.deck-grid')?.focus();
		else hiddenMenu?.querySelector<HTMLElement>('button')?.focus();
	}
	/** Overlay mode is a borderless normal window: the empty parts of the top bar move it. */
	const drag = $derived(store.settings.displayMode === 'overlay' ? true : undefined);

	function cycleDensity() {
		if (!ws) return;
		const lost = store.setGrid(nextDensity(ws.grid, window.innerWidth, window.innerHeight));
		if (lost.length > 0) {
			const names = lost.map((id) => widgetName(ws.widgets.find((w) => w.instance === id)?.widget ?? id));
			// The toast is the obvious thing to tap: its action opens the same list as the top-bar notice.
			ui.say(unplacedText(names), 'warning', 6000, { label: t('shell.edit.hiddenShow'), run: showHidden });
		} else if (unplaced.length === 0) {
			// Everything fits again: an earlier "doesn't fit" toast would point at nothing.
			ui.dismiss();
		}
	}

	/** Opens the hidden-widgets list (re-entering edit mode if needed) and focuses its first row. */
	async function showHidden() {
		if (!ui.editing && !ui.enterEdit()) return;
		await tick();
		if (!hiddenMenu) return; // nothing is hidden any more
		hiddenMenu.showPopover();
		hiddenMenu.querySelector<HTMLElement>('button')?.focus();
	}
</script>

{#if !ui.editing}
	<header class="bar" data-tauri-drag-region={drag}>
		<div class="side start" data-tauri-drag-region={drag}>
			<span class="brand-pill k-bar-pill" data-tauri-drag-region={drag}>
				<Mark />
				<span class="brand" data-tauri-drag-region={drag}>{t('shell.appName')}</span>
			</span>
		</div>
		<div class="center" data-tauri-drag-region={drag}>
			<WorkspaceSwitcher />
		</div>
		<div class="side end" data-tauri-drag-region={drag}>
			<span class="k-sr-only" role="status">{waitingText}</span>
			{#if waiting > 0}
				<button
					type="button"
					class="waiting k-bar-pill"
					aria-label={t('shell.approvals.open', { status: waitingText })}
					disabled={approvals.undecided.length === 0}
					onclick={() => approvals.review()}
				>
					<span class="dot" aria-hidden="true"></span>
					<span><span class="k-mono">{waiting}</span> {t('shell.approvals.waitingWord')}</span>
				</button>
			{/if}
			{#if linkSettings}
				<button type="button" class="companion k-bar-pill" title={text.title} aria-label={t('shell.topbar.companionOpen', { status: text.title })} onclick={openCompanion}>
					<span class="dot" class:on={view === 'connected'} aria-hidden="true"></span>
					<span class="companion-label">{text.label}</span>
				</button>
			{:else}
				<span class="companion passive k-bar-pill" title={text.title}>
					<span class="dot" class:on={view === 'connected'} aria-hidden="true"></span>
					<span class="companion-label">{text.label}</span>
				</span>
			{/if}
			<!-- On a LAN tablet it stays here: a reflowed layout can't enter edit mode, and Settings are on the host. -->
			{#if !linkSettings}<ThemePicker />{/if}
			{#if linkSettings}
				<button type="button" class="k-btn k-btn-icon k-bar-pill" aria-label={t('shell.topbar.settings')} title={t('shell.topbar.settings')} onclick={openSettings}>
					<Icon name="gear" size={18} />
				</button>
			{/if}
			<button type="button" class="k-btn k-btn-icon k-bar-pill" aria-label={t('shell.topbar.edit')} title={t('shell.topbar.edit')} onclick={() => ui.enterEdit()}>
				<Icon name="edit" size={18} />
			</button>
		</div>
	</header>
{:else}
	<header class="bar editing">
		<div class="side start">
			<WorkspaceMenu />
			{#if ws}
				<button type="button" class="density" aria-label={t('shell.edit.density', { cols: ws.grid.cols, rows: ws.grid.rows })} onclick={cycleDensity}>
					<span class="k-mono">{ws.grid.cols} × {ws.grid.rows}</span>
				</button>
			{/if}
			{#if linkSettings}<ThemePicker align="start" />{/if}
		</div>
		<p class="hint" class:warn={unplaced.length > 0} aria-live="polite">
			{#if unplaced.length > 0}
				<button type="button" class="hidden-trigger" popovertarget="k-hidden-menu" aria-haspopup="dialog">
					<Icon name="alert" size={16} />
					<span class="hidden-text">{unplacedText(unplaced.map((w) => widgetName(w.widget)))}</span>
					<Icon name="chevronDown" size={16} />
				</button>
			{:else}
				{t('shell.edit.hint')}
				<span class="k-sr-only">{t('shell.edit.hintKeys')}</span>
			{/if}
		</p>
		{#if unplaced.length > 0}
			<Popover id="k-hidden-menu" label={t('shell.edit.hiddenTitle')} align="center" width={300} bind:el={hiddenMenu}>
				<p class="hidden-help">{t('shell.edit.hiddenHelp')}</p>
				<ul class="hidden-list">
					{#each unplaced as w (w.instance)}
						<li class="hidden-row">
							<span class="hidden-name">{widgetName(w.widget)}</span>
							<span class="hidden-size k-mono">{fmtSize(w)}</span>
							<button
								type="button"
								class="k-btn k-btn-icon hidden-remove"
								aria-label={t('shell.edit.hiddenRemove', { name: widgetName(w.widget) })}
								title={t('shell.edit.hiddenRemove', { name: widgetName(w.widget) })}
								onclick={() => removeHidden(w.instance)}
							>
								<Icon name="trash" size={16} />
							</button>
						</li>
					{/each}
				</ul>
			</Popover>
		{/if}
		<div class="side end">
			<button type="button" class="k-btn add" aria-expanded={ui.drawerOpen} aria-controls="k-drawer" onclick={() => (ui.drawerOpen = !ui.drawerOpen)}>
				<Icon name="plus" size={16} stroke={2.4} />{t('shell.edit.addWidget')}
			</button>
			<button type="button" class="k-btn k-btn-primary" onclick={() => ui.exitEdit()}>{t('shell.edit.done')}</button>
		</div>
	</header>
{/if}

<style>
	.bar {
		box-sizing: border-box;
		height: 56px;
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 0 24px;
		border-bottom: 1px solid transparent;
	}
	.bar.editing {
		border-bottom-color: var(--k-border);
	}
	.side {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 220px;
	}
	.side.end {
		justify-content: flex-end;
		gap: 14px;
	}
	.editing .side.end {
		gap: 10px;
	}
	.editing .side {
		min-width: 0;
		flex: none;
	}
	.center {
		display: flex;
		justify-content: center;
		min-width: 0;
		flex: 0 1 auto;
	}
	.brand-pill {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	/* Glass look (DESIGN §4.5): brand and companion status sit in glass pills, not on the bare wallpaper. */
	:global(html[data-look='glass']) .brand-pill {
		box-sizing: border-box;
		min-height: 44px;
		padding: 0 16px 0 12px;
		border-radius: 14px;
	}
	:global(html[data-look='glass']) .companion {
		margin: 0;
		padding: 0 14px;
		border-radius: 12px;
	}
	.brand {
		font-size: 14px;
		font-weight: 600;
		letter-spacing: 0.01em;
		white-space: nowrap;
	}
	/* Status, not a control in look: no border; still a 44 px tap target that opens Settings ▸ Companion. */
	.companion {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
		min-width: 44px;
		padding: 0 6px;
		margin: 0 -6px;
		justify-content: center;
		border: 0;
		border-radius: 10px;
		background: transparent;
		font-family: inherit;
		font-size: 12px;
		color: var(--k-text-muted);
		white-space: nowrap;
		cursor: pointer;
	}
	.companion:hover {
		color: var(--k-text);
	}
	.companion.passive {
		cursor: default;
	}
	.companion.passive:hover {
		color: var(--k-text-muted);
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--k-border);
	}
	.dot.on {
		background: var(--k-success);
	}
	/* Approvals waiting: the Agent Status colour (DESIGN §5.10). Never blinks, never collapses. */
	.waiting {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex: none;
		min-height: 44px;
		padding: 0 14px;
		border: 1px solid var(--k-danger);
		border-radius: 999px;
		background: transparent;
		color: color-mix(in srgb, var(--k-danger) 35%, var(--k-text));
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
	}
	:global(html[data-look='glass']) .waiting {
		border-color: var(--k-danger);
	}
	.waiting .dot {
		background: var(--k-danger);
	}
	.density {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		min-width: 44px;
		padding: 0 10px;
		border: 1px solid var(--k-border);
		border-radius: 10px;
		background: transparent;
		color: var(--k-text-muted);
		font-size: 12px;
	}
	.density:hover {
		color: var(--k-text);
	}
	.hint {
		flex: 1;
		min-width: 0;
		margin: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		font-size: 12px;
		color: var(--k-text-muted);
		text-align: center;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.hint.warn {
		/* Raw warning fails 4.5:1 on light bg (Latte ≈ 2.3:1); same mix the widgets use. */
		color: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
	}
	.hidden-trigger {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		max-width: 100%;
		min-height: 44px;
		padding: 0 10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: inherit;
		font-size: 12px;
	}
	.hidden-trigger:hover {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}
	.hidden-trigger :global(svg) {
		flex: none;
	}
	.hidden-text {
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.hidden-help {
		margin: 4px 8px 8px;
		font-size: 12px;
		color: var(--k-text-muted);
	}
	.hidden-list {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.hidden-row {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 0 0 0 12px;
		border-radius: 10px;
	}
	.hidden-row:hover {
		background: var(--k-surface);
	}
	.hidden-name {
		flex: 1;
		min-width: 0;
		font-size: 13px;
		font-weight: 600;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.hidden-size {
		font-size: 11px;
		color: var(--k-text-muted);
	}
	.hidden-remove {
		border-color: transparent;
		color: var(--k-danger);
	}
	.add {
		font-weight: 500;
	}
	/* Below 1100 px wide: drop the companion label first (the dot stays). */
	@media (max-width: 1099px) {
		.companion-label {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0 0 0 0);
		}
		.side {
			min-width: 0;
			flex: none;
		}
	}
	/* Portrait 600 px: the mark alone; the workspace pills scroll in what is left. */
	@media (max-width: 760px) {
		.bar {
			gap: 10px;
			padding: 0 12px;
		}
		.bar:not(.editing) .side.end {
			gap: 8px;
		}
		.brand {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0 0 0 0);
		}
	}
</style>
