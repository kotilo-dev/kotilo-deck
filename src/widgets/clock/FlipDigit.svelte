<script lang="ts">
	import { onDestroy, untrack } from 'svelte';

	/** One flip card: shows `value` (a 1-2 digit group). Animates only when `value` changes after mount. */
	let { value }: { value: string } = $props();

	/** Fold time, ms: old top falls (ease-in), then the new bottom lands (ease-out). Keep in sync with the CSS. */
	const FOLD_MS = 440;

	let shown = $state(untrack(() => value));
	let old = $state<string | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		const next = value;
		untrack(() => {
			if (next === shown) return;
			clearTimeout(timer);
			if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
				shown = next;
				old = null;
				return;
			}
			old = shown;
			shown = next;
			timer = setTimeout(() => (old = null), FOLD_MS + 40);
		});
	});
	onDestroy(() => clearTimeout(timer));
</script>

<span class="flip" aria-hidden="true">
	<span class="half top"><span class="txt">{shown}</span></span>
	<span class="half bottom"><span class="txt">{old ?? shown}</span></span>
	{#if old !== null}
		{#key shown}
			<span class="half top flap-top"><span class="txt">{old}</span></span>
			<span class="half bottom flap-bottom"><span class="txt">{shown}</span></span>
		{/key}
	{/if}
	<span class="seam"></span>
</span>

<style>
	/* All sizes in em: the parent sets font-size (container-scaled, DESIGN §5.1). */
	.flip {
		position: relative;
		display: block;
		width: 1.5em;
		height: 1.3em;
		border-radius: 0.12em;
		font-family: var(--k-font-mono);
		font-variant-numeric: tabular-nums;
		font-weight: 500;
		line-height: 1.3em;
		text-align: center;
		color: var(--k-text);
		perspective: 4em;
	}
	.half {
		position: absolute;
		left: 0;
		right: 0;
		height: 50%;
		overflow: hidden;
		background: var(--k-inset-deep);
		box-shadow: inset 0 0 0 1px var(--k-inset-ring);
		backface-visibility: hidden;
	}
	.top {
		top: 0;
		border-radius: 0.12em 0.12em 0 0;
		transform-origin: 50% 100%;
	}
	.bottom {
		bottom: 0;
		border-radius: 0 0 0.12em 0.12em;
		transform-origin: 50% 0;
	}
	.txt {
		position: absolute;
		left: 0;
		right: 0;
		height: 1.3em;
	}
	.top .txt {
		top: 0;
	}
	.bottom .txt {
		bottom: 0;
	}
	/* Hairline across the middle, like the hinge of a real flip card. */
	.seam {
		position: absolute;
		left: 0;
		right: 0;
		top: 50%;
		height: 2px;
		margin-top: -1px;
		background: var(--k-border);
		z-index: 3;
	}
	/* Moving flaps are opaque: on the glass look the translucent face let the digit behind show through
	   mid-fold (a doubled glyph for ~200 ms). The stack inset over card surface over page background keeps
	   the tone close to the resting halves. */
	.flap-top,
	.flap-bottom {
		background:
			linear-gradient(var(--k-inset-deep), var(--k-inset-deep)),
			linear-gradient(var(--k-surface), var(--k-surface)),
			var(--k-bg);
	}
	.flap-top {
		z-index: 2;
		animation: fold-down 220ms ease-in both;
	}
	.flap-bottom {
		z-index: 2;
		animation: fold-up 220ms ease-out 220ms both;
	}
	@keyframes fold-down {
		from {
			transform: rotateX(0deg);
		}
		to {
			transform: rotateX(-90deg);
		}
	}
	@keyframes fold-up {
		from {
			transform: rotateX(90deg);
		}
		to {
			transform: rotateX(0deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.flap-top,
		.flap-bottom {
			animation: none;
			display: none;
		}
	}
</style>
