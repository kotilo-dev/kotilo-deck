<script lang="ts">
	/**
	 * Deck shell (DESIGN §4): background layer → top bar + workspace grid (content layer) → overlays.
	 * Appearance layers and burn-in follow SPEC §5.3 / §2; settings and workspace edits made in the
	 * settings window arrive via `settings://changed` / `workspace://changed` and apply live.
	 */
	import { onMount, untrack } from 'svelte';
	import { fly } from 'svelte/transition';
	import {
		calendarUpcoming,
		crashLast,
		hasBackend,
		idleSubscribe,
		idleUnsubscribe,
		isRemote,
		isTauri,
		logFrontendError,
		on,
		pomodoroState,
		wallpaperList,
		type CrashReport,
		type Wallpaper
	} from '#lib/ipc/index.ts';
	import { wallpaperSrc } from '#lib/ipc/transport.ts';
	import { t } from '#lib/i18n/index.ts';
	import { applyTheme, effectiveThemeId, getTheme, pairFor, themes } from '#lib/theme/index.ts';
	import { AutoSwitcher, defaultBackend, needsCalendar, WorkspaceStore } from '#lib/workspace/index.ts';
	import { subscribeTick } from '#lib/time/index.ts';
	import {
		Ambient,
		backdropValue,
		refreshUserThemes,
		resolveBackground,
		resolveBlur,
		resolveLook,
		resolveScrim,
		resolveSurfaceOpacity
	} from '#lib/settings/index.ts';
	import { approvals, APPROVAL_UNDO_MS, COUNT_GRACE_MS, type ApprovalEvent } from '#lib/companion/index.ts';
	import { DeckUi, setDeck, sizesOf } from '#lib/ui/deck.svelte.ts';
	import { openSettingsAt } from '#lib/ui/companion.svelte.ts';
	import ClockFace from '#lib/ui/ClockFace.svelte';
	import DeckGrid from '#lib/ui/DeckGrid.svelte';
	import ApprovalSheet from '#lib/ui/ApprovalSheet.svelte';
	import SettingsSheet from '#lib/ui/SettingsSheet.svelte';
	import Toast from '#lib/ui/Toast.svelte';
	import TopBar from '#lib/ui/TopBar.svelte';
	import WidgetDrawer from '#lib/ui/WidgetDrawer.svelte';
	import CrashBanner from '#lib/ui/CrashBanner.svelte';
	import Onboarding from '#lib/onboarding/Onboarding.svelte';
	import { shouldShowOnboarding } from '#lib/onboarding/index.ts';
	import { installErrorHooks } from '#lib/crash/index.ts';

	const backend = defaultBackend();
	const ui = new DeckUi();
	const store = new WorkspaceStore(backend, {
		sizesOf,
		viewport: () => ({ width: window.innerWidth, height: window.innerHeight }),
		onError: (message) => ui.say(message, 'warning', 6000)
	});
	const ambient = new Ambient({ settings: () => store.settings });
	setDeck({ store, ui });
	// LAN remote: a layout shown reflowed for this device's orientation is a view only (DECISIONS 68).
	const lockReason = () => {
		const lock = store.layoutLock;
		return lock ? t(lock === 'portrait' ? 'remote.rotateToEditPortrait' : 'remote.rotateToEditLandscape') : null;
	};
	ui.editBlock = lockReason;

	// Auto-switch rules (SPEC §4.1): evaluated here on the shared minute tick and pomodoro/calendar events.
	const AUTO_SWITCH_KEY = 'kotilo-deck:autoswitch-last';
	const switcher = new AutoSwitcher({
		rules: () => store.settings.autoSwitch,
		hasWorkspace: (id) => store.workspaces.some((w) => w.id === id),
		activeId: () => store.activeId,
		hasAgents: (id) => store.workspaces.some((w) => w.id === id && w.widgets.some((x) => x.widget === 'agents')),
		// Never yank the layout away mid-edit: the switcher defers the trigger until edit mode ends.
		// Same under an open Review sheet.
		held: () => ui.editing || approvals.reviewing !== null,
		switchTo: (id) => {
			store.switchTo(id);
			const name = store.workspaces.find((w) => w.id === id)?.name ?? id;
			ui.say(t('shell.autoSwitch.switched', { name }));
		},
		// Idle switches: no toast; shown without persisting so a quit while idle boots into the workspace the
		// user was on (DECISIONS 126). A redirected trigger persists its workspace as the one to return to.
		idleSwitchTo: (id) => store.showTemporarily(id),
		idleRestoreTo: (id) => store.leaveTemporary(id),
		idleSettle: () => store.commitTemporary(),
		idleRememberReturn: (id) => store.rememberActive(id),
		loadLast: () => {
			try {
				const v = Number(localStorage.getItem(AUTO_SWITCH_KEY));
				return Number.isFinite(v) && v > 0 ? v : null;
			} catch {
				return null;
			}
		},
		saveLast: (ms) => {
			try {
				localStorage.setItem(AUTO_SWITCH_KEY, String(ms));
			} catch {
				// Without storage a restart may catch up once more; harmless.
			}
		}
	});
	/** Approval decisions → toasts (APPROVALS-AND-SCALE §4.3). The store keeps the undo window, not the toast. */
	let decisionNotice: number | null = null;
	function onApproval(e: ApprovalEvent) {
		const { id, summary: full } = e.approval;
		const summary = full.length > 80 ? `${full.slice(0, 79)}…` : full;
		switch (e.type) {
			case 'deciding':
				ui.say(t(e.decision === 'approve' ? 'shell.approvals.approving' : 'shell.approvals.denying', { summary }), 'info', APPROVAL_UNDO_MS, {
					label: t('shell.edit.undo'),
					undo: true,
					run: () => approvals.undo(id)
				});
				decisionNotice = ui.notice?.id ?? null;
				return;
			case 'sending':
				// Undo is over: never leave a button that does nothing (another toast may have replaced it).
				if (decisionNotice !== null && ui.notice?.id === decisionNotice) ui.dismiss();
				return;
			case 'answered-elsewhere':
				return ui.say(t('shell.approvals.answered'));
			case 'disconnected':
				return ui.say(t('shell.approvals.disconnected'), 'warning', 6000);
			case 'failed':
				return ui.say(t('shell.approvals.failed', { summary }), 'warning', 6000);
		}
	}
	const wantsCalendar = $derived(needsCalendar(store.settings.autoSwitch));

	async function loadEvents() {
		if (!hasBackend() || !wantsCalendar) {
			switcher.setEvents([]);
			return;
		}
		try {
			switcher.setEvents((await calendarUpcoming(20, 1)).events);
		} catch {
			// Feed errors show in the calendar widget / settings; rules just don't fire meanwhile.
		}
	}

	$effect(() => {
		if (!store.ready) return;
		void wantsCalendar;
		untrack(() => void loadEvents());
	});

	$effect(() => {
		if (!store.ready) return;
		return untrack(() => {
			switcher.start(Date.now());
			// Minute tick: paused while hidden and fired right after showing, which is when the switcher
			// catches up on the latest due rule.
			return subscribeTick((now) => switcher.evaluate(now.getTime()));
		});
	});

	// Idle rules (host only): the backend watches whole-computer idle time for these thresholds and emits
	// `idle://state` on level changes only; nothing polls here. Subscribe/unsubscribe calls are chained so a
	// threshold change (cleanup, then subscribe) reaches the backend in order.
	const idleKey = $derived(
		[
			...new Set(
				store.settings.autoSwitch
					.flatMap((r) =>
						r.enabled && r.trigger.type === 'idle' && store.workspaces.some((w) => w.id === r.workspace) ? [r.trigger.minutes * 60] : []
					)
					.sort((a, b) => a - b)
			)
		].join(',')
	);
	let idleChain: Promise<unknown> = Promise.resolve();
	$effect(() => {
		if (!store.ready || !isTauri() || isRemote()) return;
		if (!idleKey) {
			// Last idle rule gone (or disabled): no event will ever come, so end any idle episode now.
			untrack(() => switcher.idleState(null));
			return;
		}
		const thresholds = idleKey.split(',').map(Number);
		idleChain = idleChain.then(() => idleSubscribe(thresholds)).catch(() => {});
		return () => {
			idleChain = idleChain.then(() => idleUnsubscribe()).catch(() => {});
		};
	});

	$effect(() => {
		const id = store.activeId;
		untrack(() => switcher.workspaceShown(id));
	});

	// Pending approvals → auto-switch rule. A reconnect clears the snapshot for a moment, so an unknown count
	// keeps the last one for a while instead of switching back and forth.
	$effect(() => {
		if (!store.ready || !ambient.visible) return;
		const count = approvals.count;
		if (count !== null) {
			untrack(() => switcher.approvalsWaiting(count));
			return;
		}
		const timer = setTimeout(() => switcher.approvalsWaiting(0), COUNT_GRACE_MS);
		return () => clearTimeout(timer);
	});

	// Idle: the sheet is in the top layer, above the wake layer, so the waking tap could hit Approve.
	$effect(() => {
		if (ambient.idle) approvals.closeReview();
	});

	// Edit mode ended (Done, Esc, layout lock…) or the Review sheet closed: apply an auto-switch that fired meanwhile, if still due.
	let wasHeld = false;
	$effect(() => {
		const held = ui.editing || approvals.reviewing !== null;
		if (wasHeld && !held) untrack(() => switcher.resume(Date.now()));
		wasHeld = held;
	});

	let wallpapers = $state<Wallpaper[]>([]);

	// First-run onboarding (Phase 5): host only, when settings say not completed (also after Settings ▸
	// About ▸ "Run setup again", which arrives as settings://changed). `?onboarding` forces it in a browser.
	let onboardingDismissed = $state(false);
	const onboardingCompleted = $derived(store.settings.onboarding?.completed ?? true);
	const showOnboarding = $derived(
		store.ready &&
			shouldShowOnboarding({
				remote: isRemote(),
				tauri: isTauri(),
				search: location.search,
				completed: onboardingCompleted,
				dismissed: onboardingDismissed
			})
	);
	/**
	 * Closed by the user: stays closed for this session if the write fails. Once completed:true is saved
	 * on the host the flag is cleared, so a later "Run setup again" shows it (the forced browser demo
	 * stays closed until reload).
	 */
	function onboardingDone(saved: Promise<void>) {
		onboardingDismissed = true;
		if (isTauri()) saved.then(() => (onboardingDismissed = false), () => {});
	}

	// Last run crashed (Phase 5): non-blocking banner, held back while onboarding is up.
	let crash = $state<CrashReport | null>(null);

	// Effective theme = workspace override → global setting → default, then the light/dark pair when the
	// auto switch asks for the other variant. Only CSS custom properties change, so switching is instant.
	const theme = $derived.by(() => {
		const base = getTheme(effectiveThemeId(store.active?.theme, store.settings.theme));
		return pairFor(base, ambient.wanted, (id) => themes.get(id));
	});
	const background = $derived(resolveBackground(store.active?.appearance, store.settings.appearance));
	const wallpaper = $derived.by(() => {
		if (background.mode !== 'wallpaper') return null;
		const w = wallpapers.find((x) => x.name === background.wallpaper);
		return w ? { kind: w.kind, src: wallpaperSrc(w) } : null;
	});

	$effect(() => {
		if (!store.ready) return;
		const ws = store.active;
		const global = store.settings.appearance;
		// Glass look (DESIGN §4.5): only over a wallpaper or transparent background.
		const look = resolveLook(ws?.appearance, global, background.mode);
		const surface = resolveSurfaceOpacity(ws?.appearance, global, theme, look);
		const blur = resolveBlur(undefined, ws?.appearance, global);
		const root = document.documentElement;
		applyTheme(theme, root, surface, { look, scrim: resolveScrim(global) });
		root.style.setProperty('--k-backdrop', backdropValue(blur, look));
		root.dataset.look = look;
		ui.look = { surfaceOpacity: surface, blur, look };
	});

	$effect(() => {
		document.documentElement.style.setProperty('--k-dim', String(ambient.dim));
	});

	$effect(() => {
		// Transparent = html/body transparent too (the window itself is made transparent by the backend).
		document.documentElement.dataset.bg = store.ready ? background.mode : 'solid';
	});

	// A wallpaper named in settings but not in our list (just imported in the settings window) → re-list.
	$effect(() => {
		const name = background.mode === 'wallpaper' ? background.wallpaper : null;
		if (!name || !hasBackend()) return;
		untrack(() => {
			if (!wallpapers.some((w) => w.name === name)) void loadWallpapers();
		});
	});

	// Persist immediately when leaving edit mode instead of waiting for the debounce.
	$effect(() => {
		if (store.ready && !ui.editing) untrack(() => void store.flush());
	});

	let videoEl = $state<HTMLVideoElement>();
	$effect(() => {
		// Looping wallpaper video: paused while the deck is hidden, under the opaque clock face, or with
		// reduced motion, so nothing decodes frames nobody sees.
		if (!videoEl) return;
		if (ambient.visible && !ambient.clockFace && !ui.reducedMotion) void videoEl.play().catch(() => {});
		else videoEl.pause();
	});

	async function loadWallpapers() {
		if (!hasBackend()) return;
		try {
			wallpapers = await wallpaperList();
		} catch (e) {
			console.warn('kotilo-deck: wallpapers unavailable', e);
		}
	}

	async function loadUserThemes() {
		const errors = await refreshUserThemes();
		if (errors.length) {
			ui.say(t('shell.theme.userSkipped', { count: errors.length, names: errors.map((e) => e.label).join(', ') }), 'warning', 8000);
		}
	}

	onMount(() => {
		const motion = matchMedia('(prefers-reduced-motion: reduce)');
		const onMotion = () => (ui.reducedMotion = motion.matches);
		onMotion();
		motion.addEventListener('change', onMotion);
		const stopAmbient = ambient.start();
		const stopCompanion = ui.companion.start();
		const offApproval = approvals.onEvent(onApproval);
		const stopApprovals = approvals.start();
		if (hasBackend()) void pomodoroState().then((s) => switcher.seedPomodoro(s), () => switcher.seedPomodoro(null));

		// Host only: uncaught errors → backend log; previous crash → banner.
		const stopErrorHooks = isTauri() ? installErrorHooks(window, logFrontendError) : () => {};
		if (isTauri()) {
			crashLast()
				.then((c) => (crash = c))
				.catch(() => {});
		}

		void store.init();
		void loadUserThemes();
		void loadWallpapers();
		backend
			.capabilities()
			.then((caps) => (ui.capabilities = new Set(caps)))
			.catch(() => (ui.capabilities = new Set()));

		let reloadTimer: ReturnType<typeof setTimeout> | undefined;
		const unwatch = backend.watch({
			settings: (s) => store.ready && store.applyRemoteSettings(s),
			workspaces: () => {
				clearTimeout(reloadTimer);
				reloadTimer = setTimeout(() => store.ready && void store.reload(), 150);
			}
		});

		// The host's tray, hotkey and monitor drive the host deck only: a remote device keeps its own workspace.
		const hostOnly = isTauri()
			? [
					on('workspace://switch', ({ id }) => store.switchTo(id)),
					on('workspace://cycle', ({ dir }) => store.cycle(dir)),
					on('idle://state', ({ level }) => {
						if (level !== null) approvals.closeReview();
						if (store.ready) switcher.idleState(level);
					}),
					on('monitor://changed', (m) => {
						store.setMonitor(m.name);
						store.applyViewport();
					})
				]
			: [];
		const unlisten = [
			...hostOnly,
			on('theme://user-changed', () => void loadUserThemes()),
			// Before the store is ready the switcher sees no workspaces, so these only record the state.
			on('pomodoro://state', (s) => switcher.pomodoroState(s)),
			on('pomodoro://phase-end', ({ phase }) => switcher.phaseEnd(phase)),
			on('calendar://changed', () => store.ready && void loadEvents()),
			// Tray Quit: the backend hides the windows and exits ~500 ms later; write pending edits now.
			on('deck://quitting', () => void store.flush())
		];

		let resizeTimer: ReturnType<typeof setTimeout> | undefined;
		const onResize = () => {
			clearTimeout(resizeTimer);
			resizeTimer = setTimeout(() => {
				store.applyViewport();
				// Rotated mid-edit onto a reflowed view: leave edit mode rather than edit a layout that isn't saved.
				const reason = ui.editing ? lockReason() : null;
				if (reason) {
					ui.exitEdit();
					ui.say(reason);
				}
			}, 150);
		};
		const onHide = () => {
			if (document.visibilityState === 'hidden') void store.flush();
		};
		const onPageHide = () => void store.flush();
		window.addEventListener('resize', onResize);
		window.addEventListener('pagehide', onPageHide);
		document.addEventListener('visibilitychange', onHide);

		return () => {
			motion.removeEventListener('change', onMotion);
			stopErrorHooks();
			stopAmbient();
			stopCompanion();
			stopApprovals();
			offApproval();
			unwatch();
			for (const p of unlisten) void p.then((off) => off());
			clearTimeout(resizeTimer);
			clearTimeout(reloadTimer);
			window.removeEventListener('resize', onResize);
			window.removeEventListener('pagehide', onPageHide);
			document.removeEventListener('visibilitychange', onHide);
			void store.flush();
		};
	});

	function overlayOpen(): boolean {
		if (document.querySelector('dialog[open]')) return true;
		try {
			return document.querySelector(':popover-open') !== null;
		} catch {
			return false;
		}
	}

	function openSettings() {
		// Settings live on the host computer only (ARCHITECTURE LAN mode).
		if (isRemote()) return;
		void openSettingsAt().catch((e) => ui.say(String(e), 'warning'));
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.defaultPrevented || !store.ready) return;
		const el = e.target as HTMLElement | null;
		const typing = !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
		if (e.key === 'Escape') {
			if (overlayOpen()) return; // the dialog / popover closes itself
			if (ui.drawerOpen) ui.drawerOpen = false;
			else if (ui.editing) ui.exitEdit();
			return;
		}
		if (typing) return;
		if ((e.ctrlKey || e.metaKey) && e.key === ',') {
			e.preventDefault();
			openSettings();
			return;
		}
		// Everything below acts on the deck: never behind a modal (onboarding, sheets) or popover.
		if (overlayOpen()) return;
		if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z') && ui.runAction(true)) {
			e.preventDefault();
			return;
		}
		// Inside Tauri the global shortcut emits workspace://cycle; handling it here too would double-step.
		if (!isTauri() && e.ctrlKey && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
			e.preventDefault();
			store.cycle(e.key === 'ArrowLeft' ? -1 : 1);
			return;
		}
		if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.altKey && !e.metaKey && !ui.editing) {
			e.preventDefault();
			ui.enterEdit();
		}
	}
</script>

<svelte:window {onkeydown} />

<div class="dim-base" data-mode={background.mode}>
<div class="stack">
	<!-- Background layer (SPEC §5.3): solid --k-bg, wallpaper image/video, or nothing (transparent). -->
	<div class="bg" data-mode={background.mode} aria-hidden="true">
		{#if wallpaper?.kind === 'image'}
			<img src={wallpaper.src} alt="" />
		{:else if wallpaper?.kind === 'video'}
			<video bind:this={videoEl} src={wallpaper.src} muted loop playsinline disablepictureinpicture></video>
		{/if}
		<!-- Glass scrim: keeps text readable over bright wallpapers; transparent in the flat look. -->
		<div class="scrim"></div>
	</div>

	<main class="deck" style:transform={ambient.shift.x || ambient.shift.y ? `translate(${ambient.shift.x}px, ${ambient.shift.y}px)` : undefined}>
		{#if store.ready && store.active}
			<TopBar />
			<div class="stage">
				{#key store.activeId}
					<div class="slide" in:fly={{ x: 48 * store.lastDir, opacity: 0, duration: ui.reducedMotion ? 0 : 200 }}>
						<DeckGrid />
					</div>
				{/key}
			</div>
			{#if ui.editing}
				<WidgetDrawer />
			{/if}
			<SettingsSheet />
			<ApprovalSheet />
			<!-- The Review sheet shows the notice itself (this one would be inert behind it). -->
			{#if approvals.reviewing === null}<Toast />{/if}
			{#if crash && !showOnboarding}
				<CrashBanner {crash} onclose={() => (crash = null)} />
			{/if}
			{#if showOnboarding}
				<Onboarding ondone={onboardingDone} />
			{/if}
		{/if}

		{#if ambient.clockFace}
			<ClockFace now={ambient.now} onwake={() => ambient.wake()} />
		{:else if ambient.idle}
			<!-- Idle dim: the first tap only wakes, it never reaches a widget underneath. -->
			<button type="button" class="wake" data-wake aria-label={t('shell.screensaver.wake')} onclick={() => ambient.wake()}></button>
		{/if}
	</main>
</div>
</div>

<style>
	/*
	 * --k-dim lowers background and content together over 2 s (DESIGN §8), fading toward black so a solid
	 * background and light themes really get darker. Transparent mode fades toward the desktop instead.
	 */
	.dim-base {
		height: 100vh;
		height: 100dvh;
		background: var(--k-dim-base);
	}
	.dim-base[data-mode='transparent'] {
		background: transparent;
	}
	.stack {
		position: relative;
		height: 100%;
		overflow: hidden;
		opacity: var(--k-dim);
		transition: opacity 2s ease;
	}
	.bg {
		position: absolute;
		inset: 0;
		background: var(--k-bg);
	}
	.bg[data-mode='transparent'] {
		background: transparent;
	}
	.scrim {
		position: absolute;
		inset: 0;
		background: var(--k-scrim, transparent);
	}
	.bg img,
	.bg video {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}
	.deck {
		position: relative;
		height: 100%;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	.stage {
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
		overflow: hidden;
	}
	.slide {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.wake {
		position: absolute;
		inset: 0;
		z-index: 40;
		border: 0;
		padding: 0;
		background: transparent;
		cursor: default;
	}
	.wake:focus-visible {
		outline-offset: -4px;
	}
</style>
