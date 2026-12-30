<script lang="ts">
	/**
	 * Review sheet (DESIGN §5.10): one approval with its whole summary and detail. Opened through
	 * `approvals.review()`. Modal, so the shell toast is inert behind it: the sheet shows the notice itself.
	 */
	import { t } from '#lib/i18n/index.ts';
	import { approvals as store, APPROVAL_GUARD_MS, approvalWho } from '#lib/companion/index.ts';
	import type { Approval } from '#lib/ipc/index.ts';
	import { subscribeTick } from '#lib/time/index.ts';
	import ApprovalActions from './ApprovalActions.svelte';
	import Icon from './Icon.svelte';
	import Toast from './Toast.svelte';
	import { getDeck } from './deck.svelte';

	const { ui } = getDeck();

	let dialog: HTMLDialogElement | undefined = $state();
	let heading: HTMLElement | undefined = $state();
	let now = $state(Date.now());
	/** When the sheet opened or a decision moved its layout. */
	let movedAt = 0;

	const list = $derived(store.undecided);
	const index = $derived(list.findIndex((a) => a.id === store.reviewing));
	const current = $derived<Approval | null>(list[index] ?? null);
	const who = $derived(current ? approvalWho(current, store.snapshot) : '');
	const minutes = $derived(current ? Math.max(0, Math.floor((now - current.requestedAt) / 60_000)) : 0);
	const isOpen = $derived(store.reviewing !== null);

	$effect(() => {
		if (!dialog) return;
		if (isOpen && !dialog.open) {
			dialog.showModal();
			movedAt = performance.now();
			heading?.focus(); // never a button: Enter must not decide anything by itself
		} else if (!isOpen && dialog.open) dialog.close();
	});
	$effect(() => {
		if (!isOpen) return;
		now = Date.now();
		return subscribeTick((d) => (now = d.getTime()));
	});

	/** Place of the approval on show, kept when a decision takes it out of `list`. */
	let at = 0;
	$effect.pre(() => {
		if (index >= 0) at = index;
	});

	const go = (step: number) => store.review(list[(index + step + list.length) % list.length].id);

	/** Next undecided one, else done. `list` no longer has the approval just decided. */
	function decided() {
		movedAt = performance.now();
		const next = list[at] ?? list[0];
		if (next) {
			store.review(next.id);
			heading?.focus();
		} else store.closeReview();
	}

	/** The second half of a double tap on Review, Approve or Deny: whatever is under the finger now, ignore it. */
	function onclickcapture(e: MouseEvent) {
		if (performance.now() - movedAt < APPROVAL_GUARD_MS) e.stopPropagation();
	}

	function onkeydown(e: KeyboardEvent) {
		// The page skips its shortcuts while a dialog is open.
		if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'z' && ui.runAction(true)) e.preventDefault();
	}
</script>

<dialog
	bind:this={dialog}
	class="sheet"
	aria-labelledby="k-approval-title"
	onclose={() => store.closeReview()}
	{onclickcapture}
	onclick={(e) => e.target === dialog && dialog?.close()}
	{onkeydown}
>
	{#if isOpen}
		<div class="panel">
			<header class="head">
				<h2 id="k-approval-title" tabindex="-1" bind:this={heading}>
					{current ? t('shell.approvals.position', { n: index + 1, total: list.length }) : t('shell.approvals.title')}
				</h2>
				{#if current && list.length > 1}
					<button type="button" class="k-btn k-btn-icon" aria-label={t('shell.approvals.previous')} onclick={() => go(-1)}>
						<span class="flip"><Icon name="chevronRight" size={18} /></span>
					</button>
					<button type="button" class="k-btn k-btn-icon" aria-label={t('shell.approvals.next')} onclick={() => go(1)}>
						<Icon name="chevronRight" size={18} />
					</button>
				{/if}
				<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.common.close')} onclick={() => dialog?.close()}>
					<Icon name="x" size={18} />
				</button>
			</header>
			{#if current}
				<div class="body">
					<p class="who">
						<span>{who}</span>
						<span class="k-mono age">{minutes < 1 ? t('widgets.agents.justNow') : t('widgets.agents.ago', { n: minutes })}</span>
					</p>
					<p class="summary">{current.summary}</p>
					{#if current.detail}
						<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling of a long command) -->
						<div class="detail k-mono" role="region" aria-label={t('shell.approvals.detail')} tabindex="0">{current.detail}</div>
					{:else}
						<p class="detail none">{t('widgets.agents.noDetail')}</p>
					{/if}
				</div>
			{:else}
				<p class="gone" role="status">{t(store.connected ? 'shell.approvals.answered' : 'shell.approvals.offline')}</p>
			{/if}
			<Toast inline />
			<footer class="foot">
				{#if current}
					<ApprovalActions approval={current} disabled={ui.editing} ondecide={decided} />
				{:else}
					<button type="button" class="k-btn close-btn" onclick={() => dialog?.close()}>{t('widgets.common.close')}</button>
				{/if}
			</footer>
		</div>
	{/if}
</dialog>

<style>
	.sheet {
		/* Tailwind preflight zeroes margins; restore the native centring of a modal dialog. */
		margin: auto;
		width: min(560px, calc(100vw - 32px));
		max-width: none;
		max-height: calc(100vh - 32px);
		padding: 0;
		border: 1px solid var(--k-border);
		border-radius: var(--k-radius);
		background: var(--k-surface);
		color: var(--k-text);
		font-family: var(--k-font-ui);
		overflow: hidden;
	}
	.sheet:focus {
		outline: none;
	}
	.sheet::backdrop {
		background: color-mix(in srgb, var(--k-bg) 70%, transparent);
	}
	.panel {
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: 14px;
		max-height: calc(100vh - 34px);
		padding: 16px 20px 20px;
	}
	.head {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: none;
	}
	h2 {
		flex: 1;
		margin: 0;
		user-select: none;
		font-size: 15px;
		font-weight: 600;
		outline: none;
	}
	.flip {
		display: flex;
		transform: scaleX(-1);
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: 10px;
		min-height: 0;
		overflow-y: auto;
	}
	.body p,
	.gone {
		margin: 0;
	}
	.who {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		font-size: 13px;
		color: var(--k-text-muted);
		overflow-wrap: anywhere;
	}
	.age {
		flex: none;
	}
	.summary {
		font-size: 18px;
		line-height: 1.35;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.detail {
		flex: 0 1 auto;
		min-height: 48px;
		box-sizing: border-box;
		overflow-y: auto;
		padding: 12px 14px;
		border-radius: 12px;
		background: var(--k-inset);
		font-size: 14px;
		line-height: 1.45;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.detail.none {
		color: var(--k-text-muted);
	}
	.gone {
		padding: 20px 0;
		text-align: center;
		color: var(--k-text-muted);
		font-size: 14px;
	}
	.foot {
		--act-h: max(48px, min(56px, 9vh));
		--act-gap: 24px;
		--act-fs: 15px;
		flex: none;
	}
	.close-btn {
		width: 100%;
	}
</style>
