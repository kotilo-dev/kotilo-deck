<script lang="ts">
	import { t } from '#lib/i18n/index.ts';
	import {
		hasBackend,
		micSetDefaultDevice,
		micSetLevel,
		micSetMuted,
		micState,
		micSubscribe,
		micUnsubscribe,
		on,
		type MicState
	} from '#lib/ipc/index.ts';
	import { isDeckVisible, onDeckVisibility } from '#lib/time/index.ts';
	import { rangeFill } from '#lib/ui/range.ts';
	import type { WidgetProps } from '../types';
	import {
		createOptimistic,
		createThrottle,
		createFetchGuard,
		canPickDevice,
		defaultDeviceId,
		deviceName,
		deviceStatus,
		fromPct,
		remoteWins,
		statusKey,
		toPct
	} from './logic';
	import { defaults, type MicSettings } from './settings';

	let { size, settings, editing, available }: WidgetProps<MicSettings> = $props();

	const s = $derived({ ...defaults, ...settings });
	const tauri = hasBackend();

	// Replaced wholesale on every event, never mutated: raw state keeps identity checks honest.
	let mic = $state.raw<MicState | null>(null);
	let failed = $state(false);
	let retryKey = $state(0);
	/** Bumped when an optimistic value is set or settles, so the derived values re-read it. */
	let bump = $state(0);

	const lvl = createOptimistic<number>(() => bump++);
	const mute = createOptimistic<boolean>(() => bump++);
	const dev = createOptimistic<string | null>(() => bump++, 1500);
	const sendLevel = createThrottle((v: number) => {
		micSetLevel(v).catch(() => rollback(lvl));
	});

	const guard = createFetchGuard();

	/** Reads the state; a result older than a pushed event is dropped. */
	function refresh(isDisposed: () => boolean = () => false) {
		const current = guard.begin();
		micState()
			.then((st) => {
				if (isDisposed() || !current()) return;
				mic = st;
				failed = false;
			})
			.catch(() => {
				if (!isDisposed() && !mic) failed = true;
			});
	}

	/** A write that didn't take: drop the guess and show what the backend really has. */
	function rollback(...opts: { dispose(): void }[]) {
		for (const o of opts) o.dispose();
		bump++;
		refresh();
	}

	let visible = $state(isDeckVisible());
	$effect(() => onDeckVisibility((v) => (visible = v)));

	// Backend pushes `mic://state` while subscribed (ref-counted). Hidden deck → unsubscribe.
	$effect(() => {
		void retryKey;
		if (!tauri || !available || !visible) return;
		let disposed = false;
		let unlisten: (() => void) | null = null;
		on('mic://state', (st) => {
			if (disposed) return;
			guard.event();
			// Pushed mute wins over a local guess (hardware mute key); only the slider level is held.
			if (remoteWins(mute, st.muted)) bump++;
			mic = st;
			failed = false;
		})
			.then((u) => (disposed ? u() : (unlisten = u)))
			.catch(() => {});
		const subscribed = micSubscribe().then(
			() => true,
			() => false
		);
		refresh(() => disposed);
		return () => {
			disposed = true;
			unlisten?.();
			subscribed.then((ok) => {
				if (ok) micUnsubscribe().catch(() => {});
			});
		};
	});

	$effect(() => () => {
		sendLevel.flush();
		lvl.dispose();
		mute.dispose();
		dev.dispose();
	});

	const devices = $derived(mic?.devices ?? []);
	const devStatus = $derived(deviceStatus(devices));
	const hasDevice = $derived(devStatus === 'ready');
	const pct = $derived.by(() => {
		void bump;
		return toPct(lvl.value(mic?.level ?? 0));
	});
	const muted = $derived.by(() => {
		void bump;
		return mute.value(mic?.muted ?? false);
	});
	const selectedId = $derived.by(() => {
		void bump;
		return dev.value(defaultDeviceId(devices));
	});
	const name = $derived(deviceName(devices, selectedId));
	/** A select only helps with a choice: one device (or the setting off) shows its name as text. */
	const pickable = $derived(canPickDevice(devices, s.devicePicker));
	const status = $derived(t(`widgets.mic.${statusKey(muted)}`));
	const valueText = $derived(t('widgets.mic.percent', { n: pct }));
	/** The localized "{n}%" / "%{n}" split around the number, so the sign can be drawn smaller. */
	const pctParts = $derived(t('widgets.mic.percent', { n: '\u0000' }).split('\u0000'));

	function onInput(e: Event & { currentTarget: HTMLInputElement }) {
		const v = fromPct(Number(e.currentTarget.value));
		lvl.set(v);
		bump++;
		sendLevel.push(v);
	}

	// The deck grid ignores gestures on input[type=range] and select (no long-press / swipe there).
	function onRangeDown() {
		lvl.hold(true);
	}

	function onRangeUp() {
		lvl.hold(false);
		sendLevel.flush();
	}

	function toggleMute() {
		if (editing) return;
		const next = !muted;
		mute.set(next);
		bump++;
		micSetMuted(next).catch(() => rollback(mute));
	}

	function pickDevice(id: string) {
		if (editing || id === selectedId) return;
		dev.set(id);
		bump++;
		micSetDefaultDevice(id).catch(() => rollback(dev));
	}
</script>

{#snippet micIcon(isMuted: boolean, px: number)}
	<svg width={px} height={px} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" />
		<path d="M19 11a7 7 0 0 1-14 0M12 18v3" />
		{#if isMuted}<path d="M3 3l18 18" />{/if}
	</svg>
{/snippet}

{#snippet statusMeta()}
	<span class="status" class:is-muted={muted} aria-live="polite">
		<span class="dot" aria-hidden="true"></span>{status}
	</span>
{/snippet}

{#snippet pctView()}
	<span class="pct mono" role="img" aria-label={valueText}
		>{#if pctParts[0]}<span class="unit" aria-hidden="true">{pctParts[0]}</span>{/if}<span aria-hidden="true">{pct}</span
		>{#if pctParts[1]}<span class="unit" aria-hidden="true">{pctParts[1]}</span>{/if}</span
	>
{/snippet}

{#snippet deviceSelect()}
	{#if pickable}
		<select
			class="dev-select"
			aria-label={t('widgets.mic.inputDevices')}
			disabled={editing}
			value={selectedId ?? ''}
			onchange={(e) => pickDevice(e.currentTarget.value)}
		>
			{#each devices as d (d.id)}
				<option value={d.id} selected={d.id === selectedId}>{d.name}</option>
			{/each}
		</select>
	{:else}
		<span class="dev-line">{name}</span>
	{/if}
{/snippet}

{#snippet stateIcon()}
	<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" />
		<path d="M19 11a7 7 0 0 1-14 0M12 18v3M3 3l18 18" />
	</svg>
{/snippet}

<section
	class="k-card mic"
	data-size={size}
	data-attention={tauri && available && mic && hasDevice && muted ? 'true' : undefined}
	aria-label={t('widgets.mic.title')}
>
	{#if !tauri || !available}
		<div class="state">
			{@render stateIcon()}
			<span>{!tauri ? t('widgets.common.browserPreview') : t('widgets.common.notAvailable')}</span>
		</div>
	{:else if failed && !mic}
		<div class="state">
			{@render stateIcon()}
			<span class="state-title">{t('widgets.mic.error')}</span>
			<button type="button" class="k-btn" disabled={editing} onclick={() => retryKey++}>{t('widgets.common.retry')}</button>
		</div>
	{:else if !mic}
		<div class="skeleton" role="status" aria-busy="true" aria-label={t('widgets.common.loading')}>
			<span class="bar" style="width: 60%; height: 16px"></span>
			<span class="bar" style="flex: 1"></span>
		</div>
	{:else if !hasDevice}
		<div class="state">
			{@render stateIcon()}
			<span class="state-title">{t(devStatus === 'noDefault' ? 'widgets.mic.noDefault' : 'widgets.mic.noDevice')}</span>
		</div>
	{:else if size === '2x2'}
		<div class="hdr">
			<span class="title">{t('widgets.mic.title')}</span>
			{@render statusMeta()}
		</div>
		<button type="button" class="toggle wide" class:is-muted={muted} aria-pressed={muted} aria-label={t('widgets.mic.muteToggle')} disabled={editing} onclick={toggleMute}>
			{@render micIcon(muted, 24)}
			<span aria-hidden="true">{t(muted ? 'widgets.mic.unmute' : 'widgets.mic.mute')}</span>
		</button>
		<div class="level">
			<input
				type="range"
				class="k-range range"
				use:rangeFill={pct}
				min="0"
				max="100"
				step="1"
				value={pct}
				aria-label={t('widgets.mic.level')}
				aria-valuetext={valueText}
				disabled={editing}
				oninput={onInput}
				onchange={onRangeUp}
				onpointerdown={onRangeDown}
				onpointerup={onRangeUp}
				onpointercancel={onRangeUp}
			/>
			{@render pctView()}
		</div>
		{@render deviceSelect()}
	{:else}
		<button type="button" class="toggle" class:is-muted={muted} aria-pressed={muted} aria-label={t('widgets.mic.muteToggle')} disabled={editing} onclick={toggleMute}>
			{@render micIcon(muted, 28)}
		</button>
		<div class="body">
			<div class="hdr">
				<span class="title">{t('widgets.mic.title')}</span>
				{@render statusMeta()}
			</div>
			{@render pctView()}
			{@render deviceSelect()}
		</div>
	{/if}
</section>

<style>
	.mic {
		container-type: size;
		padding: 18px 20px;
		gap: 10px;
		font-family: var(--k-font-ui);
	}
	.mic[data-size='2x1'] {
		padding: 14px 18px;
		flex-direction: row;
		align-items: center;
		gap: 14px;
	}
	/* The urgent state of this widget is "you are muted": danger, like Agent Status' approval (DESIGN §5.10, §5.11). */
	.mic[data-attention='true'] {
		border-color: var(--k-danger);
	}
	.mono {
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
	}

	/* Header: title 13/600 + meta 11 muted (DESIGN §4.4). */
	.hdr {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
		min-width: 0;
	}
	.title {
		min-width: 0;
		font-size: var(--k-fs-title);
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.status {
		flex-shrink: 0;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
	}
	.dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--k-success);
	}
	.status.is-muted .dot {
		background: var(--k-danger);
	}

	/* Mute toggle: 2×1 square (scales with the card, 52 px floor); 2×2 full width, fills the height left over (DESIGN §5.11). */
	.toggle {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
		padding: 0;
		border: 1px solid var(--k-border);
		border-radius: 14px;
		background: var(--k-inset);
		color: var(--k-text);
		font-family: var(--k-font-ui);
		font-size: 14px;
		font-weight: 600;
	}
	.mic[data-size='2x1'] .toggle {
		width: clamp(52px, 56cqh, 168px);
		height: clamp(52px, 56cqh, 168px);
	}
	.mic[data-size='2x1'] .toggle :global(svg) {
		width: max(28px, min(80px, 26cqh));
		height: max(28px, min(80px, 26cqh));
	}
	.toggle.wide {
		flex: 1 1 auto;
		min-height: 48px;
		width: 100%;
		gap: max(10px, 1.6cqh);
		font-size: max(14px, min(32px, 3.6cqw, 4cqh));
		border-radius: max(14px, min(28px, 3cqh));
	}
	.toggle.wide :global(svg) {
		width: max(24px, min(96px, 11cqh));
		height: max(24px, min(96px, 11cqh));
	}
	.toggle.is-muted {
		/* Text mixes toward --k-text like the Agent Status waiting text (DECISIONS 107): plain danger misses 4.5:1 in light themes. */
		color: color-mix(in srgb, var(--k-danger) 35%, var(--k-text));
		border-color: var(--k-danger);
		background: color-mix(in srgb, var(--k-danger) 14%, var(--k-inset));
	}

	.body {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 4px;
	}
	.dev-line {
		min-width: 0;
		flex-shrink: 0;
		font-size: max(12px, min(20px, 2.4cqw));
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	/* Native device select: 36 px in the compact 2×1, 44 px and up in the 2×2 (DESIGN §5.11). */
	.dev-select {
		box-sizing: border-box;
		flex-shrink: 0;
		width: 100%;
		min-width: 0;
		height: max(36px, min(64px, 11cqh));
		padding: 0 10px;
		border-radius: 10px;
		border: 1px solid var(--k-border);
		background: var(--k-inset);
		color: var(--k-text);
		font-family: var(--k-font-ui);
		font-size: max(12px, min(20px, 2.2cqw));
		text-overflow: ellipsis;
	}
	/* 36 px only where the 1024×600 2×1 card has no room; any taller card gets the 44 px touch target. */
	@container (height >= 150px) {
		.dev-select {
			min-height: 44px;
		}
	}
	.mic[data-size='2x2'] .dev-select {
		height: max(44px, min(80px, 7cqh));
		padding: 0 12px;
		font-size: max(13px, min(22px, 2.6cqw));
		border-radius: 12px;
	}
	.dev-select:disabled {
		opacity: 0.55;
	}
	.pct {
		line-height: 1;
		font-size: max(16px, min(80px, 8cqw, 40cqh));
		font-weight: 500;
		letter-spacing: -0.03em;
	}
	.unit {
		font-size: max(10px, 0.5em);
		color: var(--k-text-muted);
		letter-spacing: 0;
		margin: 0 0.1em;
	}

	/* 2×2 level row: slider + mono percent. */
	.level {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 44px;
	}
	.level .pct {
		flex-shrink: 0;
		min-width: 3.4ch;
		text-align: right;
		font-size: max(18px, min(44px, 4.6cqw));
	}
	/* Shared .k-range look (app.css); only layout here. */
	.range {
		flex: 1;
		min-width: 0;
		margin: 0;
		touch-action: none;
	}

	/* States */
	.state {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		text-align: center;
		font-size: 12px;
		color: var(--k-text-muted);
		min-height: 0;
	}
	.mic[data-size='2x1'] .state {
		flex-direction: row;
		gap: 10px;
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
		justify-content: center;
		gap: 10px;
		min-height: 0;
	}
	.mic[data-size='2x1'] .skeleton .bar:last-child {
		flex: 0 0 24px;
	}
	.bar {
		display: block;
		border-radius: 8px;
		background: var(--k-inset);
	}

	/* 1024×600: a 2×2 cell is ~248 px tall. Tighter gaps keep the toggle, slider and select all in view. */
	@container (height < 270px) {
		.mic[data-size='2x2'] {
			gap: 8px;
			padding-block: 14px;
		}
	}
</style>
