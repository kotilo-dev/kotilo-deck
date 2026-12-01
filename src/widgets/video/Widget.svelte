<script lang="ts">
	import { untrack } from 'svelte';
	import { t } from '#lib/i18n/index.ts';
	import Icon from '#lib/ui/Icon.svelte';
	import type { WidgetProps } from '../types';
	import { parseVideoUrl, playerSrc, type VideoError, type VideoKind } from './logic';
	import { defaults, type VideoSettings } from './settings';

	let { settings, editing, updateSettings }: WidgetProps<VideoSettings> = $props();
	const uid = $props.id();

	// Settings can come from a LAN workspace_save, so the type is not guaranteed.
	const storedUrl = $derived(typeof settings.url === 'string' ? settings.url : defaults.url);

	/** What the address field shows (starts from the stored address). */
	let input = $state(untrack(() => storedUrl));
	let error = $state<VideoError | null>(null);
	/** The embed or file being played; null = nothing loaded. */
	let video = $state<{ kind: VideoKind; src: string } | null>(null);
	let autoplay = $state(false);
	/** Bumped on every Go so pressing it again restarts the same video. */
	let nonce = $state(0);
	/** The stored address the player currently reflects; keeps our own write from reloading without autoplay. */
	let applied: string | null = null;

	/** A valid stored address is waiting for Go (restore): no player is mounted yet. */
	let pending = $state(false);
	let inputEl: HTMLInputElement | undefined = $state();

	/** Loads `text` into the player; only ever called from Go (a user gesture), so it always autoplays. */
	function load(text: string): boolean {
		const parsed = parseVideoUrl(text);
		if ('error' in parsed) {
			error = parsed.error;
			return false;
		}
		error = null;
		video = parsed;
		pending = false;
		autoplay = true;
		nonce++;
		return true;
	}

	// Mount and external changes (settings sheet, another window): show the stored address, but never mount a
	// player for it. Nothing touches the network until the user presses Go.
	$effect(() => {
		const url = storedUrl;
		untrack(() => {
			if (url === applied) return;
			applied = url;
			// Do not overwrite what the user is typing.
			if (document.activeElement !== inputEl) input = url;
			error = null;
			video = null;
			pending = url.trim() !== '' && 'kind' in parseVideoUrl(url);
		});
	});

	function go() {
		const text = input.trim();
		if (!text) {
			error = 'empty';
			return;
		}
		if (!load(text)) return;
		applied = text;
		input = text;
		updateSettings?.({ url: text });
	}

	function clear() {
		input = '';
		error = null;
		video = null;
		pending = false;
		applied = '';
		updateSettings?.({ url: '' });
	}

	function onkey(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			go();
		}
	}

	/** Not in Svelte's input typings, but WebKit/Chromium honour them. */
	const assist = { autocorrect: 'off', autocapitalize: 'off' } as const;
</script>

<section class="k-card video" data-size="4x2" aria-label={t('widgets.video.title')}>
	<div class="bar">
		<input
			class="k-input addr"
			type="text"
			inputmode="url"
			spellcheck="false"
			autocomplete="off"
			{...assist}
			placeholder={t('widgets.video.placeholder')}
			aria-label={t('widgets.video.address')}
			aria-invalid={error ? 'true' : undefined}
			aria-describedby={`${uid}-msg`}
			disabled={editing}
			bind:this={inputEl}
			bind:value={input}
			onkeydown={onkey}
		/>
		<button type="button" class="k-btn k-btn-primary go" disabled={editing} onclick={go}>{t('widgets.video.go')}</button>
		<button type="button" class="k-btn k-btn-icon" disabled={editing} aria-label={t('widgets.video.clear')} title={t('widgets.video.clear')} onclick={clear}>
			<Icon name="x" size={18} />
		</button>
	</div>
	<p class="msg" id={`${uid}-msg`} role="status">{error ? t(`widgets.video.errors.${error}`) : ''}</p>

	<div class="stage" class:inert={editing}>
		{#if video}
			<div class="box">
				{#key nonce}
					{#if video.kind === 'file'}
						<!-- svelte-ignore a11y_media_has_caption -->
						<video class="player" src={video.src} controls playsinline preload={autoplay ? 'metadata' : 'none'} autoplay={autoplay} aria-label={t('widgets.video.playerLabel')}></video>
					{:else}
						<iframe
							class="player"
							src={playerSrc(video, autoplay)}
							title={t('widgets.video.playerLabel')}
							allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
							allowfullscreen
							referrerpolicy="strict-origin-when-cross-origin"
							sandbox="allow-scripts allow-same-origin"
						></iframe>
					{/if}
				{/key}
			</div>
		{:else}
			<div class="state">
				<Icon name="video" size={26} />
				<span class="state-text">{t(pending ? 'widgets.video.pressGo' : 'widgets.video.empty')}</span>
			</div>
		{/if}
	</div>
</section>

<style>
	.video {
		container-type: size;
		padding: 14px 18px 16px;
		gap: 8px;
		font-family: var(--k-font-ui);
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-shrink: 0;
		min-width: 0;
	}
	.addr {
		flex: 1;
		min-width: 0;
		width: auto;
		font-size: var(--k-fs-body);
	}
	.addr:disabled {
		opacity: 0.6;
	}
	.go {
		flex-shrink: 0;
	}
	.go:disabled,
	.bar :global(.k-btn-icon:disabled) {
		opacity: 0.55;
		cursor: default;
	}
	/* Always one reserved line (empty when fine) so the player never jumps when a message appears. */
	.msg {
		flex-shrink: 0;
		margin: -2px 2px 0;
		min-height: 1.3em;
		font-size: var(--k-fs-meta);
		line-height: 1.3;
		color: color-mix(in srgb, var(--k-warning) 35%, var(--k-text));
	}

	/* Large-card fill rule (DESIGN §3): the 16:9 box takes the biggest size that fits the free area. */
	.stage {
		flex: 1;
		min-height: 0;
		min-width: 0;
		container-type: size;
		display: grid;
		place-items: center;
		border-radius: 12px;
		background: var(--k-inset-deep);
		overflow: hidden;
	}
	.stage.inert {
		pointer-events: none;
	}
	.box {
		width: min(100cqw, calc(100cqh * 16 / 9));
		aspect-ratio: 16 / 9;
		background: var(--k-inset-deep);
	}
	.player {
		display: block;
		width: 100%;
		height: 100%;
		border: 0;
		background: var(--k-inset-deep);
	}

	.state {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		padding: 0 16px;
		text-align: center;
		color: var(--k-text-muted);
	}
	.state-text {
		font-size: var(--k-fs-body);
	}
</style>
