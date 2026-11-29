<script lang="ts">
	import { untrack } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import { hasBackend, launcherLaunch, launcherList, on, type LauncherItem } from '#lib/ipc/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import { isIcon } from '#lib/ui/icons.ts';
	import type { WidgetProps } from '../types';
	import { ERROR_MS, errorKey, gridShape, hiddenCount, slotCount, visibleItems } from './logic';
	import type { LauncherSettings } from './settings';

	let { size, workspace, instance, editing }: WidgetProps<LauncherSettings> = $props();

	const backend = hasBackend();
	const KIND_GLYPH = { app: 'window', url: 'globe', folder: 'folder', file: 'file' } as const;

	let items = $state<LauncherItem[]>([]);
	let loaded = $state(false);
	let failed = $state(false);
	let pressed = $state<number | null>(null);
	let message = $state<string | null>(null);
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	let messageTimer: ReturnType<typeof setTimeout> | undefined;

	const shape = $derived(gridShape(size));
	const shown = $derived(visibleItems(items, size));
	const hidden = $derived(hiddenCount(items.length, size));
	const compact = $derived(size === '2x1');

	const glyph = (item: LauncherItem) => (item.icon && isIcon(item.icon) ? item.icon : KIND_GLYPH[item.kind]);

	let loadSeq = 0;
	async function load(ws: string, inst: string) {
		const seq = ++loadSeq;
		failed = false;
		try {
			const list = await launcherList(ws, inst);
			if (seq !== loadSeq) return;
			items = list;
			loaded = true;
		} catch {
			if (seq !== loadSeq) return;
			failed = true;
		}
	}

	// One effect per (workspace, instance): the grid may reuse this component for the same instance id in another workspace.
	$effect(() => {
		if (!backend) return;
		const ws = workspace;
		const inst = instance;
		untrack(() => {
			loaded = false;
			items = [];
			load(ws, inst);
		});
		let off: (() => void) | null = null;
		let disposed = false;
		on('launcher://changed', (p) => {
			if (p.workspace === ws && p.instance === inst) load(ws, inst);
		}).then(
			(u) => (disposed ? u() : (off = u)),
			() => {}
		);
		return () => {
			disposed = true;
			off?.();
			loadSeq++;
		};
	});

	$effect(() => () => {
		clearTimeout(pressTimer);
		clearTimeout(messageTimer);
	});

	function say(text: string) {
		message = text;
		clearTimeout(messageTimer);
		messageTimer = setTimeout(() => (message = null), ERROR_MS);
	}

	async function launch(item: LauncherItem) {
		if (editing) return;
		pressed = item.id;
		clearTimeout(pressTimer);
		pressTimer = setTimeout(() => (pressed = null), 250);
		try {
			await launcherLaunch(item.id);
		} catch (e) {
			say(t(`widgets.launcher.errors.${errorKey(e)}`, { label: item.label }));
		}
	}
</script>

<section class="k-card launcher" data-size={size} aria-label={t('widgets.launcher.title')}>
	{#if !compact}
		<header class="hdr">
			<span class="title">{t('widgets.launcher.title')}</span>
			<span class="meta">
				{#if hidden > 0}{t('widgets.launcher.more', { count: hidden })}{/if}
			</span>
		</header>
	{/if}

	{#if !backend}
		<div class="state">
			<Icon name="launcher" size={22} />
			<span class="state-text">{t('widgets.launcher.browserPreview')}</span>
		</div>
	{:else if failed}
		<div class="state">
			<span class="state-title">{t('widgets.launcher.error')}</span>
			<button type="button" class="k-btn" disabled={editing} onclick={() => load(workspace, instance)}>{t('widgets.common.retry')}</button>
		</div>
	{:else if !loaded}
		<div class="tiles" style:--cols={shape.cols} style:--rows={shape.rows} aria-busy="true">
			{#each { length: slotCount(size) } as _, i (i)}
				<div class="tile skeleton"></div>
			{/each}
		</div>
	{:else if items.length === 0}
		<div class="state">
			<Icon name="launcher" size={22} />
			<span class="state-text">{t('widgets.launcher.empty')}</span>
		</div>
	{:else}
		<div class="tiles" style:--cols={shape.cols} style:--rows={shape.rows}>
			{#each shown as item (item.id)}
				<button type="button" class="tile" class:pressed={pressed === item.id} tabindex={editing ? -1 : 0} onclick={() => launch(item)}>
					<Icon name={glyph(item)} size={compact ? 22 : 26} />
					<span class="label">{item.label}</span>
				</button>
			{/each}
		</div>
	{/if}

	{#if message}
		<div class="toast" role="status">{message}</div>
	{/if}
</section>

<style>
	.launcher {
		--warn-text: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
		position: relative;
		container-type: size;
		padding: 16px 18px 18px;
		gap: 10px;
		font-family: var(--k-font-ui);
	}
	.launcher[data-size='2x1'] {
		padding: 10px;
	}
	.hdr {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		min-width: 0;
		flex-shrink: 0;
		min-height: 16px;
	}
	.title {
		font-size: var(--k-fs-title);
		font-weight: 600;
	}
	.meta {
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.tiles {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
		grid-template-rows: repeat(var(--rows), minmax(0, 1fr));
		gap: 8px;
	}
	.tile {
		box-sizing: border-box;
		min-width: 44px;
		min-height: 44px;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 6px 8px;
		border: 1px solid var(--k-border);
		border-radius: 12px;
		background: var(--k-bg-alt);
		color: var(--k-text);
		font: inherit;
		cursor: pointer;
		transition:
			background-color 150ms ease,
			border-color 150ms ease,
			transform 100ms ease;
	}
	.tile:hover {
		background: color-mix(in srgb, var(--k-text) 8%, var(--k-bg-alt));
	}
	.tile:active,
	.tile.pressed {
		border-color: var(--k-accent);
		background: color-mix(in srgb, var(--k-accent) 16%, var(--k-bg-alt));
		transform: scale(0.97);
	}
	.tile:focus-visible {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
	.tile :global(svg) {
		flex-shrink: 0;
		color: var(--k-accent);
	}
	.label {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--k-fs-body);
		font-weight: 600;
	}
	.skeleton {
		border-style: dashed;
		opacity: 0.6;
	}

	.toast {
		position: absolute;
		left: 8px;
		right: 8px;
		bottom: 8px;
		padding: 8px 12px;
		border-radius: 10px;
		border: 1px solid var(--k-warning);
		background: var(--k-bg-alt);
		color: var(--warn-text);
		font-size: var(--k-fs-meta);
		line-height: 1.35;
		/* Three lines at most; the card never scrolls. */
		display: -webkit-box;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.state {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		text-align: center;
		color: var(--k-text-muted);
	}
	.state-title {
		font-size: var(--k-fs-body);
		font-weight: 600;
		color: var(--k-text);
	}
	.state-text {
		font-size: 12px;
	}

	@media (prefers-reduced-motion: reduce) {
		.tile {
			transition: none;
		}
		.tile:active,
		.tile.pressed {
			transform: none;
		}
	}
</style>
