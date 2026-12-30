# Kotilo Deck — Approvals, attention and reading scale handoff

Task brief for Claude Code. Save as `docs/design/APPROVALS-AND-SCALE.md`, next to `UI-REFRESH.md`.
Written against v1.4.2 (`1efa1ca`). If the repo has moved on, map the paths below to their current
equivalents before starting.

There are no pixel reference files for this task. The layouts in §4 and the size table in §5 are the
reference. The external "Hybrid" mockup package is a source of ideas only: its screens are fixed
1920×1080 pages that do not sit on the 8×4 grid, so do not copy their layouts, fonts, wallpaper or
colours. Only the anatomy of its approval card (label, summary, command block, two buttons) is reused
here.

**Revision 2026-12-30** (checked against the code at `1efa1ca`; the user's decisions are included). Changes
from the original brief: waiting stays red (DECISIONS 107); tap guard when the approval under a button
changes (§4.3); undo works inside the Review sheet, which closes when the deck goes idle (§4.4); real
failure cases (§4.3); one definition of the pending count (§4.1, §6.2); reading size limited by the
effective viewport and native zoom only (§7.1); separate protocol struct for the pomodoro (§8.1); theme
chip stays in the bar on LAN tablets (§6.1); PR order in three phases (§10).

## 0. How to work

- Read `CLAUDE.md`, `SPEC.md`, `docs/design/DESIGN.md` and `protocol.md` first. All existing rules still
  apply: colours only via `var(--k-*)`, no hex under `src/widgets/**` (`pnpm lint:hex`), mono for
  numbers, `prefers-reduced-motion`, conventional commits, **one widget per PR**, `CHANGELOG.md` under
  `[Unreleased]`, defaults logged in `DECISIONS.md`, English and Turkish strings for every new label.
- Work in the order of §10. Each step must leave `pnpm lint`, `pnpm test` and
  `cargo fmt --check && cargo clippy -- -D warnings && cargo test` green.
- **No protocol change.** `protocol.md` v1 stays as it is: `approval.respond` still carries only `id`
  and `decision`. Everything here is Deck-side. Never invent fields the desktop does not send (risk
  level, diff, file count, model).
- Every change must still render at **1024×600** and in **portrait (4×8)**. Type and spacing floors are
  today's values, so small layouts keep their density. The safety rules in §4 are the exception: they
  apply at every size, even where they cost a row.
- The `architect` agent confirms the new shared module in §4.1 before implementation. The `reviewer`
  agent checks each PR against §9.
- After each PR run `pnpm screenshots` and look at the Agents and Full presets at 1920×1080, 1024×600
  and portrait.

## 1. Why

1. **Approving is the riskiest tap on the deck and the least protected.** In
   `src/widgets/agents/Widget.svelte` a tap on Approve sends at once, with no undo. The command
   (`Approval.detail`) is only in a `title` tooltip, which a touch screen never shows. The summary is
   one ellipsised line. Buttons are 36 px and, under 250 px card width, icon-only with a 6 px gap.
   A 2×2 card shows one approval and "+N more waiting" with no way to open the rest. A failed send is
   11 px header text for 4 s.
2. **The deck is silent on other workspaces.** The top bar shows a connection dot and a theme chip, but
   no pending count. The only signal is the OS notification. No auto-switch trigger reacts to a
   pending approval.
3. **Text does not grow with the card or the screen.** Agents and Todo use fixed 11–13 px text at every
   size; at 1920×1080 the 4×2 Agents card (about 927×486 px) is mostly empty. Grid density changes the
   cell count, not the type, and there is no reading-size setting. On a 7" 1024×600 panel 11 px is
   about 1.6 mm, which fails DESIGN §1.1 "readable at arm's length".
4. **Timer and tasks do not know each other.** The pomodoro has no task, and a todo's text cannot be
   changed after it is added (the backend already accepts `text` in `TodoPatch`; only the UI is missing).

## 2. Scope

| # | Work item | Section |
|---|---|---|
| 1 | Agents widget: visible detail, Review sheet, undo window, larger targets, scaled type | §4, §5 |
| 2 | Top bar: pending-approvals chip, pill dot, theme chip moves to edit mode; "approval waiting" auto-switch rule | §6 |
| 3 | Reading size per display; Todo type scale | §7 |
| 4 | Pomodoro "working on" task; edit a todo's text | §8 |

Not a restyle: flat and glass looks, themes, fonts and the grid stay as they are.

## 3. DESIGN.md amendments (do this first, in a docs-only PR)

- **§1.3 Touch and glance** — replace "approve agent" in the one-tap list. New wording: "An approval is
  decided in one tap only where its full summary and full detail are on screen; everywhere else the
  one-tap action is **Review**. A decision can be undone for 4 s, unless something in §4.3's "Sent when"
  list sends it earlier."
- **§3 typography** — add the rows of §5 and §7.2 to the container-scale table.
- **§4.2 top bar** — right zone becomes: approvals chip (only while approvals are pending) · companion
  status · Settings · Edit. The theme chip moves to the edit-mode bar, after the density chip; on a
  LAN tablet it stays in the normal bar.
- **§5.8 Pomodoro, §5.9 Todo, §5.10 Agent Status** — replace with the content of §8.1, §8.2 and §4.
- **§5.10 colour** — unchanged: a waiting agent and a pending approval stay `--k-danger` (text tint,
  dots, card border). This is the user's choice (DECISIONS 107). The top-bar chip and the pill dot use
  the same colour. A failed send is told apart by an alert icon and its text, not by colour.
- **§8 states** — add "Decision pending (undo window)" and "Send failed" from §4.3.
- **§10 files** — list this file.

## 4. Agents widget — `src/widgets/agents/`

### 4.1 One shared approvals store

Today each widget instance subscribes to `companion://snapshot` on its own and keeps its own `hidden`
set; the top bar (`CompanionWatch` in `src/lib/ui/companion.svelte.ts`) only knows the connection
status. The chip in §6, the sheet in §4.4 and every Agents instance must agree, so move this state to
one place.

- New module `src/lib/companion/` (**default**; `architect` may place it elsewhere): a singleton
  that holds the snapshot subscription (started once, paused while the deck is hidden, re-read on
  show, as the widget does today), the list of pending approvals, the decision in its undo window
  (§4.3), the last send error, and `reviewing` (the approval id the sheet is showing, or null).
- Widgets stay context-free (props only, no `getDeck()`): they import the store module directly.
- **One pending count for the chip, the pill dot and auto-switch:** every approval in the snapshot,
  including one in its undo window or being sent. It drops only once the decision is sent or the
  approval leaves the snapshot, so Undo never makes the count go 0 → 1.
- A decision we sent also makes the backend drop the approval from its snapshot at once
  (`Server::respond`). That is our own answer, never "Already answered elsewhere".
- Keep the existing rules from `logic.ts`: sort by `requestedAt`, `settleHidden`, and protocol.md's
  "a resolved id is never pending again for 10 s".
- The state machine is pure and unit-tested (`idle → undo window → sending → sent | failed`,
  plus `undone` and `cancelled`).

### 4.2 Two forms of an approval

**Full form** — used only where everything below fits without clamping:

```
APPROVAL REQUIRED                                 3 min ago
Run the test suite in harbor-api
harbor-api · Reviewer
┌──────────────────────────────────────────────────────────┐
│ pnpm test --run                                          │
└──────────────────────────────────────────────────────────┘
[ Deny ]                                        [ Approve ]
```

- Tiny label in the danger tint (as today's waiting text), age in mono on the right ("just now" under a minute).
- Summary: wraps, up to 2 lines, never ellipsised in this form.
- Who: `repo · agent`, muted.
- Detail block: `--k-font-mono` on `--k-inset`, radius 12, padding 12 14, `white-space: pre-wrap`,
  `overflow-wrap: anywhere`, line breaks kept, up to 4 lines. Rendered as text, never as HTML.
  `detail` null → the block shows the muted note "No command details were sent".
- Buttons: Deny (ghost) at the left edge, Approve (filled, today's success mix) at the right edge,
  at least 16 px apart, each at least 120 px wide, always with a text label (no icon-only state).
  Approve is never focused by default.
- If the summary needs more than 2 lines or the detail more than 4, the form is not "full": use the
  compact form. Decide this in one measured place (a `fitsFull` flag from a `ResizeObserver`), not per
  size in CSS.

**Compact form** — everywhere else:

```
harbor-api · Reviewer                              [ Review ]
Run the test suite in harbor-ap…  +2
```

- Who 12/500, summary one line in the danger tint, `+N` in mono when more are waiting.
- One button, **Review**, with a text label at every width. It opens the sheet (§4.4).
- No Approve or Deny here.

| Size | 1024×600 (card ≈) | 1920×1080 (card ≈) |
|---|---|---|
| 2×1 | 231×115: header + compact form | 455×235: header + agent rows that fit + compact form |
| 2×2 | 231×246: header + compact form + agent list | 455×486: header + full form (if it fits) + agent list |
| 4×2 | 479×246: approval across the full width, agent list under it (a side pane is only ≈ 210 px); compact, there is no height for the full form | 927×486: roomy layout below |

**4×2 roomy layout** (container width ≥ 700 px), padding 22 28:

```
● 2 agents running                         1 waiting · $2.37 today
┌─ full form (58 %) ───────────────┐  ┌─ agents (42 %) ──────────┐
│ APPROVAL REQUIRED      3 min ago │  │ ● harbor-api · Reviewer  │
│ Run the test suite in harbor-api │  │   Waiting approval  3 min│
│ harbor-api · Reviewer            │  │ ● kotilo-deck · Builder  │
│ [ pnpm test --run             ]  │  │   Writing the…     12 min│
│ [ Deny ]             [ Approve ] │  │                          │
│ +2 more waiting  ›               │  │                          │
└──────────────────────────────────┘  └──────────────────────────┘
TODAY  184.3K tokens                                $2.37 / $10.00
▓▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░
```

- No approval pending: the agent list takes the full width with two-line rows (name over task), and
  "No approvals pending" moves to the header meta. Do not leave an empty pane.
- "+N more waiting" becomes a button (44 px hit area) that opens the sheet at the second approval.
- Agent rows that do not fit stay as "+N more" text (cards never scroll).

### 4.3 Undo window and errors

- A decision (Approve or Deny, from a card or the sheet) is **not sent at once**. It enters a 4 s undo
  window (`APPROVAL_UNDO_MS = 4000`, logged in `DECISIONS.md`).
- During the window the shell shows the existing toast with an Undo action
  (`ui.say(text, 'info', 4000, { label, undo: true, run })`, so `Ctrl+Z` works too): "Approving: Run
  the test suite in harbor-api · Undo" / "Denying: …". The approval's card shows a muted "Approving…" or
  "Denying…" row in place of its buttons.
- The shell (`src/routes/+page.svelte`) owns the toast by watching the store; widgets do not call `ui`.
- **Sent when:** the window ends; the deck is hidden; `deck://quitting`; the page unloads; the user
  decides another approval (the first is sent, the second starts its own window).
- The flush on quit or page unload is best effort: if the page dies first, nothing is sent and the
  approval stays pending on the desktop.
- **Tap guard:** whenever the approval under Approve / Deny changes (next one in the sheet, next one in a
  card), both buttons ignore input for `APPROVAL_GUARD_MS = 500`. Without it a double tap would approve
  the next request and, by flushing, also take away the Undo of the first.
- **Cancelled, nothing sent, when:** Undo; the approval leaves the snapshot or
  `agent.approval.resolved` arrives (toast "Already answered elsewhere"); the companion disconnects
  (warning toast "Not sent: Kotilo desktop disconnected"). The backend clears its snapshot on
  disconnect, so the card shows the disconnected state; the approval returns with the next snapshot.
- If another toast replaces the undo toast, the decision still sends at the end of the window.
- **Send failed:** on the host the only error is "not connected", handled as a disconnect above. If the
  approval is still in the snapshot (mostly a LAN tablet with a network error), its buttons return with
  a persistent row, alert icon + "Couldn't send. Try again", until the user decides again or that
  approval leaves the snapshot; other snapshot updates keep it. Remove the 4 s header text.
- Nothing is retried automatically. The Deck never runs the command itself.
- Edit mode disables every button here, as today.

### 4.4 Review sheet — `src/lib/ui/ApprovalSheet.svelte`

Mounted once in `+page.svelte`; opened by `store.review(id?)` from a compact form, the "+N more"
button or the top-bar chip. Same pattern as `ProcessSheet.svelte` and `MixerSheet.svelte`: native
`<dialog>` with `showModal()`, Esc and backdrop tap close, focus returns to the opener.

- Panel: `min(560px, 100vw - 32px)` wide, `max-height: 100vh - 32px`, so it fits 1024×600 and portrait.
- Header: "Approval 1 of 3", previous / next buttons (44 px) when more than one, close.
- Body: who, age, the **full** summary (wrapping, no clamp), the detail block (§4.2) with its own
  vertical scroll when long.
- Footer: Deny left, Approve right, 56 px tall (floor 48), at least 24 px apart. Initial focus is the
  heading; Enter does nothing until a button has focus.
- After a decision: move to the next pending approval (tap guard, §4.3), or close when none is left.
- **Undo inside the sheet:** a modal dialog makes everything outside it inert, whatever its z-index, so
  the shell toast can't be tapped while the sheet is open. The sheet renders the current `ui.notice`
  itself, above its footer, and handles `Ctrl+Z` (the page skips shortcuts while a dialog is open).
  When the sheet closes, the shell toast shows the rest of the same window.
- **Idle:** the sheet closes when the deck goes idle (`ambient.idle`) or an `idle://state` level arrives.
  Otherwise it would stay above the wake layer and the tap that wakes the deck could hit Approve.
- The approval shown is resolved elsewhere while open → replace the body with "Already answered
  elsewhere" and a Close button; never show a different approval under the user's finger.
- Works on a LAN tablet (`companion_respond` is already LAN-allowed). No new backend command.
- While the sheet is open, workspace auto-switch is held: `AutoSwitcher`'s `held` in
  `+page.svelte` is `ui.editing || approvals.reviewing !== null`, and
  `switcher.resume()` runs when the hold ends, as leaving edit mode does today.

### 4.5 Demo data and tests

- `src/lib/ipc/demo.ts`: keep `approval-1`; add one approval with a three-line `detail` and one with
  `detail: null`, reachable with a query flag so the default screenshots stay stable (log the flag in
  `DECISIONS.md`). Demo decisions must go through the same undo window.
- Unit tests: the state machine of §4.1 and every rule in §4.3 (send on hide, second decision flushes
  the first, cancel on resolve, cancel on disconnect, failed send, tap guard, own answer vs. answered
  elsewhere), `fitsFull` choice, queue order.

## 5. Agents type and target scale

Same pattern as the rest of the app: `font-size: max(<floor>, min(<cap>, <N>cqw, …))` on the card's
`container-type: size`. Floors are today's values.

| Element | Floor (1024×600) | Cap (1920×1080) |
|---|---|---|
| Header title / meta | 13 / 11 | 18 / 14 |
| Agent row height | 28 | 44 |
| Agent name / status / time | 12 / 11 / 11 | 17 / 15 / 14 |
| Approval summary, full form | 13 | 26 (4×2), 20 (2×2) |
| Approval who | 11 | 14 |
| Approval detail (mono) | 11 | 16 |
| Compact form who / summary | 12 / 11 | 16 / 14 |
| Approve, Deny, Review height | 44 | 56 |
| Usage row text / track height | 12 / 6 | 16 / 10 |

No control in this widget is under 44 px at any size.

## 6. Top bar and auto-switch

### 6.1 Top bar — `src/lib/ui/TopBar.svelte`, `WorkspaceSwitcher.svelte`, `ThemePicker.svelte`

- **Approvals chip:** shown only while the companion is connected and at least one approval is
  pending. A 44 px pill at the start of the right zone: danger dot, count in mono, label "waiting"
  ("1 waiting", "3 waiting"; Turkish "1 bekliyor"). Danger-tinted border and text, on the existing
  `.k-bar-pill` class so it works in glass. Tap opens the Review sheet at the oldest approval.
  `aria-live="polite"` on the count; no blinking or pulsing.
- Under 1100 px bar width the companion label collapses to its dot (tooltip and `aria-label` stay);
  the chip never collapses.
- **Workspace pill dot:** a workspace that contains an Agents widget shows a 6 px danger dot on its
  pill while approvals are pending and it is not the active workspace.
- **Theme chip:** remove it from the normal bar; show it in the edit-mode bar after the density chip.
  On a LAN tablet it stays in the normal bar: a layout reflowed for the device's orientation can't enter
  edit mode, and Settings live on the host, so there would be no other way to it.
  `ThemePicker` itself (scope: all workspaces / only this one) is unchanged, and Settings ▸ Themes
  still works. `scripts/promo.mjs` records a theme change and an agent approval: update both scenes
  (theme from edit mode; approval through the full form and its undo toast).
- LAN tablets show the chip and the dot too.

### 6.2 Auto-switch rule "An approval is waiting"

- New trigger `{ type: 'approval-pending'; restore: boolean }` in `AutoSwitchTrigger`
  (`src/lib/ipc/index.ts`) and `ApprovalPending { restore }` in `src-tauri/src/settings.rs`.
  Add a test that a settings file without such a rule, and one with it, both load.
- `src/lib/workspace/autoswitch.ts`: fires when the pending count goes from 0 to at least 1. Does
  nothing when the active workspace already contains an Agents widget. With `restore`, returns to the
  remembered workspace when the count is back to 0 and the rule's target is still shown (a manual
  switch wins, as with idle). Deferred while held (edit mode, Review sheet). While idle-switched it
  follows the existing redirect into `returnTo`.
- The count is the one of §4.1 (undo window included). After a disconnect the last count is kept for
  10 s, so a reconnect does not switch back and forth; the first snapshot after start only seeds it.
- The desktop can already send `workspace.switch` (opt-in, off by default). Both may be on; the switch
  is a no-op when the target is already shown.
- `+page.svelte` feeds the count from the store. `AutoSwitchRules.svelte` offers the trigger with a
  "Return when nothing is waiting" switch. The existing switch toast ("Switched to Agents (rule)") stays.
- Off by default: no rule is created for existing or new users.

## 7. Reading size and Todo scale

### 7.1 Reading size per display

- Setting `uiScale: Record<string, number>` in `DeckSettings`, keyed by monitor name like
  `activeWorkspace`; missing key = 1. Serde default `{}`; test that an older settings file loads.
- Settings ▸ Display & monitor, under the monitor list: "Reading size" segmented control for the
  selected monitor: Compact 90 % · Default 100 % · Comfortable 115 % · Large 130 % · Glance 150 %.
  Applies live; helper text "Makes text and controls larger. The grid stays the same."
- Mechanism: native webview zoom on the host (Tauri `set_zoom`; wry implements it on WebView2 and
  WebKitGTK), applied from Rust to the deck window only. The CSS viewport then shrinks, so the existing
  container queries, the `--k-fs-*` clamps and the 1024×600 layouts do the work: 1920×1080 at 150 %
  behaves like 1280×720. No CSS `zoom`: it does not change viewport units, media queries or
  `innerWidth`. Verify and log in `DECISIONS.md`:
  - **Limit:** a step is offered only while the effective viewport stays at least 1024×600 (600×1024 in
    portrait), so a 1024×600 panel stays at 100 %; larger steps are shown disabled with "Too large for
    this screen". The first value, 880×520, clipped the
    2×1 cards (checked 2026-12-30). A stored step that is too large
    for the current screen is applied as the largest allowed one.
  - Grid drag, resize and trash maths in `DeckGrid.svelte` (`getBoundingClientRect` vs pointer
    coordinates) at 130 % and 150 %.
  - `WorkspaceStore`'s `viewport()` and `nextDensity()` see the zoomed viewport; portrait detection
    still holds.
  - The settings window is not scaled.
  - Re-applied on `monitor://changed` and when the deck moves to another monitor.
- LAN tablets keep 100 % in this task (backlog: a per-device control).

### 7.2 Todo type scale — `src/widgets/todo/`

| Element | Floor (1024×600) | Cap (1920×1080) |
|---|---|---|
| Header title / meta | 13 / 11 | 18 / 14 |
| Row height | 36 | 48 |
| Row text | 13 | 17 |
| Due time (mono) | 11 | 14 |
| Checkbox | 18 | 22 |
| Quick-add input height / text | 40 / 13 | 52 / 16 |
| Group header (4×4) | 11 | 13 |

Row count per size follows the row height (the 4×2 two-column layout stays). No layout change at the
floor. Pomodoro already scales its ring and controls with the card; leave it, apart from §8.1.

## 8. Timer and tasks

### 8.1 Pomodoro "working on" — `src/widgets/pomodoro/`, `src-tauri/src/widgets/pomodoro.rs`

- Backend: the shared timer gets `task_id: Option<i64>` (a todo id). `PomodoroState` gains
  `taskId: number | null`. New command `pomodoro_set_task(id | null)`, which emits `pomodoro://state`.
  Persist it with the timer (additive migration; an older database loads as null, with a test). Add
  the command to the LAN allowlist next to the other `pomodoro_*` commands, and to the demo backend.
- The link is only a pointer. The widget resolves it against the todo list (`todoList`, the todo
  "changed" event). A todo that is done or deleted clears the link (the backend does it, so it also works without a widget); the
  timer keeps running. The link survives phase changes and ends on Reset.
- Not sent to the desktop: `pomodoro.state` in `protocol.md` is unchanged. Today one Rust struct
  (`PomodoroState`, re-exported by `companion/codec.rs`) is both the app state and the protocol payload,
  so split it: the codec keeps the current fields, the app state adds `taskId`. A test asserts that the
  encoded message has no `taskId`.
- UI:
  - **4×2:** beside the ring, above the daily stats: tiny label "WORKING ON", task text up to 2 lines
    (floor 15, cap 26, weight 600). No task: a ghost chip "Pick a task" (44 px).
  - **2×2:** one line under the header, ellipsised (floor 12, cap 16); the chip when empty and the card
    is tall enough, otherwise nothing.
  - **2×1:** the phase line shows the task text instead of "Focus · 2 / 4" when a task is set.
  - Tapping the task text or the chip opens a **task picker**: an in-card layer built like
    `DuePanel.svelte` (not a modal): open todos in list order, rows 44 px, "No task" at the top,
    Cancel. Choosing a row sets the task and closes; it does not start the timer.
- Todo side: the linked task's row shows a small accent "target" icon before the due time. In the
  swipe-revealed area (2×2, 4×2) and always in 4×4, add a 36 px "Focus on this" button that sets the
  task (and does not start the timer).

### 8.2 Edit a todo's text — `src/widgets/todo/`

- The row text stays a `<label>` for the checkbox (tapping it still toggles done).
- The due panel becomes the **edit panel** in edit mode: title "Edit task", a text field (same length
  limit as quick add, Enter saves) above the existing date-time field and shortcuts. Add mode is
  unchanged.
- Entry points: the due chip (as today) and, in the revealed area and 4×4, an **Edit** pencil button
  shown for every open item (it replaces the calendar button that only appears on items without a
  due). Accessible name "Edit {text}".
- Save sends one `todoUpdate(id, { text, due, remindAt })`. Editing the text does not re-run the
  quick-add parser. Empty text is rejected inline, not saved.

## 9. Acceptance checklist

- [ ] `pnpm lint`, `pnpm test`, `cargo fmt --check && cargo clippy -- -D warnings && cargo test` pass.
- [ ] No Approve or Deny button exists anywhere the summary or detail is clamped; those places show
      Review only.
- [ ] No decision reaches `companion_respond` before the undo window ends, except on the flush cases
      of §4.3; Undo and `Ctrl+Z` cancel it. Covered by unit tests.
- [ ] An approval answered on the desktop while a card or the sheet shows it disappears without a
      second approval sliding under the same button position within 300 ms.
- [ ] A double tap on Approve, in the sheet or a card, decides one approval only, and its Undo still works.
- [ ] With the sheet open: Undo can be tapped, `Ctrl+Z` works, and after going idle the waking tap
      decides nothing.
- [ ] `detail` with line breaks, a 300-character single line, an emoji and `detail: null` all render
      without overflow in the full form and the sheet. `detail` is never interpreted as HTML.
- [ ] Every control in the Agents widget, the sheet and the top-bar chip is at least 44 px at
      1024×600, with at least 16 px between Deny and Approve.
- [ ] 0, 1, 5 and 20 agents; 0, 1 and 6 approvals: no clipped text at any `manifest.sizes`, at
      1920×1080, 1024×600 and portrait.
- [ ] Pending approval on another workspace: chip and pill dot show; the chip opens the sheet; with
      the new rule enabled the deck switches and, with restore, returns.
- [ ] Waiting is `--k-danger` in the card, chip and pill dot. A failed send has an icon and text. Contrast
      ≥ 4.5:1 for the tinted text in Mocha and Latte, flat and glass (over the bundled wallpapers).
- [ ] Reading size: every allowed step applies live per monitor, persists, and survives a monitor reconnect; drag,
      resize and trash work at 150 %; 1024×600 offers at most 100 %; an older settings file loads.
- [ ] Pomodoro task: set, shown at all three sizes, cleared by completing or deleting the todo,
      survives a restart; works from a LAN tablet.
- [ ] Todo text edit saves, rejects empty text, and keeps due and reminder.
- [ ] Reduced motion respected for the undo toast, the sheet and the picker.
- [ ] `DESIGN.md`, `CHANGELOG.md`, `DECISIONS.md` updated; `src/i18n/en.json` and `tr.json` complete
      (the i18n test passes).

## 10. Suggested PR order

**Phase 1: approval safety (release gate)**

1. `docs`: DESIGN.md amendments + this file (§3).
2. `feat(companion)`: shared approvals store, undo window, shell toast, tests; the Agents widget reads
   from it with no visual change yet (§4.1, §4.3).
3. `feat(agents)`: full and compact forms, Review sheet, type scale, demo data (§4.2, §4.4, §4.5, §5).
   The agent approval scene of `scripts/promo.mjs` is updated here.

**Phase 2: visibility and tasks**

4. `feat(ui)`: approvals chip, pill dot, theme chip to edit mode (§6.1).
5. `feat(todo)`: type scale and text edit (§7.2, §8.2).

**Phase 3: new features**

6. `feat(workspace)`: "approval waiting" auto-switch rule (§6.2).
7. `feat(settings)`: reading size per display (§7.1).
8. `feat(pomodoro)`: working-on task, picker, todo "Focus on this" (§8.1).
9. `docs`: regenerate screenshots; README: sixteen widgets, not ten (add Microphone, Countdown,
   Shortcuts, Note, Habits, Video), new shortcuts table rows if any.

## 11. Not in this task (backlog)

- Add widget on a full grid: every preset fills all 32 cells, so the first tap answers "No free
  space". Offer "Replace a widget…" or a smaller size instead of only a toast; leave two cells free in
  one preset.
- Presets that show Microphone, Countdown, Shortcuts, Note, Habits and Video (for example a Meeting
  preset from Calendar, Microphone, Volume and Note; no join-meeting or mic-test features).
- Edit mode: explicit size chips on the selected card instead of only cycling by the corner; a
  widget's settings reachable without entering edit mode.
- Settings on the deck itself for touch-only setups (the 960×680 settings window does not fit 1024×600).
- Reading size on LAN tablets; a reading-size step in onboarding.
- Agents: per-agent cost, recent activity, risk levels, "open in terminal". All need protocol v2
  fields; design them with the desktop repo first.
- Focus history per task, and sending the task name in `pomodoro.state`.
- Swipe between workspaces that follows the finger.
- Notification centre, GitHub, Docker, service health, macro buttons (the last is a SPEC non-goal).

## 12. Assumptions to verify

This brief comes from reading the code and the generated screenshots, not from running the app.

- Card sizes in §4.2 are measured from `docs/screenshots` (8×4 grid, 16 px gaps).
- Webview zoom exists in wry 0.57.1 for WebView2 and WebKitGTK (read in its source, not tried).
- The 58 / 42 split, the 700 px breakpoint and the caps in §5 and §7.2 are starting values. Tune them
  so nothing clips, as UI-REFRESH did.
- 4 s is a starting value for the undo window; it adds 4 s to every approval by design.
