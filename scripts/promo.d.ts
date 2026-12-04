// Types for the director page helpers that scripts/promo.mjs drives inside the page (`window.P`).
export {};

declare global {
	interface Window {
		P: {
			on(sel: string, yes?: boolean): void;
			black(yes: boolean): void;
			caption(kicker: string, title: string): void;
			frame(id: string, r: { x: number; y: number; w: number; h: number }, ms: number, pad?: number): void;
			pointer(x: number, y: number, show?: boolean): void;
			tap(): void;
		};
	}
}
