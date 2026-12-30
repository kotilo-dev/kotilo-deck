<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import type { Todo } from '#lib/ipc/index.ts';
	import Icon from '#lib/ui/Icon.svelte';

	let {
		tasks,
		current,
		onpick,
		oncancel
	}: {
		/** Open todos in list order. */
		tasks: Todo[];
		current: number | null;
		onpick: (id: number | null) => void;
		oncancel: () => void;
	} = $props();

	let list: HTMLElement | undefined = $state();
	onMount(() => (list?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? list?.querySelector('button'))?.focus());

	function onKey(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			oncancel();
		} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			const rows = [...(list?.querySelectorAll<HTMLElement>('button') ?? [])];
			const i = rows.indexOf(document.activeElement as HTMLElement);
			if (i < 0) return;
			e.preventDefault();
			rows[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
		}
	}
</script>

{#snippet row(id: number | null, text: string)}
	<button type="button" class="pick" class:none={id === null} aria-pressed={id === current} onclick={() => onpick(id)}>
		<span class="ptext">{text}</span>
		{#if id === current}<Icon name="check" size={16} />{/if}
	</button>
{/snippet}

<!-- In-card layer like the todo's DuePanel (not a modal); the widget makes the content under it inert. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="panel" role="group" aria-label={t('widgets.pomodoro.pickTask')} onkeydown={onKey} data-no-gesture>
	<div class="head">
		<span class="ptitle">{t('widgets.pomodoro.pickTask')}</span>
		<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.pomodoro.pickCancel')} title={t('widgets.pomodoro.pickCancel')} onclick={oncancel}>
			<Icon name="x" size={16} />
		</button>
	</div>
	<div class="picks" bind:this={list}>
		{@render row(null, t('widgets.pomodoro.noTask'))}
		{#each tasks as task (task.id)}{@render row(task.id, task.text)}{:else}
			<p class="empty">{t('widgets.pomodoro.noOpenTasks')}</p>
		{/each}
	</div>
</div>

<style>
	.panel {
		position: absolute;
		inset: 8px;
		z-index: 5;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 8px 8px 8px 12px;
		border-radius: 12px;
		border: 1px solid var(--k-border);
		background: var(--k-bg-alt);
		color: var(--k-text);
		font-family: var(--k-font-ui);
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		flex-shrink: 0;
	}
	.ptitle {
		font-size: 13px;
		font-weight: 600;
	}
	.picks {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		scrollbar-width: thin;
		padding: 2px;
		margin: 0 0 0 -8px;
	}
	.pick {
		box-sizing: border-box;
		width: 100%;
		height: 44px;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 0 10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--k-text);
		font-size: max(13px, min(16px, 3.5 * var(--u)));
		text-align: left;
	}
	.pick.none {
		color: var(--k-text-muted);
	}
	.pick:hover {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}
	.pick[aria-pressed='true'] {
		background: color-mix(in srgb, var(--k-accent) 16%, transparent);
	}
	.ptext {
		min-width: 0;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.empty {
		margin: 8px 10px;
		font-size: 12px;
		color: var(--k-text-muted);
	}
</style>
