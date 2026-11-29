<script lang="ts">
	import { locale, t } from '#lib/i18n/index.ts';
	import { dtf, subscribeTick } from '#lib/time/index.ts';
	import type { WidgetProps } from '../types';
	import { breakdown, canDismiss, formatAgo, resolveCountdown, tickIntervalMs, type Unit } from './logic';
	import { defaults, type CountdownSettings } from './settings';

	let { size, settings, editing, updateSettings }: WidgetProps<CountdownSettings> = $props();

	const s = $derived({ ...defaults, ...settings });

	let now = $state(new Date());
	const cd = $derived(resolveCountdown(s.target, s.repeat, now));

	// Per second only in the last hour, otherwise per minute; nothing at all while no date is set. The shared tick
	// is paused while the deck is hidden and fires once when it is shown again.
	const interval = $derived(tickIntervalMs(cd));
	$effect(() => {
		if (interval === null) return;
		now = new Date();
		return subscribeTick((d) => (now = d), { seconds: interval === 1000 });
	});

	const unitLabel = (u: Unit) => t(`widgets.countdown.units.${u}`);
	const parts = $derived(cd.kind === 'future' ? breakdown(cd.ms) : null);
	const spoken = $derived.by(() => {
		if (!parts) return '';
		const long: Record<Unit, Intl.NumberFormatOptions['unit']> = { d: 'day', h: 'hour', min: 'minute', s: 'second' };
		return parts
			.map((p) => new Intl.NumberFormat(locale, { style: 'unit', unit: long[p.unit], unitDisplay: 'long' }).format(p.value))
			.join(' ');
	});

	const title = $derived(s.title.trim() || t('widgets.countdown.title'));
	const meta = $derived(s.repeat === 'weekly' || s.repeat === 'yearly' ? t(`widgets.countdown.options.repeat.${s.repeat}`) : '');
	const message = $derived(
		cd.kind === 'up' ? t('widgets.countdown.timesUp') : cd.kind === 'past' ? formatAgo(cd.ms, locale) : ''
	);
	const dismissable = $derived(!editing && !!updateSettings && canDismiss(cd, s.repeat));
	/** Clears the target: the card falls back to its empty state. */
	let card = $state<HTMLElement>();
	/** Clears the target; the button unmounts, so focus moves to the card instead of falling to <body>. */
	const dismiss = () => {
		updateSettings?.({ target: '' });
		card?.focus();
	};
	const when = $derived.by(() => {
		if (cd.kind === 'unset') return null;
		const sameYear = cd.at.getFullYear() === now.getFullYear();
		const day = dtf(locale, { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
		const long = dtf(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
		const time = dtf(locale, { hour: 'numeric', minute: '2-digit' });
		return { short: day.format(cd.at), long: long.format(cd.at), time: time.format(cd.at) };
	});
</script>

<section
	bind:this={card}
	tabindex="-1"
	class="k-card countdown"
	data-size={size}
	data-state={cd.kind}
	data-attention={cd.kind === 'up' ? 'true' : undefined}
	aria-label={title}
>
	<header class="hdr">
		<span class="title">{title}</span>
		{#if meta}<span class="meta">{meta}</span>{/if}
	</header>

	{#if cd.kind === 'unset'}
		<div class="empty">
			<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
				<path d="M16 3v4M8 3v4M3 11h18" />
			</svg>
			<span>{t('widgets.countdown.empty')}</span>
		</div>
	{:else if size === '2x2'}
		{#if parts}
			<div class="tiles" role="img" aria-label={spoken}>
				{#each parts as p (p.unit)}
					<div class="tile" aria-hidden="true">
						<span class="n">{p.value}</span>
						<span class="lbl">{unitLabel(p.unit)}</span>
					</div>
				{/each}
			</div>
		{:else}
			<div class="tiles one">
				<div class="tile"><span class="msg">{message}</span></div>
			</div>
		{/if}
		{#if when}
			<div class="foot">
				<div class="stack">
					<span class="day">{when.long}</span>
					<span class="time">{when.time}</span>
				</div>
				{@render doneButton()}
			</div>
		{/if}
	{:else}
		<div class="hero">
			{#if parts}
				<span class="val" role="img" aria-label={spoken}>
					{#each parts as p, i (p.unit)}
						<span aria-hidden="true" class="pair"><span class="n">{p.value}</span><span class="u">{unitLabel(p.unit)}</span></span>{#if i === 0}{' '}{/if}
					{/each}
				</span>
			{:else}
				<span class="msg">{message}</span>
			{/if}
			{@render doneButton()}
		</div>
		{#if when}
			<p class="when"><span>{when.short}</span> · <span class="time">{when.time}</span></p>
		{/if}
	{/if}
</section>

{#snippet doneButton()}
	{#if dismissable}
		<button type="button" class="done k-btn" onclick={dismiss}>{t('widgets.countdown.done')}</button>
	{/if}
{/snippet}

<style>
	.countdown {
		container-type: size;
		font-family: var(--k-font-ui);
	}
	.countdown[data-size='2x1'] {
		padding: 14px 18px;
		gap: 4px;
	}
	.countdown[data-size='2x2'] {
		padding: 18px 20px;
		gap: 10px;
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
	.n {
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
		font-weight: 500;
		line-height: 1;
		letter-spacing: -0.04em;
	}
	.msg {
		font-weight: 600;
		line-height: 1.15;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 100%;
	}
	.time {
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
	}

	/* Empty: a muted hint under the header. */
	.empty {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		text-align: center;
		font-size: var(--k-fs-body);
		color: var(--k-text-muted);
	}
	[data-size='2x1'] .empty {
		flex-direction: row;
		gap: 8px;
	}

	/* 2x1: container-scaled value (floor 32, cap 96), units 0.34 em muted. */
	.hero {
		flex: 1;
		min-height: 0;
		display: flex;
		align-items: center;
		min-width: 0;
		font-size: max(32px, min(96px, 17cqw, calc(100cqh - 76px)));
		gap: 12px;
	}
	.hero .msg {
		flex: 1;
		min-width: 0;
	}
	.val {
		white-space: nowrap;
		overflow: hidden;
		max-width: 100%;
		line-height: 1;
	}
	.pair {
		white-space: nowrap;
	}
	.u {
		margin-left: 0.08em;
		font-size: max(11px, 0.34em);
		font-weight: 400;
		color: var(--k-text-muted);
	}
	.hero .msg {
		font-size: max(17px, 0.5em);
	}
	.when {
		flex-shrink: 0;
		margin: 0;
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	/* 2x2: one inset tile per unit, number container-scaled, unit label under it. */
	.tiles {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
	}
	.tiles.one {
		grid-template-columns: 1fr;
	}
	.tile {
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 8px;
		border-radius: 14px;
		background: var(--k-inset-deep);
		box-shadow: inset 0 0 0 1px var(--k-inset-ring);
		overflow: hidden;
	}
	.tile .n {
		font-size: max(32px, min(96px, 20cqw, 24cqh));
	}
	.tile .msg {
		font-size: max(17px, min(32px, 7cqw));
		text-align: center;
		white-space: normal;
	}
	.lbl {
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.foot {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-width: 0;
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}
	.done {
		flex-shrink: 0;
		margin-left: auto;
	}
	.done:focus-visible {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
	.day {
		font-size: var(--k-fs-body);
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.foot .time {
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
	}
</style>
