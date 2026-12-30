<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import { defaultDue, fromLocalInput, isFuture, MAX_TEXT, quickPicks, toLocalInput } from './logic';

	let {
		mode,
		text = '',
		restore,
		initial,
		focus = 'due',
		now,
		onsave,
		onremove,
		oncancel
	}: {
		mode: 'add' | 'edit';
		/** Edit mode: the item's text, editable. */
		text?: string;
		/** Edit mode: what the user had entered when saving failed. */
		restore?: { text?: string; due?: number };
		/** Current due (pending draft due or the item's due); null when none. */
		initial: number | null;
		/** Field that gets the focus. */
		focus?: 'text' | 'due';
		/** Ticking clock of the widget (ms). */
		now: number;
		/** Undefined = not touched here, so it must not overwrite a change made elsewhere meanwhile. */
		onsave: (due: number | undefined, text: string | undefined) => void;
		/** Shown when there is a due to remove: the item's (edit) or the one picked for the draft (add). */
		onremove?: (text: string | undefined) => void;
		oncancel: () => void;
	} = $props();

	// Seeded once at mount: the panel is recreated for every opening. Add mode opens on a time that can be
	// saved; edit mode shows what the item has, so nothing changes unless the user changes it.
	// svelte-ignore state_referenced_locally
	const seed =
		mode === 'edit'
			? initial === null
				? ''
				: toLocalInput(initial)
			: toLocalInput(initial !== null && isFuture(initial, Date.now()) ? initial : defaultDue(Date.now()));
	// svelte-ignore state_referenced_locally
	const seedText = text;
	// svelte-ignore state_referenced_locally
	let value = $state(restore?.due !== undefined ? toLocalInput(restore.due) : seed);
	// svelte-ignore state_referenced_locally
	let draft = $state(restore?.text ?? text);
	let textInput: HTMLInputElement | undefined = $state();
	let input: HTMLInputElement | undefined = $state();

	const picked = $derived(fromLocalInput(value));
	const untouched = $derived(mode === 'edit' && value === seed);
	const past = $derived(!untouched && picked !== null && !isFuture(picked, now));
	const noText = $derived(mode === 'edit' && draft.trim() === '');
	const newText = $derived(noText || draft === seedText ? undefined : draft.trim());
	const valid = $derived((untouched || (picked !== null && !past)) && !noText);
	const title = $derived(t(mode === 'edit' ? 'widgets.todo.editPanel' : 'widgets.todo.duePanel'));
	const picks = $derived(quickPicks(now));

	onMount(() => (focus === 'text' ? textInput : input)?.focus());

	function save() {
		// Same check as the Save button's state, so an enabled Save never silently does nothing.
		if (valid) onsave(untouched ? undefined : (picked ?? undefined), newText);
	}

	function onKey(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			oncancel();
		} else if (e.key === 'Enter' && !e.isComposing && (e.target === input || e.target === textInput)) {
			e.preventDefault();
			save();
		}
	}
</script>

<!-- In-card layer (not a modal): covers the card; the widget makes the content under it inert. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="panel" class:edit={mode === 'edit'} role="group" aria-label={title} onkeydown={onKey} data-no-gesture>
	<div class="inner">
		<div class="head">
			<div class="titles">
				<span class="ptitle">{title}</span>
				<span class="msg" role="status">{noText ? t('widgets.todo.textEmpty') : past ? t('widgets.todo.duePanelPast') : ''}</span>
			</div>
			<button type="button" class="k-btn k-btn-icon x" aria-label={t('widgets.todo.duePanelCancel')} onclick={oncancel}>
				<Icon name="x" size={16} />
			</button>
		</div>

		{#if mode === 'edit'}
			<input
				bind:this={textInput}
				bind:value={draft}
				type="text"
				class="k-input text"
				maxlength={MAX_TEXT}
				autocomplete="off"
				enterkeyhint="done"
				aria-label={t('widgets.todo.textField')}
				aria-invalid={noText || undefined}
			/>
		{/if}
		<div class="fields">
			<input
				bind:this={input}
				bind:value
				type="datetime-local"
				class="k-input k-mono"
				aria-label={t('widgets.todo.duePanelField')}
				aria-invalid={past || undefined}
			/>
			<div class="quick">
				{#if picks.today !== null}
					<button type="button" class="k-btn q" onclick={() => (value = toLocalInput(picks.today!))}>
						{t('widgets.todo.duePanelTodayEvening')}
					</button>
				{/if}
				<button type="button" class="k-btn q" onclick={() => (value = toLocalInput(picks.tomorrow))}>
					{t('widgets.todo.duePanelTomorrowMorning')}
				</button>
			</div>
		</div>

		<div class="actions">
			<button type="button" class="k-btn k-btn-primary" disabled={!valid} onclick={save}>{t('widgets.todo.duePanelSave')}</button>
			{#if onremove}
				<button type="button" class="k-btn k-btn-danger" onclick={() => onremove(newText)}>{t('widgets.todo.duePanelRemove')}</button>
			{/if}
			<button type="button" class="k-btn cancel" onclick={oncancel}>{t('widgets.todo.duePanelCancel')}</button>
		</div>
	</div>
</div>

<style>
	.panel {
		position: absolute;
		inset: 8px;
		z-index: 5;
		container-type: size;
		box-sizing: border-box;
		display: flex;
		justify-content: center;
		padding: 10px 12px 12px;
		border-radius: 12px;
		border: 1px solid var(--k-border);
		background: var(--k-bg-alt);
		color: var(--k-text);
		font-family: var(--k-font-ui);
	}
	.inner {
		width: 100%;
		max-width: 460px;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.head {
		display: flex;
		align-items: flex-start;
		gap: 6px;
		min-height: 0;
	}
	.titles {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding-top: 2px;
	}
	.ptitle {
		font-size: 13px;
		font-weight: 600;
		line-height: 16px;
	}
	.msg {
		font-size: 11px;
		line-height: 14px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.msg {
		color: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
	}
	.msg:empty {
		display: none;
	}
	/* Compact: the close button lives in the title row; Cancel joins the actions when there is room. */
	.x {
		flex-shrink: 0;
		margin: -4px -6px 0 0;
	}
	.cancel {
		display: none;
	}
	.fields {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	input[type='datetime-local'] {
		font-size: 13px;
		padding: 0 8px;
	}
	input.text {
		flex-shrink: 0;
		font-size: 14px;
	}
	input[aria-invalid='true'] {
		border-color: var(--k-warning);
	}
	.quick {
		display: flex;
		gap: 6px;
	}
	.q {
		flex: 1;
		min-width: 0;
		padding: 0 6px;
		font-size: 12px;
	}
	.actions {
		display: flex;
		gap: 6px;
	}
	.actions :global(.k-btn) {
		flex: 1;
		min-width: 0;
		padding: 0 8px;
	}

	/* 2×2 at 1024×600: the text field takes the place of the quick picks. */
	@container (max-height: 239px) and (max-width: 419px) {
		.edit .quick {
			display: none;
		}
	}
	@container (min-height: 300px) or (min-width: 420px) {
		.x {
			display: none;
		}
		.cancel {
			display: inline-flex;
		}
		.inner {
			gap: 10px;
		}
		.panel {
			padding: 14px 16px 16px;
		}
		.actions {
			margin-top: auto;
		}
	}
	@container (min-width: 420px) {
		.fields {
			flex-direction: row;
			align-items: flex-start;
		}
		.fields input {
			flex: 1;
			min-width: 0;
			width: auto;
		}
		/* Quick picks keep their label on one line with real side padding; the input takes the rest. */
		.quick {
			flex: 0 0 auto;
		}
		.q {
			flex: 0 0 auto;
			padding: 0 14px;
			white-space: nowrap;
		}
	}
</style>
