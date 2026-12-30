/**
 * Approval decisions with an undo window (docs/design/APPROVALS-AND-SCALE.md §4.1, §4.3). Pure logic: the
 * store injects sending and timers.
 *
 *   (no phase) ─decide→ undo ─4 s / flush→ sending ─ok→ sent ─gone from the snapshot→ (forgotten)
 *                        │                    └─error→ failed ─decide→ undo …
 *                        └─ undo() / answered elsewhere / disconnected → (no phase), nothing is sent
 *
 * At most one decision is in its undo window; deciding another approval sends the first. Several may be
 * `sending`. "Gone" or "disconnected" cancel only in the undo window: the backend drops an approval from its
 * snapshot as part of our own answer, before or after the call returns.
 */
import type { Approval, CompanionSnapshot, CompanionStatus } from '#lib/ipc/index.ts';

export type Decision = 'approve' | 'deny';

/** How long a decision can be undone before it is sent. */
export const APPROVAL_UNDO_MS = 4000;

/** Buttons ignore input for this long after the approval under them changed, so a double tap decides one. */
export const APPROVAL_GUARD_MS = 500;

export type Phase =
	| { kind: 'undo'; decision: Decision }
	| { kind: 'sending'; decision: Decision; gone: boolean }
	/** Delivered, waiting for a snapshot without it. */
	| { kind: 'sent' }
	| { kind: 'failed' };

export type ApprovalEvent =
	| { type: 'deciding'; approval: Approval; decision: Decision }
	/** The window ended; the decision is on its way and can't be undone any more. */
	| { type: 'sending'; approval: Approval }
	| { type: 'answered-elsewhere'; approval: Approval }
	| { type: 'disconnected'; approval: Approval }
	| { type: 'failed'; approval: Approval };

export interface ApprovalDeps {
	send(id: string, decision: Decision): Promise<void>;
	/** Runs `fn` after `ms`; returns the cancel function. */
	delay(fn: () => void, ms: number): () => void;
	/** Phases or the list changed. */
	changed(): void;
	event(e: ApprovalEvent): void;
}

/** Disconnected = companion off, server not listening, or no desktop client. */
export const isConnected = (status: CompanionStatus | null): boolean => !!status && status.enabled && status.listening && status.connected;

/** How long the last pending count is trusted after it became unknown (disconnect, reconnect). */
export const COUNT_GRACE_MS = 10_000;

/** "repo · agent" of the agent that asks, empty when the snapshot doesn't know it. */
export function approvalWho(approval: Approval, snapshot: CompanionSnapshot | null): string {
	const agent = Array.isArray(snapshot?.agents) ? snapshot.agents.find((a) => a.id === approval.agentId) : undefined;
	return agent ? [agent.repo, agent.name].filter(Boolean).join(' · ') : '';
}

export class ApprovalController {
	readonly #deps: ApprovalDeps;
	#list: Approval[] = [];
	#connected = false;
	#phases = new Map<string, Phase>();
	#window: { approval: Approval; decision: Decision; cancel: () => void } | null = null;

	constructor(deps: ApprovalDeps) {
		this.#deps = deps;
	}

	/** Everything not answered yet, oldest first; includes decisions in the undo window or being sent. */
	get open(): Approval[] {
		if (!this.#connected) return [];
		return this.#list.filter((a) => this.#phases.get(a.id)?.kind !== 'sent').sort((a, b) => a.requestedAt - b.requestedAt);
	}

	phase(id: string): Phase | null {
		return this.#phases.get(id) ?? null;
	}

	setConnected(connected: boolean): void {
		if (connected === this.#connected) return;
		this.#connected = connected;
		if (!connected) this.#cancelWindow('disconnected');
		this.#deps.changed();
	}

	/** The `approvals[]` of a snapshot: anything absent is no longer pending (protocol.md). */
	setApprovals(list: readonly Approval[]): void {
		this.#list = [...list];
		const live = new Set(list.map((a) => a.id));
		if (this.#window && !live.has(this.#window.approval.id)) this.#cancelWindow(this.#connected ? 'answered-elsewhere' : 'disconnected');
		for (const [id, phase] of this.#phases) {
			if (live.has(id)) continue;
			if (phase.kind === 'sending') phase.gone = true;
			else this.#phases.delete(id);
		}
		this.#deps.changed();
	}

	/** After a pause the next snapshot is the truth: an approval we answered but that is listed again is pending. */
	resync(): void {
		for (const [id, phase] of this.#phases) if (phase.kind === 'sent') this.#phases.delete(id);
	}

	/** Starts the undo window. False when the approval is not open or already has a decision under way. */
	decide(id: string, decision: Decision): boolean {
		const approval = this.#connected ? this.#list.find((a) => a.id === id) : undefined;
		const phase = this.#phases.get(id);
		if (!approval || (phase && phase.kind !== 'failed')) return false;
		this.flush();
		this.#phases.set(id, { kind: 'undo', decision });
		this.#window = { approval, decision, cancel: this.#deps.delay(() => this.flush(), APPROVAL_UNDO_MS) };
		this.#deps.changed();
		this.#deps.event({ type: 'deciding', approval, decision });
		return true;
	}

	/** Takes back the decision for `id`; false when it already left (so a late tap never hits another one). */
	undo(id: string): boolean {
		if (this.#window?.approval.id !== id) return false;
		this.#closeWindow();
		this.#phases.delete(id);
		this.#deps.changed();
		return true;
	}

	/** Sends the decision in the undo window now (window over, deck hidden, quitting, next decision). */
	flush(): void {
		const w = this.#window;
		if (!w) return;
		this.#closeWindow();
		const { approval, decision } = w;
		const phase: Phase = { kind: 'sending', decision, gone: false };
		this.#phases.set(approval.id, phase);
		this.#deps.changed();
		this.#deps.event({ type: 'sending', approval });
		this.#deps.send(approval.id, decision).then(
			() => {
				if (phase.gone) this.#phases.delete(approval.id);
				else this.#phases.set(approval.id, { kind: 'sent' });
				this.#deps.changed();
			},
			() => {
				if (phase.gone) this.#phases.delete(approval.id);
				else this.#phases.set(approval.id, { kind: 'failed' });
				this.#deps.changed();
				this.#deps.event({ type: 'failed', approval });
			}
		);
	}

	#closeWindow() {
		this.#window?.cancel();
		this.#window = null;
	}

	#cancelWindow(type: 'answered-elsewhere' | 'disconnected') {
		const w = this.#window;
		if (!w) return;
		this.#closeWindow();
		this.#phases.delete(w.approval.id);
		this.#deps.event({ type, approval: w.approval });
	}
}
