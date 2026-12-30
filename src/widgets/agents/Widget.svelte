<script lang="ts">
	import { locale, t } from '#lib/i18n/index.ts';
	import { approvals as store, approvalWho } from '#lib/companion/index.ts';
	import { companionOpenDesktop, hasBackend, type Agent } from '#lib/ipc/index.ts';
	import { isDeckVisible, onDeckVisibility, subscribeTick } from '#lib/time/index.ts';
	import type { WidgetProps } from '../types';
	import ApprovalCard from './ApprovalCard.svelte';
	import {
		agentLabel,
		formatCost,
		formatTokens,
		minutesIn,
		runningCount,
		statusTone,
		usageBar,
		viewOf
	} from './logic';
	import { defaults, type AgentsSettings } from './settings';

	let { size, settings, editing, available }: WidgetProps<AgentsSettings> = $props();

	const s = $derived({ ...defaults, ...settings });
	const tauri = hasBackend();

	let visible = $state(isDeckVisible());
	let now = $state(Date.now());
	let openFailed = $state(false);

	$effect(() => onDeckVisibility((v) => (visible = v)));

	const status = $derived(store.status);
	const failed = $derived(store.unreachable);
	const connected = $derived(tauri && store.connected);
	const view = $derived(viewOf(connected ? store.snapshot : null));
	/** Oldest first; one in its undo window keeps its place and shows "Approving…". */
	const approvals = $derived(store.open);
	const running = $derived(runningCount(view.agents));
	const shownAgents = $derived(s.showIdle ? view.agents : view.agents.filter((a) => a.status !== 'idle'));

	// "12 min" in the rows: minute tick while the list is on screen.
	$effect(() => {
		if (!connected || !visible) return;
		now = Date.now();
		return subscribeTick((d) => (now = d.getTime()));
	});

	async function openDesktop() {
		if (editing) return;
		openFailed = false;
		try {
			await companionOpenDesktop();
		} catch {
			openFailed = true;
		}
	}

	// ── Text ───────────────────────────────────────────────────────────────
	const headline = $derived(
		view.agents.length === 0
			? t('widgets.agents.none')
			: running === 0
				? t(view.agents.length === 1 ? 'widgets.agents.idleOne' : 'widgets.agents.idleMany', { n: view.agents.length })
				: t(running === 1 ? 'widgets.agents.runningOne' : 'widgets.agents.runningMany', { n: running })
	);
	const costShort = $derived(view.usage ? formatCost(view.usage.costUsd, locale) : '');
	const cost = $derived(view.usage ? t('widgets.agents.today', { cost: costShort }) : '');
	const bar = $derived(usageBar(view.usage));

	function statusLine(agent: Agent): string {
		if (agent.status === 'waiting') return t('widgets.agents.waitingTask', { task: agent.task || t('widgets.agents.approval') });
		if (agent.status === 'working') return agent.task ? t('widgets.agents.workingTask', { task: agent.task }) : t('widgets.agents.working');
		return t('widgets.agents.idle');
	}

	const minutesText = (agent: Agent) => {
		const m = minutesIn(agent.since, now);
		return m === null || agent.status === 'idle' ? '' : t('widgets.agents.minutes', { n: m });
	};

	// ── Fitting (cards never scroll) ───────────────────────────────────────
	let cardW = $state(0);
	let cardH = $state(0);
	let listH = $state(0);
	/** Free height for the approval: its pane (roomy 4×2) or everything between header and usage. */
	let bodyH = $state(0);
	/** Agent rows scale with the card; measured from an invisible probe. */
	let rowH = $state(28);
	const roomy = $derived(size === '4x2' && cardW >= 700 && cardH >= 400);
	const rowGap = $derived(roomy ? 12 : 2);
	const fit = (h: number, row: number, gap: number) => (h <= 0 ? 0 : Math.max(0, Math.floor((h + gap) / (row + gap))));
	const agentCap = $derived(fit(listH, rowH, rowGap));
	const agentRows = $derived(shownAgents.slice(0, agentCap));
	const moreAgents = $derived(shownAgents.length - agentRows.length);
	const top = $derived(approvals[0] ?? null);
	const topAgent = $derived(shownAgents[0] ?? view.agents[0] ?? null);
	/** Stacked (not roomy): keep room for one agent row under the approval. */
	const room = $derived(!roomy ? bodyH - (shownAgents.length ? rowH + 10 : 0) : bodyH);
	const headMeta = $derived(
		size !== '4x2' ? '' : approvals.length === 0 ? t('widgets.agents.noApprovals') : roomy ? t('widgets.agents.waiting', { n: approvals.length }) : ''
	);
</script>

{#snippet offlineIcon()}
	<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" /><path d="M8 20h8M12 16v4" /><path d="m9.5 7.5 5 5M14.5 7.5l-5 5" />
	</svg>
{/snippet}

{#snippet header()}
	<header class="hdr">
		<span class="lead">
			<span class="dot" style:background={connected ? 'var(--k-success)' : 'var(--k-border)'} aria-hidden="true"></span>
			<span class="title">{connected ? headline : t('widgets.agents.title')}</span>
		</span>
		{#if connected}
			<span class="meta" aria-live="polite">
				{#if headMeta}<span>{headMeta}</span>{/if}
				{#if headMeta && view.usage}<span aria-hidden="true"> · </span>{/if}
				{#if view.usage}<span class="mono cost-long">{cost}</span><span class="mono cost-short">{costShort}</span>{/if}
			</span>
		{:else if status && !status.enabled}
			<span class="meta">{t('widgets.agents.off')}</span>
		{/if}
	</header>
{/snippet}

{#snippet agentRow(agent: Agent)}
	<li class="agent">
		<span class="dot" style:background="var(--k-{statusTone(agent.status)})" aria-hidden="true"></span>
		<span class="a-text">
			<span class="a-name">{agentLabel(agent)}</span>
			<span class="a-status" class:wait-text={agent.status === 'waiting'}>{statusLine(agent)}</span>
		</span>
		<span class="a-time mono">{minutesText(agent)}</span>
	</li>
{/snippet}

{#snippet agentList()}
	<ul class="alist" bind:clientHeight={listH} aria-label={t('widgets.agents.list')}>
		{#each agentRows as agent (agent.id)}
			{@render agentRow(agent)}
		{/each}
		{#if shownAgents.length === 0}
			<li class="agent empty">{t('widgets.agents.noAgents')}</li>
		{/if}
	</ul>
	{#if moreAgents > 0}<span class="more">{t('widgets.agents.moreAgents', { n: moreAgents })}</span>{/if}
{/snippet}

{#snippet approval()}
	{#if top}
		<ApprovalCard approval={top} who={approvalWho(top, store.snapshot)} more={approvals.length - 1} {now} {editing} room={size === '2x1' ? 0 : room} />
	{/if}
{/snippet}

<section
	class="k-card agents"
	class:roomy
	bind:clientWidth={cardW}
	bind:clientHeight={cardH}
	data-size={size}
	data-attention={connected && approvals.length > 0 ? 'true' : undefined}
	aria-label={t('widgets.agents.title')}
>
	<i class="probe" aria-hidden="true" bind:offsetHeight={rowH}></i>
	{#if tauri && !available}
		<div class="state">
			{@render offlineIcon()}
			<span>{t('widgets.common.notAvailable')}</span>
		</div>
	{:else if tauri && !status && !failed}
		<div class="skeleton" aria-busy="true" aria-label={t('widgets.common.loading')}>
			<span class="bar" style="width: 50%"></span>
			<span class="bar"></span>
			{#if size !== '2x1'}<span class="bar"></span>{/if}
		</div>
	{:else if tauri && failed && !status}
		<div class="state">
			<span class="state-title">{t('widgets.agents.error')}</span>
			<button type="button" class="k-btn" disabled={editing} onclick={() => store.retry()}>{t('widgets.common.retry')}</button>
		</div>
	{:else if !connected}
		<!-- DESIGN §5.10: muted, never an error colour. -->
		{#if size !== '2x1'}{@render header()}{/if}
		<div class="offline" class:row={size === '2x1'}>
			<span class="off-icon">{@render offlineIcon()}</span>
			<span class="off-text" aria-live="polite">{openFailed ? t('widgets.agents.openFailed') : t('widgets.agents.disconnected')}</span>
			<button type="button" class="k-btn ghost-btn" disabled={editing} onclick={openDesktop}>{t('widgets.agents.open')}</button>
		</div>
	{:else if size === '2x1'}
		{@render header()}
		<!-- Tall 2×1 cells (1920×1080, portrait) list as many agents as fit between the header and the
		     approval row; at 1024×600 the list fits none and the card is header + one row (DESIGN §5.10). -->
		<ul class="alist" bind:clientHeight={listH} aria-label={t('widgets.agents.list')}>
			{#each agentRows as agent (agent.id)}
				{@render agentRow(agent)}
			{/each}
		</ul>
		{#if top}
			{@render approval()}
		{:else if agentRows.length === 0}
			<div class="c-text">
				{#if topAgent}<span class="c-name">{agentLabel(topAgent)}</span>{/if}
				<span class="c-status">{topAgent ? statusLine(topAgent) : t('widgets.agents.noAgents')}</span>
			</div>
		{/if}
	{:else}
		{@render header()}
		{#if roomy}
			<div class="wide" class:solo={!top}>
				{#if top}<div class="ap-pane" bind:clientHeight={bodyH}>{@render approval()}</div>{/if}
				<div class="list-wrap">{@render agentList()}</div>
			</div>
		{:else}
			<div class="stack" bind:clientHeight={bodyH}>
				{@render approval()}
				<div class="list-wrap">{@render agentList()}</div>
			</div>
		{/if}
		{#if size === '4x2' && view.usage}
			{@const u = view.usage}
			<div class="usage">
				<div class="u-row">
					<span class="tiny">{t('widgets.agents.usage')}</span>
					<span class="mono u-val">
						{t('widgets.agents.tokens', { n: formatTokens(u.tokens, locale) })}
						{#if bar.fraction === null}
							· {formatCost(u.costUsd, locale)}
						{/if}
					</span>
					{#if bar.fraction !== null && u.budgetUsd !== null}
						<span class="mono u-val u-cost" class:warn-text={bar.warn}>
							{formatCost(u.costUsd, locale)} / {formatCost(u.budgetUsd, locale)}
						</span>
					{/if}
				</div>
				{#if bar.fraction !== null}
					<div
						class="track"
						role="meter"
						aria-label={t('widgets.agents.budget')}
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(bar.fraction * 100)}
					>
						<div class="fill" class:warn={bar.warn} style:width="{bar.fraction * 100}%"></div>
					</div>
				{/if}
			</div>
		{/if}
	{/if}
</section>

<style>
	.agents {
		--warn-text: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
		/* An agent waiting for the user is the urgent state here: danger, not warning (DESIGN §5.10). */
		--wait-text: color-mix(in srgb, var(--k-danger) 35%, var(--k-text));
		/* Type scale (DESIGN §3): floors are the 1024×600 sizes. --u is 1 % of a 2-column card's width. */
		--u: 1cqw;
		--fs-title: max(13px, min(18px, 3.9 * var(--u)));
		--fs-meta: max(11px, min(14px, 3.1 * var(--u)));
		--fs-name: max(12px, min(17px, 3.7 * var(--u)));
		--fs-status: max(11px, min(15px, 3.3 * var(--u)));
		--fs-summary: max(13px, min(20px, 4.4 * var(--u)));
		--fs-detail: max(11px, min(16px, 3.5 * var(--u)));
		--row: max(28px, min(44px, 9cqh));
		--act-h: max(44px, min(56px, 11.5cqh));
		--act-fs: max(13px, min(16px, 3.5 * var(--u)));
		position: relative;
		container-type: size;
		padding: 18px 20px;
		gap: 10px;
		font-family: var(--k-font-ui);
	}
	.agents[data-size='2x1'] {
		padding: 14px 18px;
		gap: 8px;
		justify-content: space-between;
		--row: max(28px, min(44px, 18cqh));
		--act-h: max(44px, min(56px, 24cqh));
	}
	.agents[data-size='4x2'] {
		--u: 0.5cqw;
		--fs-summary: max(13px, min(26px, 5.6 * var(--u)));
	}
	.agents.roomy {
		padding: 22px 28px;
		gap: 14px;
	}
	.probe {
		position: absolute;
		visibility: hidden;
		width: 0;
		height: var(--row);
	}
	.mono {
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
	}
	.warn-text {
		color: var(--warn-text);
	}
	.wait-text {
		color: var(--wait-text);
	}
	/* Overrides the shared warning attention border (app.css): a pending approval is red. */
	.agents[data-attention='true'] {
		border-color: var(--k-danger);
	}
	.hdr {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 10px;
		min-width: 0;
		flex-shrink: 0;
	}
	.lead {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.title {
		font-size: var(--fs-title);
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.meta {
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
		white-space: nowrap;
		flex-shrink: 0;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	/* 2×1 */
	.c-text {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.c-name {
		font-size: var(--fs-name);
		font-weight: 500;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.c-status {
		font-size: var(--fs-status);
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	/* Lists */
	.list-wrap {
		flex: 1;
		min-height: 0;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
		overflow: hidden;
	}
	.stack {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.agents ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.alist {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
		overflow: hidden;
	}
	.agent {
		display: flex;
		align-items: center;
		gap: 8px;
		height: var(--row);
		flex-shrink: 0;
		min-width: 0;
	}
	.agent.empty {
		font-size: var(--fs-name);
		color: var(--k-text-muted);
	}
	.a-text {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: baseline;
		gap: 6px;
		white-space: nowrap;
		overflow: hidden;
	}
	.a-name {
		font-size: var(--fs-name);
		font-weight: 500;
		flex-shrink: 0;
		max-width: 60%;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.a-status {
		font-size: var(--fs-status);
		color: var(--k-text-muted);
		overflow: hidden;
		text-overflow: ellipsis;
		min-width: 0;
	}
	.a-status.wait-text {
		color: var(--wait-text);
	}
	.roomy .alist {
		gap: 12px;
	}
	.roomy .a-text {
		flex-direction: column;
		align-items: stretch;
		gap: 1px;
	}
	.roomy .a-name {
		max-width: none;
		line-height: 1.2;
	}
	.roomy .a-status {
		line-height: 1.25;
	}
	.a-time {
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
		flex-shrink: 0;
	}
	.more {
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
		flex-shrink: 0;
	}

	/* Roomy 4×2: the approval leads on the left (58 %), agents beside it. */
	.wide {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: minmax(0, 58fr) minmax(0, 42fr);
		gap: 24px;
	}
	.wide.solo {
		grid-template-columns: minmax(0, 1fr);
	}
	.ap-pane {
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}
	.usage {
		display: flex;
		flex-direction: column;
		gap: 6px;
		flex-shrink: 0;
	}
	.u-row {
		display: flex;
		align-items: baseline;
		gap: 10px;
		min-width: 0;
	}
	.tiny {
		font-size: var(--fs-meta);
		color: var(--k-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		white-space: nowrap;
	}
	.u-val {
		font-size: max(12px, min(16px, 3.5 * var(--u)));
		white-space: nowrap;
	}
	.u-cost {
		margin-left: auto;
	}
	.track {
		height: max(6px, min(10px, 2cqh));
		border-radius: 5px;
		background: var(--k-inset);
		overflow: hidden;
	}
	.fill {
		height: 100%;
		border-radius: 5px;
		background: var(--k-accent);
		transition: width 200ms ease;
	}
	.fill.warn {
		background: var(--k-warning);
	}

	/* Disconnected (muted) */
	.offline {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		text-align: center;
		color: var(--k-text-muted);
		min-height: 0;
	}
	.off-icon {
		display: flex;
	}
	.off-text {
		font-size: 12px;
	}
	.offline.row {
		flex-direction: row;
		justify-content: space-between;
		text-align: left;
		gap: 10px;
	}
	.offline.row .off-text {
		flex: 1;
		min-width: 0;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.ghost-btn {
		flex-shrink: 0;
	}

	/* States */
	.state {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		text-align: center;
		font-size: 12px;
		color: var(--k-text-muted);
	}
	.state-title {
		font-size: 13px;
		font-weight: 600;
		color: var(--k-text);
	}
	.skeleton {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.bar {
		display: block;
		height: 14px;
		border-radius: 8px;
		background: var(--k-inset);
	}

	.cost-short {
		display: none;
	}

	/* 1024×600 and narrow 2×N: cost without "today". */
	@container (width < 250px) {
		.cost-long {
			display: none;
		}
		.cost-short {
			display: inline;
		}
		.offline.row .off-icon {
			display: none;
		}
	}
	@container (height < 200px) {
		.offline:not(.row) .off-icon {
			display: none;
		}
	}
</style>
