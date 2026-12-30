<script lang="ts">
	/** Deny / Approve for one approval, or what became of the decision (DESIGN §5.10). Card and Review sheet. */
	import { t } from '#lib/i18n/index.ts';
	import { approvals as store, APPROVAL_GUARD_MS, type Decision } from '#lib/companion/index.ts';
	import type { Approval } from '#lib/ipc/index.ts';
	import Icon from './Icon.svelte';

	let { approval, disabled = false, ondecide }: { approval: Approval; disabled?: boolean; ondecide?: (d: Decision) => void } = $props();

	const phase = $derived(store.phase(approval.id));

	// Tap guard: the buttons ignore input right after another approval appeared under them (or they
	// appeared under the finger), so a double tap never decides something nobody has read.
	// Keyed on the id: every snapshot brings a new object for the same approval.
	const id = $derived(approval.id);
	let shownAt = 0;
	$effect.pre(() => {
		void id;
		shownAt = performance.now();
	});

	function decide(decision: Decision) {
		if (disabled || performance.now() - shownAt < APPROVAL_GUARD_MS) return;
		if (store.decide(approval.id, decision)) ondecide?.(decision);
	}
</script>

{#if phase && phase.kind !== 'failed'}
	<p class="pending" role="status">
		{t(phase.kind !== 'sent' && phase.decision === 'deny' ? 'widgets.agents.denying' : 'widgets.agents.approving')}
	</p>
{:else}
	{#if phase}
		<p class="failed" role="status"><Icon name="alert" size={16} />{t('widgets.agents.sendFailed')}</p>
	{/if}
	<div class="actions" data-no-gesture>
		<button type="button" class="act deny" aria-label={t('widgets.agents.denyLabel', { summary: approval.summary })} {disabled} onclick={() => decide('deny')}>
			{t('widgets.agents.deny')}
		</button>
		<button type="button" class="act approve" aria-label={t('widgets.agents.approveLabel', { summary: approval.summary })} {disabled} onclick={() => decide('approve')}>
			{t('widgets.agents.approve')}
		</button>
	</div>
{/if}

<style>
	.actions {
		display: flex;
		justify-content: space-between;
		gap: var(--act-gap, 16px);
		flex-shrink: 0;
	}
	.act {
		box-sizing: border-box;
		height: var(--act-h, 44px);
		min-width: 120px;
		padding: 0 20px;
		border-radius: 12px;
		font-size: var(--act-fs, 13px);
		font-weight: 600;
		white-space: nowrap;
	}
	.approve {
		border: 0;
		/* Mixed toward text so on-accent labels keep 4.5:1 on light themes too (Latte success is 3.2:1 on white). */
		background: color-mix(in srgb, var(--k-success) 60%, var(--k-text));
		color: var(--k-on-accent);
	}
	.approve:hover:not(:disabled) {
		background: color-mix(in srgb, var(--k-success) 50%, var(--k-text));
	}
	.deny {
		border: 1px solid var(--k-border);
		background: transparent;
		color: var(--k-text);
	}
	.deny:hover:not(:disabled) {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}
	.pending,
	.failed {
		margin: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: var(--act-fs, 13px);
		flex-shrink: 0;
	}
	.pending {
		height: var(--act-h, 44px);
		color: var(--k-text-muted);
	}
	.failed {
		min-height: 20px;
		color: color-mix(in srgb, var(--k-danger) 35%, var(--k-text));
	}
	.failed :global(svg) {
		flex: none;
	}
</style>
