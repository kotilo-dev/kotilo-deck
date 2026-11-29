<script lang="ts">
	import { untrack } from 'svelte';
	import { locale, t } from '#lib/i18n/index.ts';
	import { hasBackend, noteGet, noteSet, on, type Note } from '#lib/ipc/index.ts';
	import type { WidgetProps } from '../types';
	import {
		atLimit,
		clampSelection,
		counterText,
		createSaver,
		NOTE_LIMIT,
		shouldApplyRemote,
		showCounter,
		statusLabelKey,
		type SaveStatus,
		type Saver
	} from './logic';
	import type { NoteSettings } from './settings';

	let { size, workspace, instance, editing }: WidgetProps<NoteSettings> = $props();

	const backend = hasBackend();
	/** Not in Svelte's textarea typings, but WebKit/Chromium honour them (no auto-correct or auto-capital in a free-form note). */
	const assist = { autocorrect: 'off', autocapitalize: 'off' } as const;

	let el: HTMLTextAreaElement | undefined = $state();
	/** Mirror of the textarea value (the DOM value is set imperatively so remote updates keep the caret). */
	let text = $state('');
	let loaded = $state(false);
	let failed = $state(false);
	let status = $state<SaveStatus>('idle');

	let focused = false;
	/** updatedAt of the newest backend state seen; older `note://changed` events are ignored. */
	let knownAt = 0;
	/** Autosave controller of the current (workspace, instance); it outlives this widget's key (see createSaver). */
	let saver: Saver | null = null;

	const statusKey = $derived(statusLabelKey(status));
	const len = $derived(text.length);

	function onInput() {
		if (!el || !saver) return;
		text = el.value;
		saver.edit(text);
	}

	/** Puts remote text into the textarea without moving the caret or scroll position. */
	function showText(next: string) {
		if (!el) return;
		const [start, end] = [el.selectionStart, el.selectionEnd];
		const top = el.scrollTop;
		el.value = next;
		text = next;
		if (focused) {
			const [s, e] = clampSelection(start, end, next.length);
			el.setSelectionRange(s, e);
		}
		el.scrollTop = top;
	}

	function applyRemote(s: Saver, p: { text: string; updatedAt: number }) {
		const apply = shouldApplyRemote({
			dirty: s.hasUnsaved(),
			localText: text,
			remoteText: p.text,
			remoteAt: p.updatedAt,
			knownAt
		});
		if (!apply) return;
		knownAt = p.updatedAt;
		showText(p.text);
		s.setSaved(p.text);
	}

	let loadSeq = 0;
	async function load(ws: string, inst: string, s: Saver) {
		const seq = ++loadSeq;
		failed = false;
		try {
			const note: Note | null = await noteGet(ws, inst);
			if (seq !== loadSeq) return;
			knownAt = note?.updatedAt ?? 0;
			showText(note?.text ?? '');
			s.setSaved(text);
			loaded = true;
		} catch {
			if (seq !== loadSeq) return;
			failed = true;
		}
	}

	function retryLoad() {
		if (saver) load(workspace, instance, saver);
	}

	// One effect per (workspace, instance): the grid may reuse this component for the same instance id in another workspace.
	$effect(() => {
		if (!backend) return;
		const ws = workspace;
		const inst = instance;
		const s = createSaver({
			write: (txt) => noteSet(ws, inst, txt),
			onStatus: (v) => (status = v),
			onSaved: (n) => {
				if (n) knownAt = Math.max(knownAt, n.updatedAt);
			}
		});
		untrack(() => {
			saver = s;
			loaded = false;
			knownAt = 0;
			status = 'idle';
			if (el) el.value = '';
			text = '';
			load(ws, inst, s);
		});

		let off: (() => void) | null = null;
		let offQuit: (() => void) | null = null;
		let disposed = false;
		on('note://changed', (p) => {
			if (p.workspace === ws && p.instance === inst) applyRemote(s, p);
		}).then(
			(u) => (disposed ? u() : (off = u)),
			() => {}
		);
		// Tray Quit gives windows ~500 ms to flush; a write in flight is followed by the final text.
		on('deck://quitting', () => void s.flush()).then(
			(u) => (disposed ? u() : (offQuit = u)),
			() => {}
		);

		return () => {
			disposed = true;
			off?.();
			offQuit?.();
			loadSeq++;
			if (saver === s) saver = null;
			// Leaving (unmount or another workspace): write what is left under the OLD key, silently
			// (the backend rejects a workspace that was deleted; nobody is left to show that to).
			void s.dispose();
		};
	});

	// Edit mode makes the card inert: write what is pending before the textarea goes away.
	$effect(() => {
		if (editing) untrack(() => void saver?.flush());
	});

	function onBlur() {
		focused = false;
		void saver?.flush();
	}
</script>

<section class="k-card note" data-size={size} aria-label={t('widgets.note.title')}>
	<header class="hdr">
		<span class="title">{t('widgets.note.title')}</span>
		<span class="meta" role="status">
			{#if backend && loaded && !failed}
				{#if showCounter(len)}
					<span class="count k-mono" class:limit={atLimit(len)}>{counterText(len, locale)}</span>
				{/if}
				{#if statusKey}
					<span class="state-label" class:err={status === 'error'}>{t(`widgets.note.${statusKey}`)}</span>
				{/if}
				{#if status === 'error'}
					<button type="button" class="retry" disabled={editing} onclick={() => void saver?.flush()}>{t('widgets.common.retry')}</button>
				{/if}
			{/if}
		</span>
	</header>

	{#if !backend}
		<div class="state">
			<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M5 3h14a2 2 0 0 1 2 2v9l-7 7H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" /><path d="M14 21v-5a2 2 0 0 1 2-2h5" />
			</svg>
			<span class="state-text">{t('widgets.note.browserPreview')}</span>
		</div>
	{:else if failed}
		<div class="state">
			<span class="state-title">{t('widgets.note.error')}</span>
			<button type="button" class="k-btn" disabled={editing} onclick={retryLoad}>{t('widgets.common.retry')}</button>
		</div>
	{/if}

	<!-- Always mounted while a backend exists so the imperative value (and caret) survives state changes. -->
	<textarea
		bind:this={el}
		class="field"
		class:gone={!backend || failed}
		placeholder={t('widgets.note.placeholder')}
		aria-label={t('widgets.note.label')}
		maxlength={NOTE_LIMIT}
		readonly={editing || !loaded}
		spellcheck="false"
		{...assist}
		oninput={onInput}
		onfocus={() => (focused = true)}
		onblur={onBlur}
	></textarea>
</section>

<style>
	.note {
		--warn-text: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
		container-type: size;
		padding: 18px 20px;
		gap: 10px;
		font-family: var(--k-font-ui);
	}
	.note[data-size='4x2'],
	.note[data-size='4x4'] {
		padding: 18px 22px;
	}
	.hdr {
		position: relative;
		z-index: 1;
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		min-width: 0;
		flex-shrink: 0;
		/* Fixed height so the Retry hit area (44 px) never grows the header. */
		min-height: 16px;
	}
	.title {
		font-size: var(--k-fs-title);
		font-weight: 600;
		flex-shrink: 0;
	}
	.meta {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
		white-space: nowrap;
	}
	.count {
		font-variant-numeric: tabular-nums;
	}
	.count.limit,
	.err {
		color: var(--warn-text);
	}
	.state-label {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	/* Text button: 44 px hit area drawn around a 16 px label, pulled into the card padding. */
	.retry {
		box-sizing: border-box;
		min-width: 44px;
		min-height: 44px;
		margin: -14px -6px;
		padding: 0 6px;
		border: 0;
		background: transparent;
		color: var(--k-accent);
		font: inherit;
		font-weight: 600;
		cursor: pointer;
		border-radius: 8px;
	}
	.retry:disabled {
		opacity: 0.55;
		cursor: default;
	}

	.field {
		flex: 1;
		min-height: 0;
		min-width: 0;
		box-sizing: border-box;
		width: 100%;
		margin: 0;
		padding: 10px 12px;
		resize: none;
		overflow: auto;
		border: 1px solid var(--k-border);
		border-radius: 10px;
		background: var(--k-inset);
		box-shadow: inset 0 0 0 1px var(--k-inset-ring);
		color: var(--k-text);
		font-family: var(--k-font-ui);
		font-size: var(--k-fs-body);
		line-height: 1.45;
		/* Body text wraps and keeps long words inside the card. */
		overflow-wrap: anywhere;
	}
	.note[data-size='4x2'] .field,
	.note[data-size='4x4'] .field {
		padding: 12px 14px;
	}
	.note[data-size='4x4'] .field {
		font-size: max(var(--k-fs-body), min(17px, 1.6cqw));
	}
	.field::placeholder {
		color: var(--k-text-muted);
		opacity: 1;
	}
	.field:focus-visible {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
	.field[readonly] {
		cursor: default;
	}
	.field.gone {
		display: none;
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
</style>
