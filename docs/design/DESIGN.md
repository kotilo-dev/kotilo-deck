# Kotilo Deck — UI Design Handoff

> Companion to `kotilo-deck-spec.md`. This file is the visual/interaction contract for the `ui-widgets` agent.
> Reference mockups live in `reference/` (plain HTML, open in a browser). Theme JSONs in `themes/`.
> When this file and the product spec disagree on behaviour, the spec wins; on look, this file wins.

## 0. How to use with Claude Code

- Put this folder at `docs/design/` in the repo. Add to `CLAUDE.md`: *"Read `docs/design/DESIGN.md` before touching anything under `src/widgets/`, `src/lib/grid/` or `src/lib/theme/`."*
- `ui-widgets` agent: every widget PR must match the matching section in `## 5` for **each supported size**.
- `reviewer` agent: check PRs against `## 9` (checklist). Reject any hardcoded hex under `src/widgets/**`.
- `reference/*.html` are pixel references, not code to copy. They are 1280×720 (deck) and 960×680 (settings) static comps; the `deck-ops-*` refresh comps are 1920×1080.

---

## 1. Design principles

1. **Ambient first.** Readable at arm's length across a desk: big numerals, few words, high contrast. Nothing blinks.
2. **Theme is data.** Every colour is a `--k-*` token. A new theme JSON must make the whole deck look right without touching a widget.
3. **Touch and glance.** Hit targets ≥ 44×44 px. Primary action of a widget is one tap (pause pomodoro, play/pause). An approval is decided in one tap only where its full summary and full detail are on screen; everywhere else the one-tap action is **Review**. A decision can be undone for 4 s, unless something sends it earlier (§5.10).
4. **Quiet surfaces.** Flat cards with a 1 px border; no gradients, no glow, no drop shadows except the *lifted* card in edit mode. Three exceptions: (a) sparkline area fills at ≤ 22 % of the line colour; (b) the media card tint from artwork (§5.7, flat look only); (c) the glass look's 1 px inner top highlight (§4.5).
5. **Mono for numbers, sans for words.** Time, percentages, temperatures, sizes → `--k-font-mono`. Everything else → `--k-font-ui`.

---

## 2. Theme tokens → CSS variables

Theme JSON (`themes/<id>.json`, schema from spec §5.1) maps 1:1 to CSS custom properties on `:root`:

| JSON key | CSS var | Used for |
|---|---|---|
| `colors.bg` | `--k-bg` | deck background (solid mode) |
| `colors.bg-alt` | `--k-bg-alt` | top-bar pills, inputs, inner chips, sidebar |
| `colors.surface` | `--k-surface` | widget card (opaque) |
| *(derived)* | `--k-surface-a` | `rgba(surface, opacity.surface)` — **widget cards use this one** |
| `colors.text` | `--k-text` | primary text |
| `colors.text-muted` | `--k-text-muted` | labels, secondary text (must still pass 4.5:1 on surface) |
| `colors.border` | `--k-border` | card and control borders, ring track |
| `colors.accent` | `--k-accent` | active workspace pill, primary buttons, pomodoro ring, sliders, focus ring |
| `colors.accent-2` | `--k-accent-2` | media widget accent (artwork placeholder, play button, progress) |
| `colors.success` | `--k-success` | companion connected dot, Approve button, memory bar |
| `colors.warning` | `--k-warning` | threshold warnings, "stale" badge, due-soon times |
| `colors.danger` | `--k-danger` | trash zone, destructive confirms, agent waiting / approval-pending border (§5.10), microphone-muted border (§5.11) |
| `colors.info` | `--k-info` | memory/secondary meters |
| `radius` | `--k-radius` | card radius (default 16 px) |
| `font.ui` / `font.mono` | `--k-font-ui` / `--k-font-mono` | |
| *(app.css)* | `--k-spark-fill` | sparkline area fill strength: 16 %, 22 % in glass. Use `color-mix(in srgb, currentColor var(--k-spark-fill), transparent)` |
| *(runtime)* | `--k-dim` | 1.0 → 0.3 multiplier for night/idle dim (applied as `opacity` on the content layer) |
| *(derived)* | `--k-inset` | chips, tracks, bars and fields **inside** a card. Flat: `bg-alt`. Glass: `color-mix(in srgb, bg-alt 45%, transparent)` |
| *(derived)* | `--k-inset-deep` | stat tiles and dials inside a card. Flat: `bg`. Glass: same as `--k-inset` |
| *(derived)* | `--k-inset-ring` | optional 1 px ring on insets, drawn as `box-shadow: inset 0 0 0 1px var(--k-inset-ring)` so it never changes layout. Flat: `transparent`. Glass: `color-mix(in srgb, text 8%, transparent)` |
| *(derived)* | `--k-card-border` | card border. Flat: `var(--k-border)`. Glass: `color-mix(in srgb, var(--k-text) 18%, transparent)` |
| *(derived)* | `--k-scrim` | wallpaper overlay. Flat: `transparent`. Glass: `color-mix(in srgb, bg <scrim>%, transparent)` (§4.5) |

Rules:
- Widgets use **only** `var(--k-…)`. CI lint: regex `#[0-9a-fA-F]{3,8}` under `src/widgets/**` fails the build (allow-list: `transparent`, `currentColor`).
- Text on an **accent-filled** button uses the theme's `bg-alt` (dark themes) or `#fff` (light themes). Expose this as `--k-on-accent`, computed by the theme loader: if `variant == "dark"` → `bg-alt`, else `#ffffff`.
- Tinted states (warning card, selected calendar row) are `color-mix(in srgb, var(--k-warning) 18%, var(--k-surface))` — never a second hex.
- Derived variables (`--k-surface-a`, `--k-on-accent`, `--k-inset*`, `--k-card-border`, `--k-scrim`, glass `--k-text-muted`) are computed once in `src/lib/theme/loader.ts` (`themeToCssVars`) or `app.css`, never per widget.
- Inner tiles, chips and tracks use `--k-inset` / `--k-inset-deep`, not opaque `--k-bg` / `--k-bg-alt`: opaque boxes punch holes in the glass look. Dialogs and sheets stay opaque.

Bundled reference values are in `themes/catppuccin-mocha.json` and `themes/catppuccin-latte.json`. The `kotilo-theme` skill holds the rest.

---

## 3. Typography & spacing

Fonts: **Inter** (ui), **JetBrains Mono** (mono). Bundle them (no Google Fonts at runtime — the deck may be offline).

| Role | Font | Size / weight | Notes |
|---|---|---|---|
| Clock 4×2 | mono | 128 / 500, `letter-spacing: -0.04em`, `line-height: 1` | seconds: 40 / 400 muted |
| Hero number (weather, CPU, timer) | mono | 48 / 500 (2×2) · container-scaled in 2×1 and 4×2 tiles (table below) · 32 / 500 in settings | |
| Timer in ring | mono | 30 / 600 | |
| Widget title | ui | 13 / 600 → 14 at 1920×1080 | top-left of every card |
| Widget meta (right of title) | ui | 11 / 400 muted → 12 at 1920×1080 | "6 min ago", "2 left", "60 s" |
| Body row | ui | 13 / 400 → 15 at 1920×1080 | todo item, calendar title |
| Tiny label | ui | 11 / 400 muted, uppercase, `letter-spacing: .08em` | "BERLIN", "CPU" |
| Button label | ui | 12–13 / 600 | |
| Size chip | mono | 11 / 400 | "2×2" |

**Container-scaled type.** Every card root has `container-type: size`. Hero text follows the 4×2 clock pattern
`font-size: max(<floor>, min(<cap>, <N>cqw, calc(100cqh - <reserved>px)))`: the floor keeps the 1024×600 layout,
the cap is the size at 1920×1080. Tune `cqw` / reserved per widget so nothing clips at any supported size.
Mono hero numerals use `letter-spacing: -0.04em` and `line-height: 1`. Card title, meta and body rows use the shared
`--k-fs-title` / `--k-fs-meta` / `--k-fs-body` variables from `app.css` (viewport-clamped 13→14, 11→12, 13→15).
Text in a flex column that may get short is `flex-shrink: 0`; a sparkline or spacer gives up the height instead.
Reference implementation: System 4×2 (`src/widgets/system/Widget.svelte`, `.val-l`).

**Large-card fill rule.** The floors are the 1024×600 layout; the "cap" column is where the size stops growing at 1920×1080, but the real cap is roughly twice that so the same layout still fills a 4K deck (a 2×2 card there is ~740×980 px). Every 2×2 (and any size with free height) distributes its height instead of stacking at the top: rows and sections are `flex: 1` / grid `1fr`, charts, sparklines, buttons, the mute toggle, the clock face and hero numbers grow with `cqh` / `cqw`. Pattern: `max(<floor>, min(<4K cap>, <N>cqw, calc(100cqh - <reserved>px)))`; keep a floor on every element so nothing shrinks below its 1024×600 size. Never fix empty space with a fixed pixel height.

| Element | Floor (1024×600) | Cap (1920×1080) |
|---|---|---|
| Clock 2×1 time | 32 | 112, seconds at 0.3 em muted |
| Date 2×1 day number | 32 | 112 |
| Countdown 2×1 value | 32 | 96, units at 0.34 em muted |
| Countdown 2×2 tile number | 32 | 96 |
| Habits 2×1 count | 32 | 72, `/goal` at 0.6 em muted |
| Habits row name / next / count (2×2, 4×2) | 13 / 11 / 15 | 44 / 28 / 72, follows the row height |
| Weather 2×1 temperature | 32 | 84 |
| Weather 2×2 hero temperature | 48 | 128 (4K) |
| Volume 2×1 / 2×2 percent | 13 | 56 (2×1) / 112 (2×2), `%` at 0.36 em muted |
| System 2×1 value | 32 | 72 (4K: 144), unit at 0.35 em muted |
| System 2×1 value, two metrics | 24 | 96 |
| Microphone 2×1 percent | 16 | 40 (4K: 80), `%` at 0.5 em muted |
| System 4×2 tile value | 32 | 68 (4K: 136), `%` at 0.35 em muted |
| System 2×2 row value | 20 | 48 |
| Clock 2×2 digital time | 32 | 120 |
| Calendar next-event title | 15 | 24 |
| Calendar countdown chip | 14 | 22 |
| Media 4×2 title | 20 | 44, weight 600, `letter-spacing: -0.02em` |
| Agents header title / meta | 13 / 11 | 18 / 14 |
| Agents row height; name / status / time | 28; 12 / 11 / 11 | 44; 17 / 15 / 14 |
| Agents approval summary, full form | 13 | 26 (4×2), 20 (2×2) |
| Agents approval who / detail (mono) | 11 / 11 | 14 / 16 |
| Agents compact form who / summary | 12 / 11 | 16 / 14 |
| Agents Approve, Deny, Review height | 44 | 56 |
| Agents usage text / track height | 12 / 6 | 16 / 10 |
| Todo header title / meta | 13 / 11 | 18 / 14 |
| Todo row height; text / due time / checkbox | 36; 13 / 11 / 18 | 48; 17 / 14 / 22 |
| Todo quick-add height / text; group header (4×4) | 40 / 13; 11 | 52 / 16; 13 |
| Card title / meta | 13 / 11 | 14 / 12 |
| Body rows (calendar) | 13 | 15 |

Spacing scale: 4, 6, 8, 10, 12, 14, 16, 20, 24. Card padding: **18 px 20 px** (2×N cards), **22 px 28 px** (4×2 clock), **14 px 18 px** (1-row cards). Inner chips radius 10 px, buttons 12 px, pills 999 px.

---

## 4. Deck shell

### 4.1 Window
Fullscreen on the chosen monitor. Root is a column: **top bar 56 px** + **grid area** (`padding: 8px 24px 24px`, `gap: 16px`).

### 4.2 Top bar (56 px)
Three zones, `justify-content: space-between`:
- **Left (min 220 px):** Kotilo diamond mark (22 px, accent stroke, accent-2 cross) + "Kotilo Deck" 14/600.
- **Center:** workspace switcher — pill group on `--k-bg-alt`, 1 px border, radius 999, padding 4. Each pill 44 px tall (touch-target rule), padding 0 18, 13 px. Active: `--k-accent` fill, `--k-on-accent` text, 600. Inactive: transparent, muted, 500. Swipe/hotkey changes active pill with a 200 ms slide. A 6 px `--k-danger` dot marks an inactive workspace that has an Agent Status card while approvals are pending.
- **Right (min 220 px):** approvals chip, only while approvals are pending (44 px pill, `--k-danger` dot and border, "3 waiting", opens the Review sheet at the oldest; never blinks or collapses) · companion status (8 px dot: success = connected, border = not running; label 12 px muted, dot only under 1100 px) · on a LAN tablet the theme chip · **Settings** gear icon button 44×44 (same style as Edit; opens the Settings window; hidden on a LAN tablet, where Settings live on the host) · **Edit** icon button 44×44, 1 px border, radius 12.

In **edit mode** the top bar becomes: accent dot + "Editing *Focus*" + grid density chip (`8 × 4`) + theme chip (44 px tall, four 10×18 px swatches `--k-accent` / `--k-accent-2` / `--k-info` / `--k-warning`, then the name in mono 12, 1 px border, radius 8, e.g. `mocha`) | hint text | **Add widget** (secondary) + **Done** (primary). Bottom border 1 px.

### 4.3 Grid
`display:grid; grid-template-columns: repeat(cols, minmax(0,1fr)); grid-template-rows: repeat(rows, minmax(0,1fr)); gap:16px`. Each widget instance is placed with explicit `grid-column: x+1 / span w; grid-row: y+1 / span h` (never auto-placement). At 1280×720 with 8×4 a cell is ≈140×142 px; widgets must stay legible down to **1024×600** (cell ≈ 106×112) — hide the meta label and secondary rows first, never shrink the hero number below 32 px.

### 4.4 Widget card anatomy
```
┌ card: bg --k-surface-a · 1px --k-border · radius --k-radius · box-sizing border-box · min-height 0 ┐
│ header row: title 13/600 ─────────────────────────── meta 11 muted │
│ body (flex column, justify space-between)                          │
│ footer / actions (44px buttons)                                    │
└────────────────────────────────────────────────────────────────────┘
```
Cards never scroll; a size variant shows what fits. Attention border: `border-color: var(--k-warning)` when the widget needs the user (threshold breached, due reminder); Agent Status uses `--k-danger` for a pending approval (§5.10) and Microphone for "muted" (§5.11).

### 4.5 Look: flat or glass
`style: 'flat' | 'glass'` in the global and the workspace appearance (workspace wins; default `flat`), exposed as
`html[data-look='glass']` and styled from `app.css`. Glass is a preset over the existing background / surface
opacity / blur settings, not a new renderer. It needs a wallpaper or transparent background; with a solid background
the setting shows "Glass needs a wallpaper or transparent background". Reference: `reference/deck-ops-glass.html`.

| Part | Glass treatment |
|---|---|
| Wallpaper scrim | layer above the wallpaper (image or video), below content: `color-mix(in srgb, var(--k-bg) 34%, transparent)`; strength setting 0–60 %, default 34 |
| Card | `--k-surface-a`. Without a user opacity the default is `glassSurfaceOpacity(theme, scrim)`: the lowest value from 0.52 up at which text and muted text reach 4.5:1 over a pure white **and** a pure black wallpaper (Mocha 0.77, Latte 0.71 at scrim 34 %). Picking Glass while blur is off proposes 32 px |
| Card backdrop | `blur(Npx) saturate(150%)`; `--k-backdrop: none` when blur is 0 |
| Card border | `1px solid var(--k-card-border)` + `box-shadow: inset 0 1px 0 color-mix(in srgb, var(--k-text) 22%, transparent)` |
| Inner tiles, chips, tracks | `--k-inset` / `--k-inset-deep`, ring `--k-inset-ring` |
| Muted text | `--k-text-muted` = theme muted mixed 45 % with text (computed by the theme loader) |
| Top bar | brand, workspace switcher, approvals chip, companion status and Edit each become a glass pill (card background, border, backdrop) |
| Attention border, edit mode | unchanged |

Flat must stay pixel-identical to the pre-refresh look apart from the §5 widget changes. Contrast rules (§9) hold
against the worst case behind the card; the per-theme glass default above guarantees it for every bundled theme
(unit-tested), and a user-chosen opacity is the user's call.

---

## 5. Widgets — per-size specification

Sizes are `w×h` in cells. "Compact" = 1-row variants.

### 5.1 Clock — `2×1, 2×2, 4×2`
- **4×2:** time 128 mono + seconds 40 muted on one baseline. Bottom row: left = "Tuesday, 3 November" 18/600 over "Week 45 · Day 307 · Istanbul UTC+3" 13 muted; right = up to 3 extra time zones, each tiny-label city + mono 20 time, right-aligned, 20 px apart.
- **2×2:** header "City" + mono 12 time; analog face 150 px up to a 1024×600 card, then growing with the free height and width (`min(100cqh − reserved, 100cqw)`, ~600 px on a 4K deck) (face `--k-bg`, 2 px border, 4 quarter ticks 3 px, hour hand 5 px `--k-text`, minute hand 3 px `--k-accent`, 4 px accent hub); footer "Tue 3 Nov · W45" 12 muted. Digital option: 48 mono centered, growing to 120 on big cards.
- **2×1:** time container-scaled (§3) on one baseline with seconds 0.3 em muted (when enabled). Bottom row: left "Thursday, November 5" 16/600, right "Istanbul UTC+3" 13 muted. Below the container-query breakpoint: mono time left, date 12 muted right on one row (the 1024×600 layout). Breakpoint: content box ≥ 220×100 px (1280×720 and up); under 320 px wide the zone label is dropped so the date stays whole.
- **Flip face (4×2, 2×2; `face: flip`):** HH, MM and, with `seconds`, SS as flip cards, one card per two-digit group, 1.5 em wide × 1.3 em tall, mono 500 tabular digits in `--k-text` on `--k-inset-deep` (ring `--k-inset-ring`, radius 0.12 em), split by a 2 px hinge in `--k-border`; AM/PM is a 0.2 em uppercase `--k-text-muted` label bottom-right of the row when `hour12`. Replaces the 4×2 big time (row left-aligned in the space above the date row) and the 2×2 analog / digital block (row centred; the header meta shows the UTC offset). The row is container-scaled (§3): `max(28px, min(320px, (100cqw − pad) / row-width-em, (100cqh − reserved) / 1.3))`, so it fills a 4K card and degrades to the floor at 1024×600. Motion: on a real change the old top half folds down (`rotateX` 0 to −90°, 220 ms ease-in), then the new bottom half folds in (90° to 0, 220 ms ease-out); no animation on mount or when a setting changes, and none while idle. `prefers-reduced-motion`: the value swaps instantly. The row has one accessible name (`role="img"`, the spoken time), the cards are `aria-hidden`. 2×1 ignores the face; analog stays 2×2 only.

### 5.2 Date — `2×1`
- Top: day number container-scaled (§3); beside it weekday 24/600 over "November · Week 45 · Day 309" 15 muted ("Day N" only when `dayOfYear` is on).
- Bottom: week strip, 7 equal cells `M 2 … S 8`, mono 13; today a filled `--k-accent` pill with `--k-on-accent` text; past days muted. Week start follows the locale. Hidden when the card is short (then day number + weekday + ISO week, as before). Same breakpoint as Clock 2×1 (content ≥ 220×100). Week start: `Intl.Locale#getWeekInfo`, else a CLDR Sunday-region list (`weekStart` in `src/widgets/date/logic.ts`). Each strip cell has the long date as its accessible name; today has `aria-current="date"`.

### 5.3 Weather — `2×1, 2×2, 4×2`
- **2×2:** header city + "N min ago"; hero 48 mono `14°` (container-scaled up to 128 on a big card, §3; the icon, condition text and chips grow with it) with "Partly cloudy · H 16° L 9°" 13 muted; condition icon 56 px (stroke 1.6, sun in `--k-warning`, cloud in `--k-text-muted`); 3-day row: three chips on `--k-bg-alt`, radius 10, "Wed" 11 muted over mono 13 `16° 9°` (low muted).
- **2×1:** header city + "N min ago" (stale badge unchanged). Middle: temperature container-scaled (§3), condition 16/500 over mono 13 "H 19° · L 12°", icon 84 px. Bottom: the 3-day chips in one-line form (`Fri  16° 11°`) on `--k-inset`, hidden when the card is short. Short card: city + stale badge, condition 12 muted | hero + 36 px icon. Breakpoints (content box): large layout ≥ 220×100; chips ≥ 300×150 (1920×1080, portrait); under 300 px wide the icon is dropped so the condition stays whole (1280×720). Temperature and icon share one size (`--hero`).
- **Icons ≥ 56 px** use the filled variant: sun disc filled `--k-warning` with rays, cloud filled `--k-text` with a thin `--k-border` outline. Smaller icons keep the stroke style.
- **4×2:** 2×2 content + 6-hour strip (6 columns: hour, icon 20 px, temp).
- **Stale state:** badge "stale" 11/500, warning tint chip; subtitle "last update N min ago".

### 5.4 Calendar — `4×2, 4×4`
- Header "Up next" + "2 feeds · Tue 3 Nov".
- **Next event card:** accent-tinted (`color-mix` 14% accent on surface), 1 px accent border, 4 px feed-colour bar, title 15/600, "10:00 – 10:45 · Teams · Work" 12 muted, countdown chip mono 14/600 on `--k-surface` → "in 12 min" (switches to "now" at 0, danger text if overrunning).
- Following rows: 4 px feed bar · mono 12 time range (92 px col) · title 13 · feed name 11 muted. All-day shows "All day".
- 4×2 shows next + 3 rows; 4×4 next + 8 rows.
- **4×2 at large sizes:** next-event card padding 16 18, feed bar 5 px, title and countdown container-scaled (§3); in glass the countdown chip is filled `--k-accent` with `--k-on-accent` text, in flat it sits on `--k-inset`. Rows 38 px, feed bar in the feed's colour, mono time column, right column = feed name.
- **Day timeline** fills the remaining height (4×2) or sits above the rows (4×4); hidden by container query when the card is short (1024×600 keeps next + 3 rows):
  - Range from settings `timelineFrom` / `timelineTo` (default `09:00` / `18:00`), 15-minute columns.
  - Top lane 20 px: all-day events as a tinted bar with the title.
  - Main lane: one block per timed event by start/end, feed colour ~30 % with a 4 px solid left edge, title 12/500 ellipsised; blocks under 30 min have no label. Overlaps stack in up to two sub-lanes; more collapse into a `+N` block. Events crossing the range edges are clipped.
  - "Now": 2 px `--k-text` line with a small mono time label, hidden outside the range, moved by the shared minute tick.
  - Hour labels under the lane, mono 11 muted (hour number only, the locale's 12/24 h).
  - Layout maths in `src/widgets/calendar/timeline.ts` (tested); 4×2 hides the timeline below a 400 px card height.
  - Range settings use the manifest's `"format": "time"` string field, rendered as `<input type="time">`.

### 5.5 System — `2×1, 2×2, 4×2`
Six **metric slots** (`slot1`–`slot6`, each `cpu | memory | gpu | network | disk | battery | none`, defaults cpu / memory / gpu / none / none / none). A repeated pick shows once (first wins); `none` and metrics the platform can't report (GPU, network, disk or battery `null`) are hidden and the rest move up. Metric colours: CPU `--k-accent`, memory and disk `--k-info`, GPU and network `--k-accent-2`, battery `--k-success`; `--k-warning` in warn state.
- **2×1:** one visible metric: header + "60 s"; row of tiny label left and sub-label right (CPU peak, "11.2 of 32 GB", ↑ tx rate, "2 h 15 min left"); below it the value container-scaled (§3) beside a sparkline (CPU, GPU, network) or an 8 px bar (memory, disk, battery). Two or more visible metrics: the first two side by side in equal columns, each tiny label, value (24 px floor, §3) and a thin bar; no sparkline or sub-labels.
- **2×2:** header + "60 s"; one row per visible metric (up to 6), the rows **share the card height equally** (`flex: 1`). CPU row: label 12 muted / mono 20 value (both grow with the card), sparkline fills the row's free height (36 px minimum, 2 px line, 60 samples) with its area fill; every other metric: label/value row + 6 px bar (grows to 16 px) on `--k-inset` (fill in the metric colour, `--k-warning` in warn state). With more than three metrics the CPU row is a plain bar row, rows get tight gaps and the second line under the network bar is dropped, so six rows still fit a 1024×600 card. Network value `↓ 2.5 MB/s`, bar = current rx against the window peak, a 11 px muted `↑ 192 KB/s` line under it. Disk value `413 / 932 GB`, bar = used %. Battery bar = percent, a charging bolt glyph after the label.
- **2×2 sparkline** gets the area fill described under 4×2.
- **4×2:** header + CPU name; up to six stat tiles on `--k-inset` radius 14 (one per visible slot): one row of equal columns for 1–3 metrics, **three columns × two rows for 4–6** (`tileGrid` in `logic.ts`; the per-core strip is dropped and, on short cards, the sub-labels too): tiny label, value container-scaled (§3), sub-labels, and a sparkline in every tile (60 samples). Sparkline: 2.5 px line + area fill at 16 % of the line colour (22 % in glass), bleeding to the tile's left, right and bottom edges (`overflow: hidden`, no bottom padding). Warn tile: warning tint bg + warning border, text darkened for contrast.
  - CPU: `peak N% · 60 s` (max of the history window). Memory: "11.2 of 32 GB". GPU: model.
  - Network: value = rx rate with its unit at 0.35 em (`2.5 MB/s`, binary steps B/s, KB/s, MB/s, GB/s, locale decimal separator), sub-label `↑ tx rate`, sparkline of rx scaled to the window peak with a 1 KB/s floor (`normalizeRates`).
  - Disk: used %, sub-labels "413 / 932 GB" and `R 5.3 MB/s · W 1.1 MB/s` (compact `R 5.3M · W 1.1M` under 700 px card width), sparkline of read + write activity.
  - Battery: percent, a bolt glyph while charging, sub-labels "On battery" / "Charging" and, when discharging with an estimate, "2 h 15 min left"; sparkline of the percent.
- **Per-core strip** below the tiles only when CPU is among the visible slots and the tiles fit one row (otherwise the tiles use the full height): header row tiny label `CORES` + `busiest: core N · X%` mono 11 right; bars 64 px tall at 1080p (40 px floor), 8 px gap, 6 px radius, height proportional to load; colour below 25 % `--k-info`, 25 % to threshold `--k-accent`, at/above threshold `--k-warning`.
- **Warn rule** (from SysPulse): CPU, memory, GPU and disk % > `threshold` for 3 consecutive samples → tile/bar turns warning, header meta shows "N samples over X%". Clears after 3 samples under. Battery mirrors it: discharging and percent < `batteryLow` (default 20, 5–50) for 3 samples, meta "N samples under X%"; a charging sample counts as fine. Network never warns. Only visible slots raise the card's attention border.
- No slot left (all `none` or unavailable): "No metric selected" centred, muted.
- Tap anywhere → modal sheet with top-5 processes (name, CPU %, RAM).

### 5.6 Volume — `2×1, 2×2`
- **2×1:** speaker icon 20 + device name 14/600 | percent container-scaled (§3), `%` 0.36 em muted. Native `<input type=range>` (kept for keyboard and screen readers) styled as the shared `.k-range`. "Output device ▾" and "Mixer" buttons 44 px tall. Short cards (content < 108 px, 1024×600) draw them 28 px with a transparent 44 px hit area. The `%` follows the locale's position (`%42` in Turkish) and keeps a 10 px floor.
- **2×2:** speaker icon + device name, the percent as hero (13 px floor at 1024×600, 112 px cap, §3) on the right; the slider sits in a stage that takes the free height; below it a native `<select>` (44 px, up to 80 px on big cards) with the output devices, the selected one is the default device (shown only with setting `devicePicker` on and two or more devices); footer Mute and Mixer buttons (44 px, up to 80 px). The old radio list and its "More devices…" menu are gone: a select fits any card and leaves no empty space. 2×1 keeps the "Output device ▾" menu.
- Muted state: icon with slash, percent replaced by "Muted" muted.
- **Shared `.k-range`** (`app.css`, used by every slider including settings and the mixer sheet): 28 px tall, track 14 px fully rounded, filled part `--k-accent`, rest `--k-inset`, thumb 28 px `--k-text` circle with a 4 px `--k-bg` ring. Fill = inline `--p` kept by the `rangeFill` action (`#lib/ui/range.ts`); Firefox uses `::-moz-range-progress`.

### 5.7 Media — `4×1, 4×2`
- **4×1:** artwork 84 px radius 12 (fallback: `--k-accent-2` square with note icon in `--k-bg`); title 15/600 ellipsis + "Artist · Source" 12 muted; progress 4 px with mono 11 times; 3 buttons 44 px (prev borderless · play/pause round filled `--k-accent-2` · next borderless).
- **4×2:** card padding 26; artwork a square filling the card height, radius 18 (placeholder as 4×1). Text column: source tiny label, title container-scaled (§3), "Artist · Album" 19 px, spacer, progress row (8 px track on `--k-inset`, mono 14 times), controls centred under it. Play/pause is the only filled button: 84 px circle `--k-accent-2`, `--k-on-accent` icon. Prev/next 60 px, no border or background. Shuffle/repeat 52 px, no border, muted; active = 22 % `--k-accent-2` tint circle + `--k-accent-2` icon, `aria-pressed`. Every control has an `aria-label`.
- **Artwork tint (flat look only):** card background `color-mix(in srgb, var(--art) 30%, var(--k-surface-a))`, border `color-mix(in srgb, var(--art) 30%, var(--k-border))`, 200 ms transition. `--art` is the artwork's average/dominant colour, computed once per track, lightness-clamped for contrast, set as an inline custom property; no artwork → `--k-accent-2`. In glass the card stays neutral and the progress fill and play button use `--k-text`.
- Tint maths in `src/widgets/media/logic.ts` (`averageColor`, `tintColor`, tested over every bundled theme): saturation capped at 0.75, then pulled toward the surface until text keeps 4.5:1 and muted text 3:1 on the tinted card. Below 700 px card width or 300 px height (1024×600, 1280×720) 4×2 keeps the smaller scale: padding 18, artwork ≤ 30 % of the width, play 56 and other controls 44.
- No session → artwork placeholder + "Nothing playing" muted, buttons disabled (opacity .4).

### 5.8 Pomodoro — `2×1, 2×2, 4×2`
- **2×2:** header "Focus" / "Break" + mono "2 / 4" sessions; ring 136 px, larger on tall cards (track 10 px `--k-border`, progress 10 px `--k-accent` round caps, starts at 12 o'clock, `stroke-dashoffset` animates 1 s linear); center mono 30/600 remaining + "of 25:00" 11 muted; footer: pause/play 44 px filled accent + skip 44 px ghost (both grow to 72 px on big cards, the ring leaves them room; centre time up to 120). Break ring uses `--k-success`.
- **2×1:** mini ring 48 px left, time + phase middle, one 44 px button right.
- **4×2:** 2×2 | "Working on" (label 11, task 15 to 26/600, 2 lines) above the daily stat ring (sessions done / goal) and today's focus minutes.
- **Working on** (a link to an open todo): 2×2 shows it as one line (12 to 16) under the header, 28 px high with a 44 px target; 2×1 shows it instead of "Focus · 2 / 4" and has no picker. No task: a 44 px ghost chip "Pick a task" (2×2: only when the card is at least 296 px high). Either opens `TaskPicker.svelte`, an in-card layer like the todo's due panel: "No task", then the open todos in list order, 44 px rows, Escape or × cancels. Picking never starts the timer. The link stays through breaks and ends on Reset or when the todo is done or deleted.
- Companion suggestion (`pomodoro.suggest`): a 36 px inline banner "Agent started a long task — start a focus block?" with **Start** ghost button; auto-hides after 60 s.

### 5.9 Todo — `2×2, 4×2, 4×4`
- Sizes scale with the card (§3). Header "Today" + "N left". Rows: native checkbox (`accent-color: var(--k-accent)`), text, due time mono 11 right (warning colour when due within 1 h, muted otherwise). Completed: muted + line-through, sinks to bottom.
- Quick-add row: input 40 px, `--k-bg-alt`, 1 px border, radius 10, placeholder `Add… "5.12 14:00 standup"`; parsed date/time (or a time picked in the due panel, which wins) shows as a chip inside the field. A 44×44 ghost calendar button (`aria-label` "Set due time") sits right of the field and opens the due panel in add mode; submitting or Escape resets the picked time.
- 4×2 shows 6 rows in 2 columns; 4×4 shows grouped by day with sticky headers.
- Reminder fired → row pulses once (border warning 300 ms), OS notification handled by backend.
- **Due panel** (`DuePanel.svelte`; in edit mode the **edit panel**, title "Edit task", with a text field above the date field, at most 1000 characters; empty text shows "Enter some text." and can't be saved; an untouched date, even an overdue one, keeps the due and its reminder; at 2×2 on 1024×600 the text field takes the place of the quick buttons): an in-card layer, not a modal. Absolute `inset: 8px` inside the card (covers header, list and add row, which are `inert` meanwhile), `--k-bg-alt`, 1 px `--k-border`, radius 12, padding 10 12 12 (14 16 16 when roomy), content centred, max 460 px wide. Contents: title "Due time" 13/600 (a past pick adds the `role="status"` message "Pick a time in the future." in the warning tint), `<input type="datetime-local" class="k-input k-mono">` (local `YYYY-MM-DDTHH:mm`, opens on the item's own due, empty without one; in add mode on the draft's picked due or the top of the next hour; warning border while in the past), quick buttons "Today 18:00" (hidden once past) and "Tomorrow 09:00", actions **Save** (`k-btn-primary`, disabled for empty or past), **Remove due** (`k-btn-danger`; edit mode when the item has a due, add mode when a time was picked for the draft, which keeps the typed text), **Cancel**. All buttons 44 px tall. Compact (panel under 300 px high and under 420 wide, i.e. 2×2): Cancel is a 44 px X icon in the title row so Save and Remove share one row; otherwise a text Cancel joins the actions row; at 420 px wide the input and quick buttons sit side by side. Enter in the input saves, Escape or Cancel closes, focus goes back to the opener (the item's checkbox when the opener is gone; the text field when a time was picked with an empty draft). Focus lands in the input on open. The input inherits the theme's `color-scheme` (set on the root from the theme variant), so the native picker matches light and dark themes. Saving an edit applies it to the row at once (rolled back with the save-failed meta on error) and closes the swipe reveal; a draft pick that has gone by at submit is dropped.
- **Entry points:** the calendar button in the add row (add mode); the due chip on a row, now a button "Change due time: {when}" (36 px hit area, mono 11); every open item shows a 36 px **Edit** pencil button ("Edit {text}", focus lands in the text field) beside Delete in the swipe-revealed area (2×2, 4×2; the grip hides there) and always in 4×4. Before it a 36 px **target** button ("Focus on “{text}”", pressed while linked, then it unlinks) sets the pomodoro's task; the linked row shows a 14 px accent target icon before the due (4×4: the pressed button marks it). Done items have neither. Edit save sends one update with only what changed: `text`, and for a changed date `due` and `remindAt` (= `due` when reminders are on), which also clears the item's fired-reminder row like Dismiss; Remove sends both as null. Edit mode (deck layout editing) disables every entry point and closes an open panel.

### 5.10 Agent Status (companion) — `2×1, 2×2, 4×2`
An approval has two forms. Task brief with the full rules: `APPROVALS-AND-SCALE.md` §4.
- **Full form**, only where nothing in it is clamped (measured, not per size): tiny label "Approval required" + age mono; summary up to 2 lines; "repo · agent" muted; detail block mono on `--k-inset`, radius 12, up to 4 lines, line breaks kept, always plain text ("No command details were sent" when null); **Deny** ghost at the left edge, **Approve** filled `--k-success` at the right edge, ≥ 120 px wide and ≥ 16 px apart, always with a text label.
- **Compact form**, everywhere else: "repo · agent" over a one-line summary, `+N` mono, and one button, **Review**. Never Approve or Deny here.
- **2×1:** header, agent rows that fit, compact form. **2×2:** header, approval, agent list. **4×2:** as 2×2 plus today's token/cost bar; from 700×400 px the approval sits on the left (58 %) with two-line agent rows beside it. Without a pending approval the list takes the full width and "No approvals pending" moves to the header.
- **Review sheet** (`ApprovalSheet.svelte`): modal `<dialog>`, `min(560px, 100vw − 32px)`, "Approval 1 of 3" with previous / next, the whole summary and detail (its own scroll), Deny left and Approve right, 56 px (floor 48), ≥ 24 px apart. Initial focus on the heading. Closes when the deck goes idle, so the waking tap can't decide anything.
- **Undo window:** a decision is sent after 4 s; Undo (toast, in the sheet while it is open) or `Ctrl+Z` cancels it. Hiding the deck, quitting or deciding another approval sends it at once. When the approval under the buttons changes they ignore input for 500 ms, so a double tap decides one approval.
- **Colour:** a waiting agent, a pending approval and the card border are `--k-danger` (an agent blocked on the user is this widget's urgent state; the other widgets keep the `--k-warning` attention border). A failed send adds an alert icon and text.
- **Disconnected:** muted icon + "Kotilo desktop not running — open it" with **Open** ghost button. Never an error colour.

### 5.11 Microphone — `2×1, 2×2`
Default capture device (capability `microphone`, desktop only; LAN tablets get the standard "Not available" state). Sibling of Volume (§5.6): same optimistic value / throttled slider / device-select behaviour.
- **2×1:** left a square **mute toggle** (`aria-pressed`, fixed accessible name "Microphone mute"; the label never flips, the pressed state carries it), 28 px glyph in a 14 px-radius `--k-inset` tile, 52 px floor, scaling with card height to 168 px. Right column: header (title 13/600 | status meta 11 muted: 6 px dot + "Live" / "Muted"), level percent mono 16–40 px (4K: 80, §3, sign at 0.5 em muted), then a native `<select>` of the capture devices (selected = default device; `onchange` sets the new default). 36 px tall (grows with the card) as the one place a compact control is allowed; with a single device, or `devicePicker` off, the name shows as one muted 12 px line instead. No slider at this size.
- **2×2:** header; the full-width mute toggle takes all the height left over (48 px floor; glyph and label grow with the card) with a visible action label ("Mute microphone" / "Unmute microphone", decorative; the accessible name stays fixed); below it a full-width row with the shared `.k-range` level slider + mono percent (18 px floor); then the same native device `<select>` (44 px floor, up to 80 px) when setting `devicePicker` is on (default) and there are two or more devices, else the device name as one muted line. The radio list and the "More devices…" popover were removed.
- **Muted:** card border `--k-danger` (the attention state of this widget, like §5.10), crossed-mic glyph, toggle tile tinted 14 % `--k-danger` over `--k-inset` with danger glyph and border, status dot danger and text "Muted". Live: plain mic glyph, success dot, "Live". The state is always also a word and a glyph, never colour only.
- **No capture device:** muted mic-slash icon + "No microphone found"; devices but none flagged default: "No default microphone" (no Live / percent / slider).
- **Accessibility:** the Live / Muted status is an `aria-live="polite"` region; the percent is `role="img"` with its value as label; the skeleton is `role="status"`. A pushed `mic://state` wins over an optimistic mute (hardware mute key); only the slider level is held. A rejected write drops the optimistic value and refetches.
- Loading: skeleton bars; error: message + Retry.
### 5.12 Countdown — `2×1, 2×2`
- Settings: `title` (card title, default "Countdown"), `target` (local wall time `YYYY-MM-DDTHH:mm`, `""` = not set; `format: "datetime"` picker), `notify`, `repeat` (`none` / `weekly` / `yearly`). The backend notifier reads exactly `target`, `notify`, `repeat`.
- **2×1:** header title 13/600 + repeat meta ("Weekly", "Yearly") 11 muted. Value container-scaled (§3): two units in mono, each unit label at 0.34 em muted (`12 d 4 h`). Bottom line 11 muted: "Sat, 5 Dec · 14:00" (time mono; the year is added when it is not the current one).
- **2×2:** header as 2×1. Two tiles on `--k-inset-deep`, radius 14, one per unit: number mono container-scaled (§3, floor 32, cap 96), uppercase tiny label under it. Footer: long date "Saturday, 5 December 2026" 13/600 over mono 12 muted time. No progress bar or ring: the start of the countdown is unknown, so any fill would be made up.
- **Units:** one day or more = days + hours; one hour or more = hours + minutes; the last hour = minutes + seconds. Labels `d h min s` (en), `g sa dk sn` (tr). The value has a spoken `aria-label` ("12 days 4 hours") so the ticking digits are not announced.
- **Past, no repeat:** "Time's up" (ui 600, 0.5 em of the hero) for the first minute, with the card's attention border (`--k-warning`); afterwards `Intl.RelativeTimeFormat`: "5 minutes ago", "3 days ago", "2 months ago". Weekly / yearly never go past: they count to the next occurrence strictly after now (yearly Feb 29 becomes Feb 28 in non-leap years; the target is read as local wall time).
- **Done button:** a one-off countdown that has run out ("Time's up" or "N min ago") shows a small **Done** button (`.k-btn`, 44 px high) at the right of the value row (2×1) or of the footer (2×2). It clears `target` through the widget's `updateSettings` prop (persisted like the settings sheet, so a tablet can press it too) and the card falls back to the empty state. Never shown for weekly / yearly, in edit mode, or while counting down; if nobody presses it nothing changes.
- **Empty** (no or invalid `target`): calendar icon + "Set a date in settings" muted, under the title. No tick runs.
- **Tick:** shared tick, once per second only in the last hour, otherwise once per minute on the minute boundary; paused while the deck is hidden. Logic in `src/widgets/countdown/logic.ts` (tested).
### 5.13 Note — `2×2, 4×2, 4×4`
- Plain text, one note per instance (stored by the backend per workspace + instance, so a LAN tablet shows and edits the same text). Header: "Note" 13/600 + meta 11 muted on the right: nothing while idle, "Saving…" from the first keystroke until the write lands, then "Saved"; on failure "Couldn't save" in the warning tint with a **Retry** text button (44 px hit area drawn around the 16 px label, pulled into the card padding so the header never grows).
- Body: one `<textarea>` filling the card below the header, `--k-inset` field, 1 px `--k-border`, radius 10, padding 10 12 (4×2 and 4×4: 12 14), no resize handle, placeholder "Write a note…" in `--k-text-muted`. Font is **UI** (`--k-font-ui`), 13/400 → 15 at 1920×1080 (`--k-fs-body`), line-height 1.45: a note is words, not numbers. 4×4 scales the text up to 17 px with the card width (`1.6cqw`). Long words wrap inside the card. The textarea scrolls itself; the card never does. Keyboard focus draws the 2 px accent ring.
- **Sizes:** 2×2 padding 18 20; 4×2 and 4×4 padding 18 22. All three share the same layout, only the field padding and the 4×4 text size differ; the visible line count follows the card height.
- **Autosave:** 1 s after the last keystroke, and on blur, edit mode and tray quit. One write at a time. Empty or whitespace-only text deletes the note.
- **Limit:** 20 000 characters (`maxlength`). The counter `18 500 / 20 000` (mono 11, in the header meta) appears from 18 000 and turns warning-tinted at the limit.
- **Sync:** an incoming change for this instance replaces the text only when nothing is unsaved (no pending edits and no write in flight), focused or not; the caret and scroll position are kept. Otherwise the local text stays and the next save wins. Text typed during a write is written right after it, also after a workspace switch (old key) or tray quit.
- **Edit mode:** the textarea is read-only and the card inert (no drag conflict, §6). **Browser preview** (no backend): muted note icon + "Notes need the desktop app". `?demo` keeps notes in memory.

### 5.14 Launcher — `2×1, 2×2, 4×2`
- A grid of big tap buttons that open an app, a web address (http/https only), a folder or a document on the computer running the deck. Shortcuts are stored by the backend per workspace + instance (never in the workspace file, so exports do not carry paths). Launching is by stored id only; the UI never sends a target. Capability `launcher` is missing on a LAN tablet, so a tablet shows the standard "Not available" state.
- **Button:** `--k-bg-alt` fill, 1 px `--k-border`, radius 12, min 44 px, fills its grid cell. Column layout: icon (stroke SVG 26 px, 22 on 2×1, `--k-accent`) over the label in **UI** font 13/600 (`--k-fs-body`), one line with ellipsis. Icon = the chosen one (small set: window, globe, folder, file, music, video, image, keyboard) or the glyph of the kind (app = window, web = globe, folder, file). Press: 100 ms scale .97 plus accent border and 16 % accent tint for 250 ms (no scale under reduced motion). Focus: 2 px accent ring.
- **Sizes:** 2×1 = 2 buttons side by side, **no header**, padding 10. 2×2 = header + 2×2 buttons (4). 4×2 = header + 4×2 buttons (8). Header: "Shortcuts" 13/600; meta 11 muted shows "+N more" when the list holds more than the size shows (the first N are shown; the rest need a bigger size). Padding 16 18 18, grid gap 8.
- **Empty list:** muted launcher icon + "Add shortcuts in settings". No placeholder buttons for free slots. Loading: dashed skeleton tiles.
- **Errors:** a launch failure shows a one-to-three-line message at the bottom of the card (`--k-bg-alt`, 1 px `--k-warning`, warning-tinted text 11) for 3 s; the codes `not-found`, `blocked-type`, `blocked-path`, `invalid-url`, `launch-failed`, `unknown-workspace` and `too-many` each have their own text (en/tr).
- **Edit mode:** buttons are inert (no launches).
- **Settings sheet:** custom editor above Appearance: up to 8 rows on `--k-bg-alt`. A saved row is a compact block: glyph (20, accent) + Name 13/600 over the type in 11 muted, then Edit / move up / move down / delete as 44 px icon buttons (Edit's accessible name includes the shortcut name), and the target in mono 11 muted on its own line below, shortened in the middle (`C:/Users/…/Notepad.exe`). Only one row is open as the full form at a time: the one Edit was pressed on or the one Add shortcut just appended (its Name field takes focus); opening another closes the first without losing its draft, and a **Done** button closes it. A row that fails validation opens by itself. The open form has Name input, Type select (App / Web address / Folder / File), Icon select (Automatic + 8), Target input (mono) with **Browse…** (native picker; hidden for web addresses; fills an empty Name from the file name), Done / move up / move down / delete. Below: **Add shortcut** (disabled at 8) and **Save**, enabled while there are unsaved changes. A row that fails validation or is rejected by the backend gets a warning border and its message under the fields. Muted 11 notes explain how many shortcuts each size shows and what is allowed: apps, web links (http/https, no user name or password in the address), local folders and common documents, pictures and media (a file must have an allowlisted extension: pdf, txt, md, office and Open Document files, common image and audio/video types); scripts, installers and network or device paths (`\\…`, `//…`; on Windows a drive-letter path is required) are blocked. On a LAN tablet the editor is replaced by "Shortcuts can only be edited on the computer running the deck."

### 5.15 Habits (id `reminders`) — `2×1, 2×2, 4×2`
- Habit reminders (drink water, stretch, eyes, medicine): each item has an icon, a name, an optional daily goal (0 to 50, 0 = none) and a schedule. The definitions live in the widget settings (`title`, `notify`, `items[]`, at most 8), so they travel with the workspace and a LAN tablet can edit them; today's tallies live in the backend database (per workspace + instance + item + local day), are never exported and start again at midnight. The backend scheduler fires one OS notification per due slot, also while the deck is hidden or the workspace is inactive, and stays silent for an item once its goal is reached. Notifications come from the desktop app; the card itself works on a tablet because the tally commands are LAN-allowed.
- **Schedule:** `interval` (`every` 15 to 240 min from `from` to `to`, both ends included, on the selected `days`) or `times` (1 to 4 `HH:MM` on the selected `days`); `days` are ISO weekdays 1 = Monday to 7 = Sunday. Local wall time. Invalid items are skipped by the card and the backend alike (same rules: label 1 to 40 characters, id `[A-Za-z0-9_-]{1,32}`, `to` not before `from`, non-empty `days`).
- **Row** (2×2 and 4×2): a `--k-inset` tile, radius 12, that is one `<button>`: icon tile (`--k-inset-deep`, accent glyph), name in **UI** font 13/600 (`--k-fs-body`) over "Next 14:00" muted (`--k-fs-meta`), count in mono on the right (`3/8`, the goal part at 0.6 em muted; just `3` without a goal) and, with a goal, a thin progress bar on `--k-inset-deep` (fill `--k-accent`). The next time is the first slot strictly after now: "Next 14:00" today, "Next tomorrow 09:00", else "Next Mon 09:00" (short weekday name); times follow the locale's clock style.
- **Container-scaled:** every card root has `container-type: size`; a row's text, tile, bar and padding follow `--u`, the row height (`(100cqh - 40px) / max(rows, 3)`), with the floors of the shared type scale (name 13, next 11, count 15) and caps 44 / 28 / 72, tile 28 to 120. Rows share the card height (a grid of `repeat(rows, 1fr)`), so they fill a 740×760 px 2×2 and still fit the 250 px tall 2×2 of 1024×600 (about 46 px rows). A short list is scaled as if it had three rows.
- **2×1:** no header, padding 14 18. One row fills the card: the **most relevant** reminder, i.e. the one with the soonest next fire among those below their goal (none with a fire: the first below its goal; all done: the first item). Tile `clamp(40px, 46cqh, 88px)`, count container-scaled (§3, floor 32, cap 72, `/goal` at 0.6 em muted), name and next line as above. "+N more" (meta 11 muted) in the top-right corner when more items exist.
- **2×2:** header (title 13/600, default "Habits", the `title` setting overrides; meta "+N more") and up to 4 rows stacked. Padding 14 16.
- **4×2:** header and up to 8 rows in 2 columns (flowing down the left column first, 4 + 4), gap 6 / 10, padding 16 18.
- **Done:** at or over the goal the row gets the success look: the tile glyph becomes a check in `--k-success` (22 % tint tile), the bar fill is `--k-success`, the background is 14 % `--k-success` over `--k-inset` with a 45 % success ring, and the next line reads "Done" in 600 `--k-text`. No next time is shown. Word, glyph and colour together, never colour alone. An item without a goal is never done.
- **Interactions:** tap = +1 (`reminders_bump`), except once the goal is reached: then a tap does nothing and the row stays done (no goal = no limit); long press 500 ms, right-click / context menu, or Delete / Backspace on a focused row = -1 (never below 0). Optimistic: the count changes at once and is reconciled with the returned value once no tap of that item is still in flight; a rejected write refetches. Counts refetch on `reminders://changed` for this workspace + instance, when the deck becomes visible again, and when the local day changes (checked on the shared minute tick, which also moves "Next"). Rows are inert in edit mode. Rows carry `data-no-gesture`, so a long press on a row never opens edit mode (the card header still does). Press: 100 ms scale .98 (none under reduced motion). Focus: 2 px accent ring. A row's accessible name is "Drink water: 3 of 8 today" and it is described by the tap / long-press hint; the visible count is decorative.
- **Empty** (no valid item): bell icon + "Add reminders in settings" muted, under the header (2×1: icon and text in a row). **Loading:** the row shapes as skeleton tiles on `--k-inset`, `aria-busy`. **Error** (counts could not be read): message + **Retry** (44 px). **Browser preview** (no backend): rows show without counts and are inert.
- **Settings sheet:** the generic fields (`title`, `notify`) and, above them, a custom list editor. Saved items are one row each on `--k-bg-alt`: icon, name over the schedule summary (11 muted, at most two lines: "Every 60 min · 09:00–18:00 · Mon–Fri" or "09:00, 13:00 · Daily", then "goal 8 a day"); the text area is the **Edit** button, followed by move up, move down and delete 44 px icon buttons (they write at once). Only one item is open as a form at a time (Edit, or **Add reminder**, which is disabled while a new one is open and at 8 items, with a note). Form: name (1 to 40), icon (8 toggle tiles: water, exercise, walk, eyes, medicine, stretch, coffee, bell), daily goal (number, 0 = none), schedule type select (Interval / At set times), then either every (15 to 240, step 5) with from / until time inputs, or up to 4 time inputs with remove buttons and **Add time**, then 7 day chips (4 per row, 44 px tall, `aria-pressed`, the long weekday as accessible name) with **Every day** / **Weekdays** shortcuts. **Save** validates like the backend (inline warning text under the field, shown after the first attempt, then live) and writes the item through `onchange`; **Cancel** drops the form.
- Logic (next fire, parsing, row pick, formatting, draft validation) lives in `src/widgets/reminders/logic.ts` (tested).

### 5.16 Video — `4×2, 6×3, 8×4`
- Plays a YouTube / Vimeo link or a direct video file inside the card, on the computer running the deck. The address is the single setting `url` (also editable in the gear sheet). The card has **no header**: the address bar is its top row and replaces the title; the card's accessible name is "Video". Capability `video` is host-only (DECISIONS 133), so a LAN tablet gets the standard "Not available" card.
- **Layout:** padding 14 18 16, gap 8, column. Row 1 (flex-shrink 0): address input (`.k-input`, 44 px, UI font `--k-fs-body`, takes the free width), **Go** (`.k-btn-primary`, accent, 44 px) and a clear icon button (`x`, `.k-btn-icon`, 44 px, accessible name "Clear"). Enter in the input = Go. Below it one always-reserved line (`role="status"`, empty unless there is an error, linked to the input with `aria-describedby`) so the player never jumps.
- **Player:** the remaining area is a `container-type: size` stage on `--k-inset-deep`, radius 12, clipped. Inside it a 16:9 box, `width: min(100cqw, 100cqh × 16/9)`, centered and letterboxed, so it takes the biggest 16:9 that fits at every size from 1024×600 (about 270×150) to 4K (large-card fill rule, §3; no fixed pixel height). YouTube / Vimeo: `<iframe>` (title "Video player", `allow="autoplay; encrypted-media; picture-in-picture; fullscreen"`, `allowfullscreen`, `referrerpolicy="strict-origin-when-cross-origin"`, `sandbox="allow-scripts allow-same-origin"`: no popups, forms, top navigation or presentation). File: `<video controls playsinline preload="metadata">` (`preload="none"` unless the user pressed Go). The player draws its own controls; the widget adds none.
- **Tokens:** card `--k-surface-a`; input `--k-bg-alt` (shared `.k-input`); stage and player `--k-inset-deep`; message text 35 % `--k-warning` mixed into `--k-text` at `--k-fs-meta`; empty state `--k-text-muted`. No hex.
- **States:** *Empty* (no address): video icon (26) and one muted line "Paste a YouTube or Vimeo link, or a .mp4 / .webm file address, then press Go", centered in the stage. *Error* (Go with a bad address): a `role="status"` line under the bar in warning-tinted text, one of "Paste a video link first." / "That address isn't a YouTube or Vimeo video, or a .mp4, .webm, .ogv or .m4v file." / "Video files must use https://."; the input keeps its text (`aria-invalid`) and the previous video keeps playing. *Ready* (a valid address was restored from settings, not yet played): no player is mounted, so nothing touches the network; the stage shows the video icon and "Press Go to play" and the address stays in the bar. *Loaded:* stored via `updateSettings({ url })`; Go on the same address restarts it. *Clear:* empties input, message, player and the stored address.
- **Autoplay:** Go (a user gesture) mounts the player and starts playback. A stored address is never loaded by itself: on mount, after a restart or after a settings change the card is in the Ready state until Go (DECISIONS 134). An external settings change never overwrites the address bar while it is focused.
- **Sizes:** 4×2, 6×3 and 8×4. On the default 8×4 grid (cells ≈ 240×270 px at 1920×1080) all three are close to 16:9, so the letterbox is mostly caused by the bar; 6×3 leaves a 2×3 column (a 2×2 + a 2×1) and an 8×1 row (2×1s or a 4×1) that existing widgets fill; 8×4 is the whole deck.
- **Folded bar:** after a successful Go the bar and the message line fold away and the card padding drops to 10 px, so the player takes the whole card. A pull tab on the top edge brings the bar back: 44×44 hit area centred on the card's top edge, visible chip 36×18 on `--k-bg-alt` with a 1 px `--k-border` (no top border), radius 0 0 10 10, chevron-down 14 muted (`--k-text` on hover / focus, accent focus ring). With the bar open and a video loaded, a chevron-up icon button after clear folds it again. The bar is always open without a video (empty, ready or after clear) and after an error (Go failed, so the old player keeps the bar open). The tab is hidden in edit mode.
- **Edit mode:** the player gets `pointer-events: none` (the card can be dragged; a click never reaches the iframe) and the input, Go and clear are disabled.
- **LAN:** not available on a tablet (the LAN page CSP does not allow third-party frames); the fallback card says "Only available on the host computer", as for every host-only widget.
- Logic (URL parsing, start times, autoplay `src`) lives in `src/widgets/video/logic.ts` (tested). Known limits: DECISIONS 136.

---

## 6. Edit mode

Enter: long-press any card 500 ms, or `E`, or top-bar Edit. Exit: **Done** / `Esc`.

- Grid area gets a dot pattern: `radial-gradient(circle, var(--k-border) 1.5px, transparent 1.6px)` on a 24 px cell, offset 12 px. Surfaces go to 100 % opacity.
- Every card shows a **gear** 36 px (top-right, `--k-bg-alt`, 1 px border) → per-instance settings sheet (schema from manifest + *Appearance* section: opacity, blur). Fields and enum values that do nothing at the card's size are not offered (manifest `sizes` / `enumSizes`, built-ins only); an enum left with one value is hidden.
- **Lifted card** (being dragged): `transform: translate(…) scale(1.04) rotate(-1deg)`, 2 px `--k-accent` border, shadow `0 24px 48px rgba(0,0,0,.6)` (only shadow in the app), `z-index` above siblings. Above it a pill (accent fill, mono 11/600) shows `2×2 → 2×1 · 4×2` (current → other supported sizes).
- **Corner handle:** 28 px circle, accent fill, 3 px `--k-bg` ring, at bottom-right overlapping −14 px. Drag → cycles through `manifest.sizes` only; the ghost target redraws per step.
- **Drop target ghost:** 2 px dashed accent border, 8 % accent tint, radius `--k-radius`.
- **Rejected drop:** card shakes (`translateX ±6px`, 3 cycles, 300 ms) and returns.
- **Trash zone:** bottom-center tab 44 px tall, radius 14 14 0 0, danger tint 16 %, 1 px danger border, danger text 12/600 + trash icon; expands to full width band when a card hovers it.
- **Widget drawer:** slides from the right (or the left, see below), 340 px, `--k-bg-alt`, 1 px left border, shadow `-16px 0 40px rgba(0,0,0,.5)`. Header "Add widget" + close 36 px. Rows: 40 px icon tile (`--k-bg`, icon in a per-widget token colour) · name 13/600 (companion widgets get "· companion" 10 muted) · size chips 28 px mono 11 (1 px border; selected = accent border + 16 % accent tint). Tapping a chip places that size in the first free slot and highlights it.
- **Drawer edge:** a 36 px arrow button left of close moves the drawer to the other edge (accessible name "Move panel to the left / right"); the choice is kept per device (`localStorage`). On the left edge the border and shadow mirror (`border-right`, shadow `16px 0 40px`). When a chip places a card that the drawer covers horizontally, the drawer moves to the other edge for that session so the new card shows; it stays put when the card is too wide to clear either edge.

Respect `prefers-reduced-motion`: no lift rotation, no shake, instant drawer.

---

## 7. Settings window (960×680, normal OS window)

- Title bar 44 px on `--k-bg-alt`: mark + "Kotilo Deck — Settings" + version mono 11; minimize/close 36×32 ghost.
- **Sidebar 220 px** on `--k-bg-alt`, right border: nav links 40 px, radius 10, 13 px; active = `--k-surface` fill + 600; "Companion" shows a status dot; "About · MIT" pinned to bottom. Sections: General · Display & monitor · Appearance · Themes · Workspaces · Weather & calendar · Companion · Burn-in & night · About.
- **Content** padding 24 28: H1 20/600 + one-line description 13 muted. Section eyebrow 12/600 uppercase muted.
- **Appearance** page (reference `reference/settings-appearance.html`):
  - Background layer: 3 option cards 96 px tall (Solid / Wallpaper / Transparent) with a 36 px preview strip; selected = 2 px accent border.
  - Slider rows: grid `200px 1fr 64px`, on `--k-surface`, radius 12 — Surface opacity (0–100, default from theme), Backdrop blur (0–40 px, "Off" at 0, helper text in warning colour about GPU), Window opacity (20–100, **disabled at 55 % opacity with helper "Overlay mode only — disabled in fullscreen"**).
  - Dim: two toggle cards (Night schedule with times + target %, Idle dim with minutes + "show clock face"). Switch: 44×26, accent when on with `--k-on-accent` knob, `--k-bg-alt` + border when off.
  - Footer: settings path mono 11 muted left; **Reset to theme** ghost + **Apply** primary right.
- **Display & monitor:** monitor cards, then **Reading size** for the monitor in use: segmented 90 · 100 · 115 · 130 · 150 % (Compact, Default, Comfortable, Large, Glance), applied at once as deck webview zoom, so 1920×1080 at 150 % lays out like 1280×720. Steps above 100 % that leave less than 1024×600 CSS px (600×1024 portrait) are disabled.
- Other pages reuse the same row/card primitives. Themes page = grid of 160 px theme swatch cards (bg + surface + accent stripes, name, light/dark badge, "pair" link).

---

## 8. States & motion

| State | Treatment |
|---|---|
| Focus (keyboard) | 2 px `--k-accent` outline, 2 px offset, on every interactive element |
| Disabled | `opacity: .55`, `cursor: default` |
| Loading | skeleton bars in `--k-bg-alt`, no spinners |
| Offline/stale data | warning badge, data stays visible |
| Decision pending (undo window) | muted "Approving…" / "Denying…" row in place of the approval's buttons; toast with Undo |
| Send failed | buttons come back with an alert icon + "Couldn't send. Try again" until the next decision |
| Capability missing | muted icon + "Not available on this OS" centered |
| Opacity change | 200 ms ease |
| Workspace switch | 200 ms horizontal slide of the grid |
| Pomodoro tick | 1 s linear ring update |
| Night/idle dim | `--k-dim` animates over 2 s |

Icons: inline stroke SVG (Lucide-style, 2 px stroke, round caps), sized 16/18/20; never emoji.

---

## 9. Review checklist (for `reviewer`)

- [ ] No hex colours under `src/widgets/**`; cards use `--k-surface-a`; inner tiles, chips and tracks use `--k-inset`.
- [ ] Hero text is container-scaled (§3): floor at 1024×600, cap at 1920×1080, nothing clipped in portrait (4×8).
- [ ] Glass look (§4.5) checked over a bright and a dark wallpaper; flat look unchanged outside the listed widget changes.
- [ ] Every size in `manifest.sizes` has a layout matching §5 and renders at 1024×600.
- [ ] All tap targets ≥ 44 px (36 px allowed only for secondary in-card buttons, as specified).
- [ ] Numbers in mono, text in ui font; title 13/600 + meta 11 muted header on every card.
- [ ] Contrast ≥ 4.5:1 for text (3:1 for ≥ 24 px) in Mocha **and** Latte.
- [ ] Keyboard: Tab reaches every control; visible focus ring; real `<button>`/`<input>`/`<label>`.
- [ ] Reduced motion respected.
- [ ] Edit-mode affordances (gear, handle, trash, ghost) only appear in edit mode.
- [ ] Companion widgets render the disconnected state without error colours.

---

## 10. Files

```
docs/design/
├── DESIGN.md                     ← this file
├── APPROVALS-AND-SCALE.md        ← task brief for approvals, attention and reading size
├── UI-REFRESH.md                 ← task brief for the 1920×1080 refresh and the glass look
├── themes/
│   ├── catppuccin-mocha.json     ← spec §5.1 schema, exact official palette
│   └── catppuccin-latte.json
└── reference/
    ├── deck-focus-mocha.html     ← 1280×720, Focus workspace, all widgets
    ├── deck-edit-mode.html       ← edit mode + widget drawer
    ├── deck-ops-latte.html       ← Ops workspace, light theme, 4×2 variants
    ├── settings-appearance.html  ← 960×680 settings window
    ├── deck-ops-refresh.html/.png ← 1920×1080, Ops workspace, flat look, Mocha
    ├── deck-ops-glass.html/.png  ← 1920×1080, Ops workspace, glass look over a wallpaper
    └── wallpaper-example.svg     ← "Ember" gradient wallpaper made for this repo (safe to ship)
```
