<script lang="ts">
	import { locale, t } from '#lib/i18n/index.ts';
	import {
		hasBackend,
		on,
		systemInfo,
		systemSubscribe,
		systemUnsubscribe,
		type SystemInfo,
		type SystemSample
	} from '#lib/ipc/index.ts';
	import { isDeckVisible, onDeckVisibility } from '#lib/time/index.ts';
	import type { WidgetProps } from '../types';
	import {
		busiestCore,
		coreBucket,
		compactRate,
		DISK_WARN,
		diskGb,
		formatRate,
		formatTimeLeft,
		gb,
		gbTotal,
		initialWarn,
		normalizeRates,
		peak,
		percent,
		pushHistory,
		rateParts,
		resolveSlots,
		sparklineArea,
		sparklinePoints,
		stepBatteryWarn,
		stepWarn,
		type Metric,
		type WarnState
	} from './logic';
	import ProcessSheet from './ProcessSheet.svelte';
	import { defaults, type SystemSettings } from './settings';

	let { size, settings, editing, available }: WidgetProps<SystemSettings> = $props();

	const s = $derived({ ...defaults, ...settings });
	const clampNum = (v: unknown, lo: number, hi: number, fallback: number) =>
		Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : fallback;
	const threshold = $derived(clampNum(s.threshold, 1, 99, defaults.threshold));
	const batteryLow = $derived(clampNum(s.batteryLow, 5, 50, defaults.batteryLow));
	const tauri = hasBackend();

	let info = $state<SystemInfo | null>(null);
	let sample = $state<SystemSample | null>(null);
	/** 60-sample windows (DESIGN §5.5): every 4×2 tile has a sparkline. */
	let history = $state<number[]>([]);
	let memHistory = $state<number[]>([]);
	let gpuHistory = $state<number[]>([]);
	/** Raw byte rates; normalised against the window peak when drawn. */
	let rxHistory = $state<number[]>([]);
	let ioHistory = $state<number[]>([]);
	let batHistory = $state<number[]>([]);
	let cpuWarn = $state<WarnState>(initialWarn);
	let memWarn = $state<WarnState>(initialWarn);
	let gpuWarn = $state<WarnState>(initialWarn);
	let diskWarn = $state<WarnState>(initialWarn);
	let batWarn = $state<WarnState>(initialWarn);
	let failed = $state(false);

	function onSample(next: SystemSample) {
		sample = next;
		const mem = percent(next.memUsed, next.memTotal);
		history = pushHistory(history, next.cpu);
		memHistory = pushHistory(memHistory, mem);
		cpuWarn = stepWarn(cpuWarn, next.cpu, threshold);
		memWarn = stepWarn(memWarn, mem, threshold);
		// A metric the platform stops reporting drops its history and warning with it.
		gpuHistory = next.gpu == null ? [] : pushHistory(gpuHistory, next.gpu);
		gpuWarn = next.gpu == null ? initialWarn : stepWarn(gpuWarn, next.gpu, threshold);
		rxHistory = next.net ? pushHistory(rxHistory, next.net.rxBps) : [];
		const d = next.disk;
		ioHistory = d ? pushHistory(ioHistory, d.readBps + d.writeBps) : [];
		diskWarn = d ? stepWarn(diskWarn, percent(d.used, d.total), DISK_WARN) : initialWarn;
		const b = next.battery;
		batHistory = b ? pushHistory(batHistory, b.percent) : [];
		batWarn = b ? stepBatteryWarn(batWarn, b.percent, b.onAc, batteryLow) : initialWarn;
	}

	// Deck hidden to tray / minimised → drop the subscription so the backend sampler stops (idle budget).
	// `deck://visibility` is the primary signal (WebView2 may not flip document.hidden), document.hidden secondary.
	let visible = $state(isDeckVisible());
	$effect(() => onDeckVisibility((v) => (visible = v)));

	// Backend samples only while subscribed (ref-counted): pair every subscribe with an unsubscribe.
	$effect(() => {
		if (!available || !tauri || !visible) return;
		let disposed = false;
		let unlisten: (() => void) | null = null;
		failed = false;
		systemInfo()
			.then((i) => {
				if (!disposed) info = i;
			})
			.catch(() => {});
		on('system://sample', onSample)
			.then((u) => (disposed ? u() : (unlisten = u)))
			.catch(() => {});
		const subscribed = systemSubscribe().then(
			() => true,
			() => {
				if (!disposed) failed = true;
				return false;
			}
		);
		return () => {
			disposed = true;
			unlisten?.();
			subscribed.then((ok) => {
				if (ok) systemUnsubscribe().catch(() => {});
			});
		};
	});

	let sheet: ProcessSheet | undefined = $state();

	const tileLabel = (key: string, warn: boolean) => (warn ? `${t(key)} · ${t('widgets.system.warn')}` : t(key));

	type Kind = 'cpu' | 'mem' | 'gpu' | 'net' | 'disk' | 'bat';
	/** Everything a metric needs to draw itself at any size. */
	interface View {
		metric: Metric;
		kind: Kind;
		label: string;
		/** Hero number and its unit ("%", "MB/s"). */
		num: string;
		unit: string;
		/** 2×2 meter text, and the optional second line under its bar. */
		line: string;
		extra?: string;
		/** 4×2 tile / 2×1 sub-labels. */
		sub: string;
		sub2?: string;
		/** Narrow-tile form of `sub2` (4×2 under ~700 px wide). */
		sub2Short?: string;
		/** Bar fill 0–100 and the sparkline window 0–100. */
		pct: number;
		hist: number[];
		warn: WarnState;
		charging?: boolean;
	}

	function buildView(metric: Metric, x: SystemSample): View | null {
		const pctView = (kind: Kind, label: string, value: number, hist: number[], warn: WarnState, rest: Partial<View>): View => ({
			metric,
			kind,
			label,
			num: String(Math.round(value)),
			unit: '%',
			line: `${Math.round(value)}%`,
			sub: '',
			pct: value,
			hist,
			warn,
			...rest
		});
		switch (metric) {
			case 'cpu': {
				const p = peak(history);
				return pctView('cpu', 'widgets.system.cpu', x.cpu, history, cpuWarn, {
					sub: p === null ? '' : t('widgets.system.peak', { n: p })
				});
			}
			case 'memory': {
				const used = gb(x.memUsed, locale);
				const total = gbTotal(x.memTotal, locale);
				return pctView('mem', 'widgets.system.memory', percent(x.memUsed, x.memTotal), memHistory, memWarn, {
					line: t('widgets.system.memSlash', { used, total }),
					sub: t('widgets.system.memOf', { used, total })
				});
			}
			case 'gpu':
				return x.gpu == null
					? null
					: pctView('gpu', 'widgets.system.gpu', x.gpu, gpuHistory, gpuWarn, { sub: info?.gpuName ?? '' });
			case 'network': {
				if (!x.net) return null;
				const rx = rateParts(x.net.rxBps, locale);
				const hist = normalizeRates(rxHistory);
				const tx = `↑ ${formatRate(x.net.txBps, locale)}`;
				return {
					metric,
					kind: 'net',
					label: 'widgets.system.network',
					num: rx.num,
					unit: rx.unit,
					line: `↓ ${formatRate(x.net.rxBps, locale)}`,
					extra: tx,
					sub: tx,
					pct: hist.at(-1) ?? 0,
					hist,
					warn: initialWarn
				};
			}
			case 'disk': {
				const d = x.disk;
				if (!d) return null;
				const slash = t('widgets.system.memSlash', { used: diskGb(d.used, locale), total: diskGb(d.total, locale) });
				const rw = (f: (bps: number, locale: string) => string) =>
					`${t('widgets.system.read', { v: f(d.readBps, locale) })} · ${t('widgets.system.write', { v: f(d.writeBps, locale) })}`;
				return pctView('disk', 'widgets.system.disk', percent(d.used, d.total), normalizeRates(ioHistory), diskWarn, {
					line: slash,
					sub: slash,
					sub2: rw(formatRate),
					sub2Short: rw(compactRate)
				});
			}
			case 'battery': {
				const b = x.battery;
				if (!b) return null;
				const left =
					b.secondsLeft != null && !b.onAc
						? t('widgets.system.timeLeft', { time: formatTimeLeft(b.secondsLeft, {
								hm: t('widgets.system.timeHM'),
								h: t('widgets.system.timeH'),
								m: t('widgets.system.timeM')
							}) })
						: undefined;
				return pctView('bat', 'widgets.system.battery', b.percent, batHistory, batWarn, {
					sub: t(b.charging ? 'widgets.system.charging' : b.onAc ? 'widgets.system.pluggedIn' : 'widgets.system.discharging'),
					sub2: left,
					charging: b.charging
				});
			}
		}
	}

	// Duplicates show once (first wins); unavailable metrics are hidden, the rest move up.
	const views = $derived.by<View[]>(() => {
		if (!sample) return [];
		const x = sample;
		const slots = resolveSlots([s.slot1, s.slot2, s.slot3], {
			cpu: true,
			memory: true,
			gpu: x.gpu != null,
			network: !!x.net,
			disk: !!x.disk,
			battery: !!x.battery
		});
		return slots.map((m) => buildView(m, x)).filter((v): v is View => v !== null);
	});
	const hasCpu = $derived(views.some((v) => v.kind === 'cpu'));
	const warnViews = $derived(views.filter((v) => v.warn.warn));
	const anyWarn = $derived(warnViews.length > 0);
	const worst = $derived(warnViews.reduce((a, b) => (b.warn.over > a.warn.over ? b : a), warnViews[0]));
	const warnMeta = $derived(
		worst
			? t(worst.kind === 'bat' ? 'widgets.system.under' : 'widgets.system.over', {
					n: worst.warn.over,
					x: worst.kind === 'bat' ? batteryLow : worst.kind === 'disk' ? DISK_WARN : threshold
				})
			: ''
	);
	const cores = $derived(sample?.perCore ?? []);
	const busiest = $derived(busiestCore(cores));
	const cpuName = $derived(info?.cpuName ?? '');
	const wideMeta = $derived(
		[cpuName, info ? t('widgets.system.cores', { n: info.cores }) : null, t('widgets.system.tapHint')]
			.filter(Boolean)
			.join(' · ')
	);
	/** 2×1: activity metrics get a sparkline, fill-level metrics a bar. */
	const sparkKinds: Kind[] = ['cpu', 'gpu', 'net'];
</script>

{#snippet bolt(px: number)}
	<svg class="bolt" width={px} height={px} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="M13 2 4 14h7l-1 8 9-12h-7z" />
	</svg>
{/snippet}

{#snippet spark(values: number[], height: number, warn: boolean)}
	<!-- 2×2: fixed-height line with its area fill. -->
	<svg class="spark cpu" class:warn style:height="{height}px" viewBox="0 0 240 {height}" preserveAspectRatio="none" aria-hidden="true">
		<polygon points={sparklineArea(values, 240, height)} />
		<polyline points={sparklinePoints(values, 240, height)} />
	</svg>
{/snippet}

{#snippet tileSpark(values: number[], kind: Kind, warn: boolean)}
	<!-- 4×2: fills the tile's free height and bleeds to its left, right and bottom edges. -->
	<svg class="spark tile-spark {kind}" class:warn viewBox="0 0 240 100" preserveAspectRatio="none" aria-hidden="true">
		<polygon points={sparklineArea(values, 240, 100, undefined, 2)} />
		<polyline points={sparklinePoints(values, 240, 100, undefined, 2)} />
	</svg>
{/snippet}

{#snippet meter(v: View)}
	<div class="meter">
		<div class="row">
			<span class="label">{t(v.label)}{#if v.charging}<span class="bolt-wrap">{@render bolt(12)}</span>{/if}</span>
			<span class="mono val-s" class:warn-text={v.warn.warn}>
				{v.line}{#if v.warn.warn}<span class="warn-tag">{t('widgets.system.warn')}</span>{/if}
			</span>
		</div>
		<div class="track"><div class="fill {v.kind}" class:warn={v.warn.warn} style="width: {v.pct}%"></div></div>
		{#if v.extra}<span class="mono extra">{v.extra}</span>{/if}
	</div>
{/snippet}

{#snippet hero(v: View)}
	{#if v.kind === 'net'}<span class="dir">↓</span>{/if}{v.num}<span class="unit" class:gap={v.unit !== '%'}>{v.unit}</span>{#if v.charging}<span class="bolt-wrap hero-bolt">{@render bolt(14)}</span>{/if}
{/snippet}

<section
	class="k-card system"
	data-size={size}
	data-attention={anyWarn ? 'true' : undefined}
	aria-label={t('widgets.system.title')}
>
	{#if !available || !tauri}
		<header class="hdr">
			<span class="title">{t('widgets.system.title')}</span>
		</header>
		<div class="state">
			<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<rect x="4" y="4" width="16" height="16" rx="2" />
				<rect x="9" y="9" width="6" height="6" />
				<path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
			</svg>
			<span>{!available ? t('widgets.common.notAvailable') : t('widgets.common.browserPreview')}</span>
		</div>
	{:else}
		<header class="hdr">
			<span class="title">{t('widgets.system.title')}</span>
			<span class="meta" class:warn-text={anyWarn}>
				{anyWarn ? warnMeta : size === '4x2' ? wideMeta : t('widgets.system.window')}
			</span>
		</header>

		{#if !sample}
			<div class="skeleton" aria-busy="true" aria-label={t('widgets.common.loading')}>
				{#if failed}
					<span class="state-inline">{t('widgets.common.notAvailable')}</span>
				{:else}
					<span class="bar" style="height: 56px"></span>
					<span class="bar" style="height: 22px"></span>
					<span class="bar" style="height: 22px"></span>
				{/if}
			</div>
		{:else if views.length === 0}
			<div class="state"><span>{t('widgets.system.empty')}</span></div>
		{:else if size === '2x1'}
			{@const v = views[0]}
			<div class="one">
				<div class="one-top">
					<span class="tiny">{tileLabel(v.label, v.warn.warn)}</span>
					<span class="sub">{v.sub2 ?? v.sub}</span>
				</div>
				<div class="one-main">
					<span class="mono val-o" class:warn-text={v.warn.warn}>{@render hero(v)}</span>
					<div class="vis">
						{#if sparkKinds.includes(v.kind)}
							{@render tileSpark(v.hist, v.kind, v.warn.warn)}
						{:else}
							<div class="track"><div class="fill {v.kind}" class:warn={v.warn.warn} style="width: {v.pct}%"></div></div>
						{/if}
					</div>
				</div>
			</div>
		{:else if size === '4x2'}
			<div class="tiles" style="grid-template-columns: repeat({views.length}, minmax(0, 1fr))">
				{#each views as v (v.metric)}
					<div class="tile" class:warn={v.warn.warn}>
						<span class="tiny">{tileLabel(v.label, v.warn.warn)}</span>
						<span class="mono val-l">{@render hero(v)}</span>
						<span class="sub">{v.sub}</span>
						{#if v.sub2}
							<span class="sub">
								{#if v.sub2Short}<span class="full">{v.sub2}</span><span class="short">{v.sub2Short}</span>{:else}{v.sub2}{/if}
							</span>
						{/if}
						{@render tileSpark(v.hist, v.kind, v.warn.warn)}
					</div>
				{/each}
			</div>
			{#if hasCpu}
				<div class="cores-block">
					<div class="cores-head">
						<span class="tiny">{t('widgets.system.coresLabel')}</span>
						{#if busiest}<span class="mono busiest">{t('widgets.system.busiest', { n: busiest.core, x: busiest.load })}</span>{/if}
					</div>
					<!-- Height carries the load; colour (info / accent / warning) is a second cue, never the only one. -->
					<div class="cores" class:dense={cores.length > 32} role="img" aria-label={t('widgets.system.perCore')}>
						{#each cores as c, i (i)}
							<div class="core {coreBucket(c, threshold)}" style="height: {Math.max(4, Math.min(100, c))}%"></div>
						{/each}
					</div>
				</div>
			{/if}
		{:else}
			{#each views as v (v.metric)}
				{#if v.kind === 'cpu'}
					<div class="cpu">
						<div class="row">
							<span class="label">{t(v.label)}</span>
							<span class="mono val-m" class:warn-text={v.warn.warn}>{v.line}</span>
						</div>
						{@render spark(v.hist, 36, v.warn.warn)}
					</div>
				{:else}
					{@render meter(v)}
				{/if}
			{/each}
		{/if}

		{#if !editing && sample}
			<button type="button" class="cover" aria-haspopup="dialog" aria-label={t('widgets.system.open')} onclick={() => sheet?.open()}
			></button>
		{/if}
		<ProcessSheet bind:this={sheet} />
	{/if}
</section>

<style>
	.system {
		--warn-text: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
		container-type: size;
		position: relative;
		padding: 18px 20px;
		gap: 12px;
		font-family: var(--k-font-ui);
	}
	.system[data-size='4x2'] {
		padding: 18px 22px;
	}
	.mono {
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
	}
	.hdr {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		min-width: 0;
	}
	.title {
		font-size: var(--k-fs-title);
		font-weight: 600;
		flex-shrink: 0;
	}
	.meta {
		font-size: var(--k-fs-meta);
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		min-width: 0;
	}
	.warn-text {
		color: var(--warn-text);
	}
	.row {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 8px;
	}
	.label {
		font-size: 12px;
		color: var(--k-text-muted);
	}
	.cpu,
	.meter {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-height: 0;
	}
	.meter {
		gap: 6px;
	}
	.val-m {
		font-size: 20px;
		font-weight: 500;
	}
	.val-s {
		font-size: 13px;
		white-space: nowrap;
	}
	.warn-tag {
		margin-left: 6px;
		font-family: var(--k-font-ui);
	}
	/* Line colour via `color`: CPU accent, memory info, GPU accent-2, warning in warn state (DESIGN §5.5). */
	.spark {
		display: block;
		width: 100%;
		flex-shrink: 0;
		color: var(--k-accent);
	}
	.spark.mem {
		color: var(--k-info);
	}
	.spark.gpu,
	.spark.net {
		color: var(--k-accent-2);
	}
	.spark.disk {
		color: var(--k-info);
	}
	.spark.bat {
		color: var(--k-success);
	}
	.spark.warn {
		color: var(--k-warning);
	}
	.spark polyline {
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linejoin: round;
		stroke-linecap: round;
		vector-effect: non-scaling-stroke;
	}
	.spark polygon {
		fill: color-mix(in srgb, currentColor var(--k-spark-fill), transparent);
		stroke: none;
	}
	.tile-spark {
		flex: 1 1 auto;
		min-height: 24px;
		height: auto;
		/* Bleed to the tile's left, right and bottom edges (the tile clips). */
		width: calc(100% + 2 * var(--tile-px));
		margin: 2px calc(-1 * var(--tile-px)) 0;
	}
	.tile-spark polyline {
		stroke-width: 2.5;
	}
	.track {
		height: 6px;
		border-radius: 3px;
		background: var(--k-inset);
		overflow: hidden;
	}
	.fill {
		height: 100%;
		border-radius: 3px;
		transition: width 200ms ease;
	}
	.fill.mem,
	.fill.disk {
		background: var(--k-info);
	}
	.fill.net {
		background: var(--k-accent-2);
	}
	.fill.bat {
		background: var(--k-success);
	}
	.fill.gpu {
		background: var(--k-accent);
	}
	.fill.warn {
		background: var(--k-warning);
	}

	/* 4×2 */
	.tiles {
		flex: 1;
		min-height: 0;
		display: grid;
		gap: 14px;
	}
	.tile {
		/* Horizontal padding, shared with the sparkline's bleed. */
		--tile-px: clamp(14px, 2cqw, 18px);
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		padding: clamp(12px, 3.6cqh, 18px) var(--tile-px) 0;
		border-radius: 14px;
		background: var(--k-inset-deep);
		border: 1px solid var(--k-inset-ring);
	}
	/* Text never shrinks (it would overlap); only the sparkline gives up height. */
	.tile > :not(svg) {
		flex-shrink: 0;
	}
	.tile.warn {
		background: color-mix(in srgb, var(--k-warning) 18%, var(--k-surface));
		border-color: var(--k-warning);
		color: var(--warn-text);
	}
	.tiny {
		font-size: 11px;
		color: var(--k-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.tile.warn .tiny,
	.tile.warn .sub,
	.tile.warn .unit {
		color: var(--warn-text);
	}
	/* Container-scaled hero (DESIGN §3): 32 px at 1024×600, 68 px at 1920×1080. */
	.val-l {
		font-size: max(32px, min(68px, 7.4cqw, calc(15cqh - 5px)));
		font-weight: 500;
		line-height: 1;
		letter-spacing: -0.04em;
	}
	.unit {
		font-size: 0.35em;
		letter-spacing: 0;
		color: var(--k-text-muted);
	}
	/* Rate units ("MB/s") sit a hair off the number; "%" hugs it. */
	.unit.gap {
		margin-left: 0.3em;
	}
	.dir {
		margin-right: 0.15em;
		font-size: 0.7em;
		color: var(--k-text-muted);
	}
	.bolt {
		display: block;
	}
	.bolt-wrap {
		display: inline-flex;
		vertical-align: middle;
		margin-left: 4px;
		color: var(--k-success);
	}
	.hero-bolt {
		font-size: 1rem;
		margin-left: 6px;
	}
	.extra {
		font-size: 11px;
		color: var(--k-text-muted);
		text-align: right;
	}

	/* 2×1: one metric — label / sub row, then a container-scaled value beside a sparkline or bar. */
	.system[data-size='2x1'] {
		padding: 14px 18px;
		gap: 8px;
	}
	.one {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: 6px;
	}
	.one-top {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 12px;
		min-width: 0;
	}
	.one-top > .tiny {
		flex-shrink: 0;
	}
	.one-top > .sub {
		min-width: 0;
	}
	.one-main {
		flex: 1;
		min-height: 0;
		display: flex;
		align-items: center;
		gap: 14px;
	}
	/* Container-scaled hero (DESIGN §3): 32 px at 1024×600, 64 px at 1920×1080. */
	.val-o {
		flex-shrink: 0;
		font-size: max(32px, min(72px, 15cqw, calc(52cqh - 28px)));
		font-weight: 500;
		line-height: 1;
		letter-spacing: -0.04em;
	}
	.vis {
		--tile-px: 0px;
		flex: 1;
		align-self: stretch;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: center;
	}
	.vis .tile-spark {
		min-height: 0;
		margin-top: 0;
	}
	.vis .track {
		height: 8px;
		border-radius: 4px;
	}
	.vis .fill {
		border-radius: 4px;
	}
	.sub {
		font-size: 12px;
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.cores-block {
		display: flex;
		flex-direction: column;
		gap: 8px;
		flex-shrink: 0;
	}
	.cores-head {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 12px;
		min-width: 0;
	}
	.busiest {
		font-size: 11px;
		color: var(--k-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.cores {
		display: flex;
		align-items: flex-end;
		/* 4 px gap / 40 px tall at 1280×720, 8 px / 64 px at 1920×1080 (DESIGN §5.5). */
		gap: clamp(4px, 0.9cqw, 8px);
		height: clamp(40px, calc((100cqh - 220px) / 4), 64px);
	}
	.cores.dense {
		gap: 2px;
	}
	.core {
		flex: 1;
		min-width: 1px;
		border-radius: clamp(3px, 0.65cqw, 6px);
		background: var(--k-accent);
		transition: height 200ms ease;
	}
	.core.low {
		background: var(--k-info);
	}
	.core.high {
		background: var(--k-warning);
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
	.skeleton {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 12px;
		min-height: 0;
	}
	.bar {
		display: block;
		border-radius: 8px;
		background: var(--k-inset);
	}
	.state-inline {
		margin: auto;
		font-size: 12px;
		color: var(--k-text-muted);
	}

	/* Whole card is the tap target for the process sheet. */
	.cover {
		position: absolute;
		inset: 0;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: inherit;
		background: transparent;
		cursor: pointer;
	}
	.cover:focus-visible {
		outline-offset: -3px;
	}

	/* Disk I/O line: full units on wide cards, "R 4.6M · W 1.1M" when the tiles are narrow. */
	.sub .short {
		display: none;
	}
	@container (max-width: 699px) {
		.sub .full {
			display: none;
		}
		.sub .short {
			display: inline;
		}
	}

	/* 1024×600: shrink the secondary pieces, keep the numbers. */
	@container (height < 200px) {
		.system[data-size='4x2'] .cores {
			height: 24px;
		}
		.system[data-size='4x2'] .tile {
			padding: 10px 12px;
		}
	}
	/* Short 4×2 (1024×600 up to ~1280×720): no cores header, thinner sparklines, so the tiles keep their text. */
	@container (height < 320px) {
		.system[data-size='4x2'] .cores-head {
			display: none;
		}
		.system[data-size='4x2'] .tile-spark {
			min-height: 12px;
		}
		.system[data-size='4x2'] .tile {
			gap: 3px;
		}
	}
	@container (height < 190px) {
		.system[data-size='2x2'] .meter .track {
			height: 4px;
		}
	}
</style>
