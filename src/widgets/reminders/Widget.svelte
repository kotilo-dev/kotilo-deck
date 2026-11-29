<script lang="ts">
	import { untrack } from 'svelte';
	import { locale, t } from '#lib/i18n/index.ts';
	import { hasBackend, on, remindersBump, remindersCounts } from '#lib/ipc/index.ts';
	import { onDeckVisibility, subscribeTick } from '#lib/time/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import { isIcon } from '#lib/ui/icons.ts';
	import type { WidgetProps } from '../types';
	import {
		clampCount,
		countText,
		dayKey,
		DEFAULT_ICON,
		LONG_PRESS_MS,
		nextFire,
		parseItems,
		pickRows,
		progress,
		reached,
		rowsPerColumn,
		whenText,
		type Reminder
	} from './logic';
	import { defaults, type RemindersSettings } from './settings';

	let { size, settings, workspace, instance, editing }: WidgetProps<RemindersSettings> = $props();

	const backend = hasBackend();
	const uid = `rem-${Math.random().toString(36).slice(2, 8)}`;

	const s = $derived({ ...defaults, ...settings });
	const items = $derived(parseItems(s.items));
	const title = $derived((typeof s.title === 'string' ? s.title.trim() : '') || t('widgets.reminders.title'));

	let counts = $state<Record<string, number>>({});
	let loaded = $state(false);
	let failed = $state(false);
	let now = $state(new Date());
	/** Spoken after each tap (one polite live region per card). */
	let announce = $state('');

	const shown = $derived(pickRows(items, counts, now, size));
	const hidden = $derived(Math.max(0, items.length - shown.length));
	const rows = $derived(rowsPerColumn(shown.length, size));
	/** Rows the text scale is tuned for: a short list is not blown up past three rows' worth. */
	const scale = $derived(Math.max(rows, 3));
	const interactive = $derived(backend && !editing);
	const skeleton = $derived(backend && !loaded && !failed && items.length > 0);

	const iconOf = (item: Reminder) => (item.icon && isIcon(item.icon) ? item.icon : DEFAULT_ICON);

	function view(item: Reminder) {
		const count = counts[item.id] ?? 0;
		const done = reached(item.goal, count);
		const next = nextFire(item.schedule, now);
		return {
			count,
			done,
			text: countText(count, item.goal),
			fill: progress(item.goal, count),
			next: next ? t('widgets.reminders.next', { when: whenText(next, locale, t) }) : '',
			label:
				item.goal > 0
					? t('widgets.reminders.rowLabel', { label: item.label, count, goal: item.goal })
					: t('widgets.reminders.rowLabelNoGoal', { label: item.label, count })
		};
	}

	// ── counts ──
	let loadSeq = 0;
	/** Taps whose answer has not arrived yet, per item: a late answer must not roll back a newer optimistic count. */
	const pending: Record<string, number> = {};
	const pendingOf = (id: string) => pending[id] ?? 0;

	async function load(ws: string, inst: string) {
		const seq = ++loadSeq;
		failed = false;
		try {
			const next = await remindersCounts(ws, inst);
			if (seq !== loadSeq) return;
			// An item with taps in flight keeps its optimistic count (no flicker); the answer to the last tap settles it.
			const merged = { ...next };
			for (const id of Object.keys(pending)) if (pendingOf(id) > 0) merged[id] = counts[id] ?? 0;
			counts = merged;
			loaded = true;
		} catch {
			if (seq !== loadSeq) return;
			failed = true;
		}
	}

	function say(id: string) {
		const item = items.find((i) => i.id === id);
		if (item) announce = view(item).label;
	}

	async function bump(id: string, delta: 1 | -1) {
		if (!interactive) return;
		const before = counts[id] ?? 0;
		if (delta < 0 && before === 0) return;
		counts[id] = clampCount(before + delta);
		say(id);
		pending[id] = pendingOf(id) + 1;
		const ws = workspace;
		const inst = instance;
		try {
			const n = await remindersBump(ws, inst, id, delta);
			if (ws === workspace && inst === instance && pendingOf(id) === 1) {
				counts[id] = n;
				say(id);
			}
		} catch {
			// Roll back by asking the backend what the tally really is.
			if (ws === workspace && inst === instance) void load(ws, inst);
		} finally {
			pending[id] = pendingOf(id) - 1;
		}
	}

	// One effect per (workspace, instance): the grid may reuse this component for the same instance id in another workspace.
	$effect(() => {
		if (!backend) return;
		const ws = workspace;
		const inst = instance;
		untrack(() => {
			loaded = false;
			counts = {};
			load(ws, inst);
		});
		let off: (() => void) | null = null;
		let disposed = false;
		on('reminders://changed', (p) => {
			if (p.workspace === ws && p.instance === inst) void load(ws, inst);
		}).then(
			(u) => (disposed ? u() : (off = u)),
			() => {}
		);
		// The shared minute tick also moves "next 14:00" forward and rolls the tally over at local midnight.
		// It is paused while the deck is hidden and fires once when it is shown again, so a day that changed
		// in between is noticed on return; the visibility handler refetches for changes made meanwhile.
		let day = dayKey(new Date());
		const offTick = subscribeTick((d) => {
			now = d;
			const key = dayKey(d);
			if (key !== day) {
				day = key;
				void load(ws, inst);
			}
		});
		const offVisible = onDeckVisibility((visible) => {
			if (visible) void load(ws, inst);
		});
		return () => {
			disposed = true;
			off?.();
			offTick();
			offVisible();
			loadSeq++;
		};
	});

	// Without a backend only the clock moves.
	$effect(() => {
		if (backend) return;
		return subscribeTick((d) => (now = d));
	});

	// ── press handling: tap +1, long press / right-click -1 ──
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	let longFired = false;

	function down(e: PointerEvent, id: string) {
		if (!interactive || e.button !== 0) return;
		longFired = false;
		clearTimeout(pressTimer);
		pressTimer = setTimeout(() => {
			if (longFired) return;
			longFired = true;
			void bump(id, -1);
		}, LONG_PRESS_MS);
	}
	function release() {
		clearTimeout(pressTimer);
		// The click that ends a long press arrives right after pointerup; swallow it, then forget.
		if (longFired) setTimeout(() => (longFired = false), 60);
	}
	function click(item: Reminder) {
		if (longFired) return;
		// A reached goal stops the count (B8): the row stays "Done"; long-press / Delete still take one back.
		if (reached(item.goal, counts[item.id] ?? 0)) return;
		void bump(item.id, 1);
	}
	function menu(e: MouseEvent, id: string) {
		e.preventDefault();
		// A touch hold can raise the context menu before (or after) the timer: only one -1 per press.
		clearTimeout(pressTimer);
		if (!interactive || longFired) return;
		longFired = true;
		void bump(id, -1);
	}
	function key(e: KeyboardEvent, id: string) {
		// A keyboard context menu (Shift+F10) has no pointerup to clear the flag: any key press forgets it.
		longFired = false;
		if (e.key === 'Delete' || e.key === 'Backspace') {
			e.preventDefault();
			void bump(id, -1);
		}
	}
	$effect(() => () => clearTimeout(pressTimer));
</script>

{#snippet row(item: Reminder)}
	{@const v = view(item)}
	<button
		type="button"
		class="row"
		class:done={v.done}
		data-no-gesture
		disabled={!interactive}
		aria-label={v.label}
		aria-describedby="{uid}-hint"
		aria-keyshortcuts="Delete"
		title={t('widgets.reminders.rowHint')}
		onpointerdown={(e) => down(e, item.id)}
		onpointerup={release}
		onpointerleave={release}
		onpointercancel={release}
		onclick={() => click(item)}
		oncontextmenu={(e) => menu(e, item.id)}
		onkeydown={(e) => key(e, item.id)}
	>
		<span class="tile"><Icon name={v.done ? 'check' : iconOf(item)} size={20} stroke={v.done ? 2.6 : 2} /></span>
		<span class="txt">
			<span class="lbl">{item.label}</span>
			<span class="sub" class:ok={v.done}>{v.done ? t('widgets.reminders.done') : v.next}</span>
		</span>
		<span class="cnt k-mono" aria-hidden="true">
			{#if item.goal > 0}<span class="n">{v.count}</span><span class="g">/{item.goal}</span>{:else}<span class="n">{v.count}</span>{/if}
		</span>
		{#if item.goal > 0}
			<span class="bar" aria-hidden="true"><span class="fill" style:width="{v.fill * 100}%"></span></span>
		{/if}
	</button>
{/snippet}

{#snippet emptyState()}
	<div class="state">
		<Icon name="bell" size={22} />
		<span>{t('widgets.reminders.empty')}</span>
	</div>
{/snippet}

{#snippet failedState()}
	<div class="state">
		<span class="state-title">{t('widgets.reminders.error')}</span>
		<button type="button" class="k-btn" onclick={() => void load(workspace, instance)}>{t('widgets.common.retry')}</button>
	</div>
{/snippet}

<section class="k-card rem" data-size={size} aria-label={title} style:--n={scale} style:--r={Math.max(rows, 1)}>
	<span id="{uid}-hint" class="sr">{t('widgets.reminders.rowHint')}</span>
	<span class="sr" role="status" aria-live="polite">{announce}</span>

	{#if size !== '2x1'}
		<header class="hdr">
			<span class="title">{title}</span>
			{#if hidden > 0}<span class="meta">{t('widgets.reminders.more', { count: hidden })}</span>{/if}
		</header>
	{/if}

	{#if items.length === 0}
		{@render emptyState()}
	{:else if failed}
		{@render failedState()}
	{:else if skeleton}
		<div class="list" aria-busy="true" role="status" aria-label={t('widgets.common.loading')}>
			{#each shown as item (item.id)}<span class="row ghost"><span class="tile"></span></span>{/each}
		</div>
	{:else}
		<div class="list">
			{#each shown as item (item.id)}{@render row(item)}{/each}
		</div>
		{#if size === '2x1' && hidden > 0}<span class="more">{t('widgets.reminders.more', { count: hidden })}</span>{/if}
	{/if}
</section>

<style>
	.rem {
		position: relative;
		container-type: size;
		font-family: var(--k-font-ui);
		padding: 14px 16px;
		gap: 4px;
		/* Row height (without gaps) the text scale follows: card content minus header and gaps, over the tuned row count. */
		--u: calc((100cqh - 40px) / var(--n));
	}
	.rem[data-size='2x1'] {
		padding: 14px 18px;
		--u: calc(100cqh * 0.62);
	}
	/* 14 px keeps 4 rows at 44 px or more in the 248 px tall card of 1024x600. */
	.rem[data-size='4x2'] {
		padding: 14px 18px;
	}
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.hdr {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
		min-width: 0;
		flex-shrink: 0;
	}
	.title {
		min-width: 0;
		font-size: var(--k-fs-title);
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.meta {
		flex-shrink: 0;
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
	}

	/* Rows: 2x2 stacks them, 4x2 flows them down two columns; every row shares the height. */
	.list {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-rows: repeat(var(--r), minmax(0, 1fr));
		gap: 6px;
	}
	[data-size='4x2'] .list {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		grid-auto-flow: column;
		column-gap: 10px;
		row-gap: 4px;
	}
	[data-size='2x1'] .list {
		grid-template-rows: minmax(0, 1fr);
	}

	.row {
		box-sizing: border-box;
		min-width: 0;
		min-height: 0;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		grid-template-rows: minmax(0, 1fr) auto;
		align-items: center;
		column-gap: clamp(8px, calc(var(--u) * 0.2), 16px);
		row-gap: clamp(2px, calc(var(--u) * 0.06), 8px);
		padding: clamp(4px, calc(var(--u) * 0.1), 14px) clamp(8px, calc(var(--u) * 0.22), 18px);
		border: 0;
		border-radius: 12px;
		background: var(--k-inset);
		box-shadow: inset 0 0 0 1px var(--k-inset-ring);
		color: var(--k-text);
		font: inherit;
		text-align: left;
		cursor: pointer;
		touch-action: manipulation;
		user-select: none;
		-webkit-user-select: none;
		-webkit-touch-callout: none;
	}
	.row:disabled {
		cursor: default;
	}
	.row:focus-visible {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
	.row.done {
		background: color-mix(in srgb, var(--k-success) 14%, var(--k-inset));
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--k-success) 45%, transparent);
	}
	@media (prefers-reduced-motion: no-preference) {
		.row {
			transition:
				transform 100ms ease,
				background-color 200ms ease;
		}
		.row:active:not(:disabled) {
			transform: scale(0.98);
		}
	}
	.row.ghost {
		display: block;
		background: var(--k-inset);
		opacity: 0.6;
	}
	.row.ghost .tile {
		display: none;
	}

	.tile {
		display: grid;
		place-items: center;
		width: clamp(28px, calc(var(--u) * 0.62), 120px);
		aspect-ratio: 1;
		border-radius: 10px;
		background: var(--k-inset-deep);
		color: var(--k-accent);
	}
	.tile :global(svg) {
		width: 58%;
		height: 58%;
	}
	.done .tile {
		background: color-mix(in srgb, var(--k-success) 22%, var(--k-inset-deep));
		color: var(--k-success);
	}
	[data-size='2x1'] .tile {
		width: clamp(40px, 46cqh, 88px);
	}
	/* 1024x600: a 2x1 content box is under 200 px wide; a smaller tile keeps the name whole. */
	@container (max-width: 215px) {
		[data-size='2x1'] .tile {
			width: 30px;
			border-radius: 8px;
		}
		[data-size='2x1'] .row {
			column-gap: 8px;
			padding-inline: 10px;
		}
	}

	.txt {
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: clamp(0px, calc(var(--u) * 0.03), 4px);
	}
	.lbl {
		font-size: max(var(--k-fs-body), min(44px, calc(var(--u) * 0.26)));
		font-weight: 600;
		line-height: 1.2;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.sub {
		font-size: max(var(--k-fs-meta), min(28px, calc(var(--u) * 0.17)));
		line-height: 1.2;
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.sub.ok {
		color: var(--k-text);
		font-weight: 600;
	}

	.cnt {
		white-space: nowrap;
		line-height: 1;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
		font-size: max(15px, min(72px, calc(var(--u) * 0.36)));
	}
	.cnt .n {
		font-weight: 500;
	}
	.cnt .g {
		font-size: 0.6em;
		color: var(--k-text-muted);
	}
	/* 2x1 hero count: container-scaled (DESIGN §3, floor 32, cap 72). */
	[data-size='2x1'] .cnt {
		font-size: max(32px, min(72px, 15cqw, 52cqh));
	}

	.bar {
		grid-column: 1 / -1;
		height: clamp(4px, calc(var(--u) * 0.07), 14px);
		border-radius: 999px;
		background: var(--k-inset-deep);
		box-shadow: inset 0 0 0 1px var(--k-inset-ring);
		overflow: hidden;
	}
	.fill {
		display: block;
		height: 100%;
		border-radius: inherit;
		background: var(--k-accent);
	}
	.done .fill {
		background: var(--k-success);
	}
	@media (prefers-reduced-motion: no-preference) {
		.fill {
			transition: width 200ms ease;
		}
	}

	.more {
		position: absolute;
		top: 10px;
		right: 14px;
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
	}

	.state {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		text-align: center;
		font-size: max(var(--k-fs-body), min(26px, 3.2cqw));
		color: var(--k-text-muted);
	}
	[data-size='2x1'] .state {
		flex-direction: row;
		gap: 10px;
	}
	.state-title {
		font-weight: 600;
		color: var(--k-text);
	}
	.k-btn:focus-visible {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
</style>
