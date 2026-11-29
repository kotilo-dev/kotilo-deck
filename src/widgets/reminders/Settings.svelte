<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { locale, t } from '#lib/i18n/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import { isIcon } from '#lib/ui/icons.ts';
	import type { WidgetSettingsProps } from '../types';
	import {
		ALL_DAYS,
		canAdd,
		DEFAULT_ICON,
		EVERY_MAX,
		EVERY_MIN,
		EVERY_STEP,
		fromReminder,
		GOAL_MAX,
		hasErrors,
		ICON_CHOICES,
		LABEL_MAX,
		MAX_ITEMS,
		moveRaw,
		removeRaw,
		upsertRaw,
		newDraft,
		parseItems,
		scheduleSummary,
		TIMES_MAX,
		toggleDay,
		toReminder,
		validateDraft,
		weekdayLong,
		weekdayShort,
		WEEKDAYS,
		daysKind,
		capacity,
		type Draft,
		type DraftError,
		type Reminder
	} from './logic';
	import type { RemindersSettings } from './settings';

	let { settings, onchange }: WidgetSettingsProps<RemindersSettings> = $props();

	const uid = `remset-${Math.random().toString(36).slice(2, 8)}`;

	/** The stored array as is: entries this editor cannot parse stay in it, untouched. */
	const raw = $derived<unknown[]>(Array.isArray(settings.items) ? settings.items : []);
	const items = $derived(parseItems(raw));
	/** Only one item is open as a form at a time: an existing id, or `new`. */
	let open = $state<string | 'new' | null>(null);
	let draft = $state<Draft | null>(null);
	let submitted = $state(false);
	/** The form as it was opened: unsaved edits are what differs from it. */
	let baseline = '';
	const dirty = $derived(draft !== null && JSON.stringify(draft) !== baseline);
	/** Item whose delete button is armed (second press deletes). */
	let confirming = $state<string | null>(null);
	let confirmTimer: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(confirmTimer));
	let root: HTMLDivElement | undefined = $state();

	const errors = $derived(draft ? validateDraft(draft) : {});
	const shownErrors = $derived(submitted ? errors : {});
	const err = (code: DraftError | undefined) => (code ? t(`widgets.reminders.errors.${code}`) : null);

	const commit = (next: unknown[]) => onchange({ ...settings, items: next as Reminder[] });

	function close() {
		open = null;
		draft = null;
		submitted = false;
	}

	function edit(item: Reminder) {
		if (dirty) return;
		open = item.id;
		draft = fromReminder(item);
		baseline = JSON.stringify(draft);
		submitted = false;
	}

	function add() {
		if (!canAdd(items) || dirty) return;
		open = 'new';
		draft = newDraft(items.map((i) => i.id));
		baseline = JSON.stringify(draft);
		submitted = false;
	}

	function save() {
		if (!draft) return;
		submitted = true;
		if (hasErrors(validateDraft(draft))) {
			// The sheet scrolls and Save sits at the bottom: bring the first problem into view.
			void tick().then(() => {
				const bad = root?.querySelector<HTMLElement>('[aria-invalid="true"], .err');
				if (bad && bad.matches('input, select')) bad.focus();
				else bad?.scrollIntoView({ block: 'center' });
			});
			return;
		}
		const next = toReminder(draft);
		// Replaces the stored entry of this id; when it is gone meanwhile the item is appended as new.
		commit(upsertRaw(raw, next));
		close();
	}

	function remove(id: string) {
		// First press arms the button (4 s or until it loses focus); the second deletes.
		if (confirming !== id) {
			confirming = id;
			clearTimeout(confirmTimer);
			confirmTimer = setTimeout(() => (confirming = null), 4000);
			return;
		}
		confirming = null;
		clearTimeout(confirmTimer);
		if (open === id) close();
		commit(removeRaw(raw, id));
	}

	function move(id: string, dir: -1 | 1) {
		commit(moveRaw(raw, id, dir));
	}

	const setDays = (days: readonly number[]) => {
		if (draft) draft.days = [...days];
	};
	const addTime = () => {
		if (draft && draft.times.length < TIMES_MAX) draft.times = [...draft.times, '12:00'];
	};
	const removeTime = (i: number) => {
		if (draft && draft.times.length > 1) draft.times = draft.times.filter((_, k) => k !== i);
	};

	const iconOf = (item: Reminder) => (item.icon && isIcon(item.icon) ? item.icon : DEFAULT_ICON);
	const goalText = (item: Reminder) => (item.goal > 0 ? t('widgets.reminders.goalPerDay', { n: item.goal }) : t('widgets.reminders.noGoal'));
</script>

{#snippet fieldError(code: DraftError | undefined)}
	{#if code}<p class="err" role="alert">{err(code)}</p>{/if}
{/snippet}

<div class="editor" bind:this={root}>
	<ul class="rows">
		{#each items as item, i (item.id)}
			<li class="entry" class:open={open === item.id}>
				{#if open === item.id && draft}
					{@render form(draft)}
				{:else}
					<button type="button" class="main" aria-label="{t('widgets.reminders.edit')}: {item.label}" disabled={dirty} onclick={() => edit(item)}>
						<span class="tile"><Icon name={iconOf(item)} size={18} /></span>
						<span class="lbl">{item.label}</span>
						<span class="pencil"><Icon name="edit" size={14} /></span>
					</button>
					<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.reminders.moveUp')} disabled={i === 0} onclick={() => move(item.id, -1)}>
						<Icon name="chevronUp" size={16} stroke={2.4} />
					</button>
					<button type="button" class="k-btn k-btn-icon" aria-label={t('widgets.reminders.moveDown')} disabled={i === items.length - 1} onclick={() => move(item.id, 1)}>
						<Icon name="chevronDown" size={16} stroke={2.4} />
					</button>
					<button
							type="button"
							class="k-btn k-btn-icon"
							class:armed={confirming === item.id}
							aria-label={confirming === item.id ? t('widgets.reminders.confirmRemoveLabel', { label: item.label }) : `${t('widgets.reminders.remove')}: ${item.label}`}
							onclick={() => remove(item.id)}
							onblur={() => confirming === item.id && (confirming = null)}
						>
						{#if confirming === item.id}{t('widgets.reminders.confirmRemove')}{:else}<Icon name="trash" size={16} />{/if}
					</button>
					<p class="sum">{scheduleSummary(item.schedule, locale, t)} · {goalText(item)}</p>
				{/if}
			</li>
		{/each}
		{#if open === 'new' && draft}
			<li class="entry open">{@render form(draft)}</li>
		{/if}
	</ul>

	{#if items.length === 0 && open !== 'new'}<p class="note">{t('widgets.reminders.noneYet')}</p>{/if}

	<button type="button" class="k-btn add" disabled={!canAdd(items) || open === 'new' || dirty} onclick={add}>
		<Icon name="plus" size={16} stroke={2.4} />{t('widgets.reminders.add')}
	</button>
	{#if !canAdd(items)}<p class="note" role="status">{t('widgets.reminders.full', { max: MAX_ITEMS })}</p>{/if}
	<p class="hint">{t('widgets.reminders.fit', { four: capacity('2x2'), eight: capacity('4x2') })}</p>
	<p class="hint">{t('widgets.reminders.note')}</p>
</div>

{#snippet form(d: Draft)}
	<div class="form" role="group" aria-label={d.label.trim() || t('widgets.reminders.add')}>
		<div class="field">
			<label class="cap" for="{uid}-label">{t('widgets.reminders.fields.label')}</label>
			<input
				id="{uid}-label"
				class="k-input"
				class:bad={shownErrors.label}
				bind:value={d.label}
				maxlength={LABEL_MAX}
				autocomplete="off"
				aria-invalid={shownErrors.label ? 'true' : undefined}
			/>
			{@render fieldError(shownErrors.label)}
		</div>

		<div class="field" role="group" aria-labelledby="{uid}-icon">
			<span class="cap" id="{uid}-icon">{t('widgets.reminders.fields.icon')}</span>
			<div class="icons">
				{#each ICON_CHOICES as ic (ic)}
					<button
						type="button"
						class="chip icon"
						aria-pressed={d.icon === ic}
						aria-label={t(`widgets.reminders.icons.${ic}`)}
						title={t(`widgets.reminders.icons.${ic}`)}
						onclick={() => (d.icon = ic)}
					>
						<Icon name={ic} size={20} />
					</button>
				{/each}
			</div>
		</div>

		<div class="field">
			<label class="cap" for="{uid}-goal">{t('widgets.reminders.fields.goal')} <span class="faint">({t('widgets.reminders.fields.goalHint')})</span></label>
			<input
				id="{uid}-goal"
				type="number"
				inputmode="numeric"
				class="k-input k-mono"
				class:bad={shownErrors.goal}
				min="0"
				max={GOAL_MAX}
				step="1"
				bind:value={d.goal}
				aria-invalid={shownErrors.goal ? 'true' : undefined}
			/>
			{@render fieldError(shownErrors.goal)}
		</div>

		<div class="field">
			<label class="cap" for="{uid}-kind">{t('widgets.reminders.fields.kind')}</label>
			<select id="{uid}-kind" class="k-select" bind:value={d.kind}>
				<option value="interval">{t('widgets.reminders.kinds.interval')}</option>
				<option value="times">{t('widgets.reminders.kinds.times')}</option>
			</select>
		</div>

		{#if d.kind === 'interval'}
			<div class="field">
				<label class="cap" for="{uid}-every">{t('widgets.reminders.fields.every')} <span class="faint">({EVERY_MIN}–{EVERY_MAX})</span></label>
				<input
					id="{uid}-every"
					type="number"
					inputmode="numeric"
					class="k-input k-mono"
					class:bad={shownErrors.every}
					min={EVERY_MIN}
					max={EVERY_MAX}
					step={EVERY_STEP}
					bind:value={d.every}
					aria-invalid={shownErrors.every ? 'true' : undefined}
				/>
				{@render fieldError(shownErrors.every)}
			</div>
			<div class="pair">
				<div class="field">
					<label class="cap" for="{uid}-from">{t('widgets.reminders.fields.from')}</label>
					<input id="{uid}-from" type="time" class="k-input k-mono" class:bad={shownErrors.from} bind:value={d.from} aria-invalid={shownErrors.from ? 'true' : undefined} />
				</div>
				<div class="field">
					<label class="cap" for="{uid}-to">{t('widgets.reminders.fields.to')}</label>
					<input id="{uid}-to" type="time" class="k-input k-mono" class:bad={shownErrors.to} bind:value={d.to} aria-invalid={shownErrors.to ? 'true' : undefined} />
				</div>
			</div>
			{@render fieldError(shownErrors.from ?? shownErrors.to)}
		{:else}
			<div class="field" role="group" aria-labelledby="{uid}-times">
				<span class="cap" id="{uid}-times">{t('widgets.reminders.fields.times')} <span class="faint">(1–{TIMES_MAX})</span></span>
				{#each d.times as _, i (i)}
					<div class="time-row">
						<input
							type="time"
							class="k-input k-mono"
							class:bad={shownErrors.times}
							bind:value={d.times[i]}
							aria-label={t('widgets.reminders.fields.timeN', { n: i + 1 })}
							aria-invalid={shownErrors.times ? 'true' : undefined}
						/>
						<button
							type="button"
							class="k-btn k-btn-icon"
							aria-label={t('widgets.reminders.fields.removeTime', { n: i + 1 })}
							disabled={d.times.length <= 1}
							onclick={() => removeTime(i)}
						>
							<Icon name="x" size={16} stroke={2.4} />
						</button>
					</div>
				{/each}
				<button type="button" class="k-btn add-time" disabled={d.times.length >= TIMES_MAX} onclick={addTime}>
					<Icon name="plus" size={16} stroke={2.4} />{t('widgets.reminders.fields.addTime')}
				</button>
				{@render fieldError(shownErrors.times)}
			</div>
		{/if}

		<div class="field" role="group" aria-labelledby="{uid}-days">
			<span class="cap" id="{uid}-days">{t('widgets.reminders.fields.days')}</span>
			<div class="days">
				{#each ALL_DAYS as day (day)}
					<button
						type="button"
						class="chip"
						aria-pressed={d.days.includes(day)}
						aria-label={weekdayLong(day, locale)}
						onclick={() => (d.days = toggleDay(d.days, day))}
					>
						{weekdayShort(day, locale)}
					</button>
				{/each}
			</div>
			<div class="quick">
				<button type="button" class="k-btn" aria-pressed={daysKind(d.days) === 'all'} onclick={() => setDays(ALL_DAYS)}>{t('widgets.reminders.quickDays.all')}</button>
				<button type="button" class="k-btn" aria-pressed={daysKind(d.days) === 'weekdays'} onclick={() => setDays(WEEKDAYS)}>{t('widgets.reminders.quickDays.weekdays')}</button>
			</div>
			{@render fieldError(shownErrors.days)}
		</div>

		<div class="bar">
			<button type="button" class="k-btn" onclick={close}>{t('widgets.reminders.cancel')}</button>
			<button type="button" class="k-btn k-btn-primary" onclick={save}>{t('widgets.reminders.save')}</button>
		</div>
	</div>
{/snippet}

<style>
	.editor {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	/* Saved item: one row, the text area is the Edit button; move and delete follow. */
	.entry {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto auto auto;
		align-items: center;
		gap: 0 4px;
		min-width: 0;
		padding: 4px 4px 4px 6px;
		border-radius: 12px;
		border: 1px solid var(--k-border);
		background: var(--k-bg-alt);
	}
	.entry.open {
		display: block;
		padding: 10px;
	}
	.main {
		flex: 1;
		min-width: 0;
		min-height: 44px;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 2px 4px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--k-text);
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	.main:hover {
		background: color-mix(in srgb, var(--k-text) 6%, transparent);
	}
	.tile {
		flex-shrink: 0;
		display: grid;
		place-items: center;
		width: 30px;
		height: 30px;
		border-radius: 8px;
		background: var(--k-inset-deep);
		color: var(--k-accent);
	}
	.lbl {
		flex: 1;
		min-width: 0;
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.sum {
		grid-column: 1 / -1;
		margin: 0;
		padding: 0 6px 6px 8px;
		font-size: 11px;
		line-height: 1.3;
		color: var(--k-text-muted);
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.pencil {
		flex-shrink: 0;
		color: var(--k-text-muted);
		display: grid;
	}

	.form {
		display: flex;
		flex-direction: column;
		gap: 12px;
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
	.faint {
		opacity: 0.85;
	}
	.pair {
		display: flex;
		gap: 8px;
	}
	.icons {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 6px;
	}
	.days {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 6px;
	}
	.chip {
		box-sizing: border-box;
		min-height: 44px;
		min-width: 44px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 0 8px;
		border-radius: 10px;
		border: 1px solid var(--k-border);
		background: var(--k-inset);
		color: var(--k-text);
		font-size: 13px;
		font-weight: 600;
		cursor: pointer;
	}
	.chip[aria-pressed='true'] {
		border-color: var(--k-accent);
		background: color-mix(in srgb, var(--k-accent) 16%, var(--k-bg-alt));
	}
	.chip.icon[aria-pressed='true'] {
		color: var(--k-accent);
	}
	.quick {
		display: flex;
		gap: 8px;
	}
	.quick :global(.k-btn) {
		flex: 1;
	}
	.quick :global(.k-btn[aria-pressed='true']) {
		border-color: var(--k-accent);
	}
	.time-row {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.add-time {
		align-self: flex-start;
	}
	.bar {
		display: flex;
		gap: 8px;
		justify-content: flex-end;
	}
	.add {
		align-self: flex-start;
	}
	.editor :global(.k-btn:disabled) {
		opacity: 0.55;
		cursor: default;
	}
	.bad {
		border-color: var(--k-warning);
	}
	/* Armed delete: a word instead of the glyph, in the danger colour. */
	.editor :global(.k-btn.armed) {
		width: auto;
		min-width: 44px;
		padding: 0 10px;
		border-color: var(--k-danger);
		color: var(--k-danger);
	}
	.editor :global(.k-input:focus-visible),
	.editor :global(.k-select:focus-visible),
	.editor :global(.k-btn:focus-visible),
	.chip:focus-visible,
	.main:focus-visible {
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
	.hint {
		margin: 0;
		font-size: 11px;
		line-height: 1.4;
		color: var(--k-text-muted);
	}
</style>
