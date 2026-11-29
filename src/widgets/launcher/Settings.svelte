<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import { isRemote, launcherList, launcherPick, launcherSave, on } from '#lib/ipc/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import { isIcon } from '#lib/ui/icons.ts';
	import type { WidgetSettingsProps } from '../types';
	import {
		addRow,
		canAdd,
		errorCode,
		errorKey,
		firstInvalid,
		fromItems,
		ICON_CHOICES,
		KIND_GLYPH,
		KINDS,
		labelFromPath,
		LABEL_MAX,
		MAX_ITEMS,
		moveRow,
		removeRow,
		sameAsSaved,
		shortenTarget,
		slotCount,
		toPayload,
		validateRow,
		type Draft,
		type Kind
	} from './logic';
	import type { LauncherSettings } from './settings';

	let { workspace, instance }: WidgetSettingsProps<LauncherSettings> = $props();

	const remote = isRemote();
	const uid = `lnch-${Math.random().toString(36).slice(2, 8)}`;

	let rows = $state<Draft[]>([]);
	let saved = $state<Draft[]>([]);
	let loaded = $state(false);
	let loadFailed = $state(false);
	let saving = $state(false);
	let justSaved = $state(false);
	/** Row index the error belongs to (-1 = the list as a whole) and its i18n key. */
	let problem = $state<{ index: number; key: string } | null>(null);
	/** Key of the one row shown as a full form (the others are compact lines); null = all closed. */
	let openKey = $state<number | null>(null);
	/** Row whose first field takes focus when its form mounts (opened by Edit/Add, not by an error). */
	let focusKey: number | null = null;
	let savedTimer: ReturnType<typeof setTimeout> | undefined;

	const dirty = $derived(!sameAsSaved(rows, saved));
	const rowError = (i: number) => (problem && problem.index === i ? problem.key : null);

	async function load() {
		loadFailed = false;
		try {
			const items = await launcherList(workspace, instance);
			saved = fromItems(items);
			rows = fromItems(items);
			loaded = true;
		} catch {
			loadFailed = true;
		}
	}

	onMount(() => {
		if (remote) return;
		load();
		let off: (() => void) | null = null;
		let disposed = false;
		on('launcher://changed', (p) => {
			if (p.workspace === workspace && p.instance === instance && !dirty && !saving) load();
		}).then(
			(u) => (disposed ? u() : (off = u)),
			() => {}
		);
		return () => {
			disposed = true;
			off?.();
			clearTimeout(savedTimer);
		};
	});

	const edit = (next: Draft[]) => {
		rows = next;
		problem = null;
		justSaved = false;
	};

	function open(key: number) {
		focusKey = key;
		openKey = key;
	}

	async function close(key: number) {
		openKey = null;
		await tick();
		document.querySelector<HTMLElement>(`[data-edit="${uid}-${key}"]`)?.focus();
	}

	/** Moves focus into a freshly opened form (first field). */
	const grabFocus = (node: HTMLElement, key: number) => {
		if (focusKey === key) {
			focusKey = null;
			node.focus();
		}
	};

	function add() {
		if (!canAdd(rows)) return;
		const next = addRow(rows);
		edit(next);
		open(next[next.length - 1].key);
	}

	const glyph = (r: Draft) => (r.icon && isIcon(r.icon) ? r.icon : KIND_GLYPH[r.kind]);

	async function browse(i: number) {
		const row = rows[i];
		if (!row || row.kind === 'url') return;
		try {
			const path = await launcherPick(row.kind);
			if (!path) return;
			rows[i].target = path;
			if (rows[i].label.trim() === '') rows[i].label = labelFromPath(path);
			problem = null;
		} catch (e) {
			problem = { index: i, key: errorKey(e) };
		}
	}

	async function save() {
		if (saving) return;
		const bad = firstInvalid(rows);
		if (bad) {
			problem = { index: bad.index, key: bad.code };
			openKey = rows[bad.index].key;
			return;
		}
		saving = true;
		problem = null;
		try {
			const result = await launcherSave(workspace, instance, toPayload(rows));
			saved = fromItems(result);
			justSaved = true;
			clearTimeout(savedTimer);
			savedTimer = setTimeout(() => (justSaved = false), 2500);
		} catch (e) {
			const code = errorCode(e);
			// A row-level code points at the first row that looks wrong; list-level codes stay at the bottom.
			const idx = code ? rows.findIndex((r) => validateRow(r) === code) : -1;
			problem = { index: idx, key: errorKey(e) };
			if (idx >= 0) openKey = rows[idx].key;
		} finally {
			saving = false;
		}
	}

	/** Brings a freshly shown error into view inside the scrolling sheet. */
	const reveal = (node: HTMLElement) => node.scrollIntoView({ block: 'nearest' });

	const kindLabel = (k: Kind) => t(`widgets.launcher.kinds.${k}`);
</script>

{#if remote}
	<p class="note">{t('widgets.launcher.remoteOnly')}</p>
{:else if loadFailed}
	<p class="note">{t('widgets.launcher.error')}</p>
	<button type="button" class="k-btn" onclick={load}>{t('widgets.common.retry')}</button>
{:else if !loaded}
	<p class="note" aria-busy="true">{t('widgets.common.loading')}</p>
{:else}
	<div class="editor">
		<ul class="rows">
			{#each rows as row, i (row.key)}
				{@const err = rowError(i)}
				{@const isOpen = openKey === row.key}
				<li class="item" class:bad={err} class:open={isOpen}>
					{#if isOpen}
						<label class="field">
							<span class="cap">{t('widgets.launcher.fields.label')}</span>
							<input class="k-input" bind:value={row.label} maxlength={LABEL_MAX} oninput={() => edit(rows)} autocomplete="off" use:grabFocus={row.key} />
						</label>
						<div class="pair">
							<label class="field">
								<span class="cap">{t('widgets.launcher.fields.kind')}</span>
								<select class="k-select" bind:value={row.kind} onchange={() => edit(rows)}>
									{#each KINDS as k (k)}<option value={k}>{kindLabel(k)}</option>{/each}
								</select>
							</label>
							<label class="field">
								<span class="cap">{t('widgets.launcher.fields.icon')}</span>
								<select class="k-select" bind:value={row.icon} onchange={() => edit(rows)}>
									<option value="">{t('widgets.launcher.iconAuto')}</option>
									{#each ICON_CHOICES as ic (ic)}<option value={ic}>{t(`widgets.launcher.icons.${ic}`)}</option>{/each}
								</select>
							</label>
						</div>
						<div class="field">
							<label class="cap" for="{uid}-t{row.key}">{t('widgets.launcher.fields.target')}</label>
							<div class="target">
								<input
									id="{uid}-t{row.key}"
									class="k-input k-mono"
									bind:value={row.target}
									oninput={() => edit(rows)}
									placeholder={row.kind === 'url' ? 'https://' : ''}
									spellcheck="false"
									autocomplete="off"
								/>
								{#if row.kind !== 'url'}
									<button type="button" class="k-btn" onclick={() => browse(i)}>{t('widgets.launcher.browse')}</button>
								{/if}
							</div>
						</div>
					{:else}
						<div class="line">
							<span class="glyph" aria-hidden="true"><Icon name={glyph(row)} size={20} /></span>
							<span class="text">
								<span class="name">{row.label.trim() || t('widgets.launcher.untitled')}</span>
								<span class="kind">{kindLabel(row.kind)}</span>
							</span>
						</div>
						{#if row.target.trim()}<p class="k-mono tgt" title={row.target}>{shortenTarget(row.target, 56)}</p>{/if}
					{/if}
					{#if err}<p class="err" role="alert" use:reveal>{t(`widgets.launcher.errors.${err}`, { label: row.label })}</p>{/if}
					<div class="actions">
						{#if isOpen}
							<button type="button" class="k-btn" onclick={() => close(row.key)}>{t('widgets.launcher.closeEdit')}</button>
						{:else}
							<button
								type="button"
								class="k-btn k-btn-icon"
								data-edit="{uid}-{row.key}"
								aria-label={t('widgets.launcher.edit', { name: row.label.trim() || t('widgets.launcher.untitled') })}
								onclick={() => open(row.key)}
							>
								<Icon name="edit" size={16} />
							</button>
						{/if}
						<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.launcher.moveUp')} disabled={i === 0} onclick={() => edit(moveRow(rows, i, -1))}>
							<Icon name="chevronUp" size={16} stroke={2.4} />
						</button>
						<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.launcher.moveDown')} disabled={i === rows.length - 1} onclick={() => edit(moveRow(rows, i, 1))}>
							<Icon name="chevronDown" size={16} stroke={2.4} />
						</button>
						<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.launcher.remove')} onclick={() => {
							if (openKey === row.key) openKey = null;
							edit(removeRow(rows, i));
						}}>
							<Icon name="trash" size={16} />
						</button>
					</div>
				</li>
			{/each}
		</ul>

		{#if rows.length === 0}<p class="note">{t('widgets.launcher.noneYet')}</p>{/if}
		{#if problem && problem.index < 0}<p class="err" role="alert" use:reveal>{t(`widgets.launcher.errors.${problem.key}`, { label: '' })}</p>{/if}

		<div class="bar">
			<button type="button" class="k-btn" disabled={!canAdd(rows)} onclick={add}>
				<Icon name="plus" size={16} stroke={2.4} />{t('widgets.launcher.add')}
			</button>
			<button type="button" class="k-btn k-btn-primary" disabled={saving || !dirty} onclick={save}>{t('widgets.launcher.save')}</button>
		</div>
		<p class="status" role="status">
			{#if justSaved}{t('widgets.launcher.saved')}{:else if !canAdd(rows)}{t('widgets.launcher.full', { max: MAX_ITEMS })}{/if}
		</p>
		<p class="hint">{t('widgets.launcher.fit', { two: slotCount('2x1'), four: slotCount('2x2'), eight: slotCount('4x2') })}</p>
		<p class="hint">{t('widgets.launcher.safety')}</p>
	</div>
{/if}

<style>
	.editor {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.item {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 10px;
		border-radius: 12px;
		border: 1px solid var(--k-border);
		background: var(--k-bg-alt);
	}
	/* Closed row: icon + two text lines on the left, the four 44 px buttons on the right. */
	.item:not(.open) {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		column-gap: 8px;
		row-gap: 4px;
		padding: 6px 6px 6px 10px;
	}
	.item:not(.open) .err {
		grid-column: 1 / -1;
	}
	.line {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 0;
	}
	.glyph {
		flex-shrink: 0;
		display: flex;
		color: var(--k-accent);
	}
	.text {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.name {
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.kind {
		font-size: 11px;
		color: var(--k-text-muted);
	}
	/* The target gets the full width under the line, so a path stays readable next to the four buttons. */
	.tgt {
		grid-column: 1 / -1;
		grid-row: 2;
		margin: 0;
		padding: 0 4px 4px 0;
		min-width: 0;
		font-size: 11px;
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.item.open .actions > :first-child {
		margin-right: auto;
	}
	.item:not(.open) .actions {
		gap: 0;
	}
	.item.bad {
		border-color: var(--k-warning);
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
		flex: 1;
	}
	.cap {
		font-size: 11px;
		color: var(--k-text-muted);
	}
	.pair {
		display: flex;
		gap: 8px;
	}
	.target {
		display: flex;
		gap: 8px;
	}
	.target :global(.k-input) {
		min-width: 0;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.bar {
		display: flex;
		gap: 8px;
		justify-content: space-between;
	}
	.bar :global(.k-btn:disabled),
	.actions :global(.k-btn:disabled) {
		opacity: 0.55;
		cursor: default;
	}
	.item :global(.k-input:focus-visible),
	.item :global(.k-select:focus-visible),
	.editor :global(.k-btn:focus-visible) {
		outline: 2px solid var(--k-accent);
		outline-offset: 2px;
	}
	.err {
		margin: 0;
		font-size: 12px;
		color: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
	}
	.note {
		margin: 0;
		font-size: 13px;
		color: var(--k-text-muted);
	}
	.status {
		margin: 0;
		min-height: 14px;
		font-size: 12px;
		color: var(--k-text-muted);
	}
	.hint {
		margin: 0;
		font-size: 11px;
		line-height: 1.4;
		color: var(--k-text-muted);
	}
</style>
