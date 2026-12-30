<script lang="ts">
	/**
	 * One approval on the card (DESIGN §5.10). Approve / Deny exist only in the full form, which is used only
	 * where nothing is clamped; an invisible copy of it is measured to decide that. Otherwise: Review.
	 */
	import { t } from '#lib/i18n/index.ts';
	import { approvals as store } from '#lib/companion/index.ts';
	import type { Approval } from '#lib/ipc/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import ApprovalActions from '#lib/ui/ApprovalActions.svelte';
	import { fitsFull, maybeFull, minutesIn } from './logic';

	let {
		approval,
		who,
		more,
		now,
		editing,
		room = 0
	}: {
		approval: Approval;
		who: string;
		/** Approvals waiting behind this one. */
		more: number;
		now: number;
		editing: boolean;
		/** Height the full form may take, px. 0 = compact only. */
		room?: number;
	} = $props();

	let width = $state(0);
	let needed = $state(0);
	let summaryH = $state(0);
	let detailH = $state(0);
	let summaryEl: HTMLElement | undefined = $state();
	let detailEl: HTMLElement | undefined = $state();

	const phase = $derived(store.phase(approval.id));
	const minutes = $derived(minutesIn(approval.requestedAt, now) ?? 0);
	const measure = $derived(room > 0 && maybeFull(approval));
	const lines = (el: HTMLElement | undefined, h: number) => (el && h > 0 ? Math.round(h / parseFloat(getComputedStyle(el).lineHeight)) : 0);
	const full = $derived(
		measure && fitsFull({ width, room, needed, summaryLines: lines(summaryEl, summaryH), detailLines: lines(detailEl, detailH) })
	);
	const moreText = $derived(t('widgets.agents.moreApprovals', { n: more }));

	function openMore() {
		const next = store.undecided.find((a) => a.id !== approval.id);
		if (!editing && next) store.review(next.id);
	}
</script>

{#snippet head()}
	<div class="top"><span class="tiny">{t('widgets.agents.required')}</span><span class="age">{minutes < 1 ? t('widgets.agents.justNow') : t('widgets.agents.ago', { n: minutes })}</span></div>
{/snippet}

<div class="ap" bind:clientWidth={width}>
	{#if measure}
		<div class="full ghost" aria-hidden="true" inert bind:offsetHeight={needed}>
			{@render head()}
			<p class="summary"><span class="measured" bind:this={summaryEl} bind:clientHeight={summaryH}>{approval.summary}</span></p>
			{#if who}<p class="who">{who}</p>{/if}
			<div class="detail"><span class="measured" bind:this={detailEl} bind:clientHeight={detailH}>{approval.detail || t('widgets.agents.noDetail')}</span></div>
			{#if phase?.kind === 'failed'}<div class="failed-space"></div>{/if}
			<div class="act-space"></div>
			{#if more > 0}<div class="more-space"></div>{/if}
		</div>
	{/if}
	{#if full}
		<div class="full" data-form="full">
			{@render head()}
			<p class="summary">{approval.summary}</p>
			{#if who}<p class="who">{who}</p>{/if}
			<div class="detail" class:none={!approval.detail}>{approval.detail || t('widgets.agents.noDetail')}</div>
			<ApprovalActions {approval} disabled={editing} />
			{#if more > 0}
				<button type="button" class="more-btn" disabled={editing} onclick={openMore} data-no-gesture>{moreText} <span aria-hidden="true">›</span></button>
			{/if}
		</div>
	{:else}
		<div class="compact" data-form="compact">
			<span class="c-text">
				{#if who}<span class="c-who">{who}</span>{/if}
				<span class="c-line">
					{#if phase?.kind === 'failed'}
						<Icon name="alert" size={14} /><span class="c-sum" role="status">{t('widgets.agents.sendFailed')}</span>
					{:else}
						<span class="c-sum">{approval.summary}</span>
					{/if}
					{#if more > 0}<span class="c-more" title={moreText}>+{more}</span>{/if}
				</span>
			</span>
			{#if phase && phase.kind !== 'failed' && phase.kind !== 'sent'}
				<span class="c-pending" role="status">{t(phase.decision === 'approve' ? 'widgets.agents.approving' : 'widgets.agents.denying')}</span>
			{:else}
				<button
					type="button"
					class="review"
					aria-label={t('widgets.agents.reviewLabel', { summary: approval.summary })}
					disabled={editing}
					onclick={() => store.review(approval.id)}
					data-no-gesture>{t('widgets.agents.review')}</button
				>
			{/if}
		</div>
	{/if}
</div>

<style>
	.ap {
		position: relative;
		min-width: 0;
		flex-shrink: 0;
	}
	p {
		margin: 0;
	}
	.full {
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px 14px;
		border-radius: 14px;
		border: 1px solid color-mix(in srgb, var(--k-danger) 55%, var(--k-border));
	}
	.ghost {
		position: absolute;
		inset: 0 0 auto;
		visibility: hidden;
		pointer-events: none;
	}
	.measured {
		display: block;
	}
	.top {
		display: flex;
		justify-content: space-between;
		gap: 10px;
		font-size: var(--fs-meta);
	}
	.tiny {
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--wait-text);
	}
	.age,
	.c-more {
		font-family: var(--k-font-mono);
		color: var(--k-text-muted);
		white-space: nowrap;
	}
	.summary {
		font-size: var(--fs-summary);
		line-height: 1.25;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.who {
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
		overflow-wrap: anywhere;
	}
	.detail {
		padding: 12px 14px;
		border-radius: 12px;
		background: var(--k-inset);
		font-family: var(--k-font-mono);
		font-size: var(--fs-detail);
		line-height: 1.4;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.detail.none {
		color: var(--k-text-muted);
	}
	.act-space {
		height: var(--act-h);
	}
	.more-space {
		height: 44px;
	}
	.failed-space {
		height: 24px;
	}
	.more-btn {
		align-self: flex-start;
		min-height: 44px;
		padding: 0 10px;
		margin-left: -10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--wait-text);
		font-size: var(--fs-status);
	}
	.more-btn:hover:not(:disabled) {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}

	.compact {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		min-width: 0;
	}
	.c-text {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 1px;
	}
	.c-who,
	.c-sum {
		min-width: 0;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.c-who {
		font-size: var(--fs-name);
		font-weight: 500;
	}
	.c-line :global(svg) {
		flex: none;
	}
	.c-line {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		font-size: var(--fs-meta);
		color: var(--wait-text);
	}
	.review {
		flex: none;
		box-sizing: border-box;
		height: var(--act-h);
		min-width: 64px;
		padding: 0 max(12px, min(22px, 4 * var(--u)));
		border-radius: 12px;
		border: 1px solid color-mix(in srgb, var(--k-danger) 55%, var(--k-border));
		background: transparent;
		color: var(--k-text);
		font-size: var(--act-fs);
		font-weight: 600;
		white-space: nowrap;
	}
	.review:hover:not(:disabled) {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}
	.c-pending {
		flex: none;
		display: flex;
		align-items: center;
		height: var(--act-h);
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
	}
</style>
