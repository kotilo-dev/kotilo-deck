/**
 * The deck's one view of the companion snapshot and its approvals, shared by every Agents card, the Review
 * sheet and the top bar. Started once by the deck page; importing it subscribes to nothing.
 */
import {
	companionRespond,
	companionSnapshot,
	companionStatus,
	hasBackend,
	on,
	type Approval,
	type CompanionSnapshot,
	type CompanionStatus
} from '#lib/ipc/index.ts';
import { isDeckVisible, onDeckVisibility } from '#lib/time/index.ts';
import { ApprovalController, isConnected, type ApprovalEvent, type Decision, type Phase } from './approvals';

export class ApprovalStore {
	status = $state.raw<CompanionStatus | null>(null);
	snapshot = $state.raw<CompanionSnapshot | null>(null);
	/** The first status read failed. */
	unreachable = $state(false);
	/** Unanswered approvals, oldest first, including one in its undo window. */
	open = $state.raw<Approval[]>([]);
	#phases = $state.raw<ReadonlyMap<string, Phase>>(new Map());
	readonly connected = $derived(isConnected(this.status));
	/** Open approvals without a decision under way (a failed one counts): what the Review sheet pages through. */
	readonly undecided = $derived(this.open.filter((a) => (this.#phases.get(a.id)?.kind ?? 'failed') === 'failed'));
	/** Pending approvals; null while unknown: not connected, or connected but nothing received yet. */
	readonly count = $derived(this.connected && this.snapshot?.updatedAt != null ? this.open.length : null);
	/** The approval the Review sheet shows; null = closed. Kept when that approval is answered elsewhere. */
	reviewing = $state<string | null>(null);

	#listeners = new Set<(e: ApprovalEvent) => void>();
	#unsubscribe: (() => void) | null = null;
	#ctl = new ApprovalController({
		send: companionRespond,
		delay: (fn, ms) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		},
		changed: () => this.#sync(),
		event: (e) => {
			for (const cb of [...this.#listeners]) cb(e);
		}
	});

	phase(id: string): Phase | null {
		return this.#phases.get(id) ?? null;
	}

	decide(id: string, decision: Decision): boolean {
		return this.#ctl.decide(id, decision);
	}

	/** With the Review sheet open, it goes back to the approval that was taken back. */
	undo(id: string): boolean {
		if (!this.#ctl.undo(id)) return false;
		if (this.reviewing !== null) this.reviewing = id;
		return true;
	}

	/** Opens the Review sheet at `id`, by default the oldest undecided approval. */
	review(id?: string): void {
		const target = id === undefined ? this.undecided[0] : this.undecided.find((a) => a.id === id);
		if (target) this.reviewing = target.id;
	}

	closeReview(): void {
		this.reviewing = null;
	}

	/** Toasts are the page's job: it listens here. Returns the unsubscribe function. */
	onEvent(cb: (e: ApprovalEvent) => void): () => void {
		this.#listeners.add(cb);
		return () => this.#listeners.delete(cb);
	}

	/** Reads status and snapshot again (the card's Retry button). */
	retry(): void {
		if (!this.#unsubscribe) return;
		this.#pause();
		this.#resume();
	}

	/** Subscribes while the deck is on screen; a decision still in its undo window is sent when it goes away. */
	start(): () => void {
		if (!hasBackend()) return () => {};
		const flush = () => this.#ctl.flush();
		const offVisibility = onDeckVisibility((visible) => {
			if (visible) this.#resume();
			else {
				flush();
				this.#pause();
			}
		});
		const offQuit = on('deck://quitting', flush);
		window.addEventListener('pagehide', flush);
		if (isDeckVisible()) this.#resume();
		return () => {
			flush();
			offVisibility();
			void offQuit.then((off) => off());
			window.removeEventListener('pagehide', flush);
			this.#pause();
		};
	}

	#resume() {
		if (this.#unsubscribe) return;
		let live = true;
		// A push that arrives while the first read is under way is newer than its answer.
		let statusPushed = false;
		let snapshotPushed = false;
		const offs = [
			on('companion://status', (s) => {
				statusPushed = true;
				if (live) this.#setStatus(s);
			}),
			on('companion://snapshot', (s) => {
				snapshotPushed = true;
				if (live) this.#setSnapshot(s);
			})
		];
		for (const off of offs) off.catch(() => {});
		this.#unsubscribe = () => {
			live = false;
			for (const off of offs) void off.then((f) => f()).catch(() => {});
		};
		this.#ctl.resync();
		companionStatus()
			.then((s) => live && !statusPushed && this.#setStatus(s))
			.catch(() => {
				if (live && !this.status) this.unreachable = true;
			});
		companionSnapshot()
			.then((s) => live && !snapshotPushed && this.#setSnapshot(s))
			.catch(() => {});
	}

	#pause() {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
	}

	#setStatus(status: CompanionStatus) {
		this.status = status;
		this.unreachable = false;
		this.#ctl.setConnected(isConnected(status));
	}

	#setSnapshot(snapshot: CompanionSnapshot) {
		this.snapshot = snapshot;
		this.#ctl.setApprovals(Array.isArray(snapshot.approvals) ? snapshot.approvals : []);
	}

	#sync() {
		this.open = this.#ctl.open;
		this.#phases = new Map(this.#ctl.open.flatMap((a) => (this.#ctl.phase(a.id) ? [[a.id, this.#ctl.phase(a.id)!] as const] : [])));
	}
}

/** The deck's instance. */
export const approvals = new ApprovalStore();
