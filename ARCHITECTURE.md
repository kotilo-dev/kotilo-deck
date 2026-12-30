# Kotilo Deck — Architecture

Owner: `architect` agent. Behaviour: `SPEC.md`. Look: `docs/design/DESIGN.md`.

## Module map

```
kotilo-deck/
├── src/                          SvelteKit 3 SPA (Svelte 5, Tailwind 4), prerendered by adapter-static
│   ├── app.css                   global CSS: fonts (bundled @fontsource), focus ring, reduced motion
│   ├── routes/                   +layout (applies theme) · +page (deck shell)
│   ├── lib/                      imported as #lib/... (package.json "imports")
│   │   ├── theme/                theme loader, token → --k-* mapping, bundled themes/*.json
│   │   ├── grid/        (P1)     cell grid, placement, edit mode, drawer
│   │   ├── workspace/   (P1)     workspace store, presets, switching
│   │   ├── companion/            approvals controller (pure) + shared runes store, started by the deck page
│   │   └── ipc/         (P1)     typed wrappers around Tauri invoke/events
│   ├── widgets/<id>/    (P1+)    manifest.json · Widget.svelte · settings.ts  (no hex colours)
│   └── i18n/                     en.json · tr.json
├── src-tauri/                    Tauri 2 backend (Rust)
│   └── src/
│       ├── main.rs / lib.rs      app builder, command registration
│       ├── platform/             Platform trait + windows / linux / stub impls (only place for OS APIs)
│       ├── widgets/     (P1+)    per-widget commands, e.g. system.rs, weather.rs
│       ├── workspace/   (P1)     ~/.kotilo/deck/workspaces/<slug>.json read/write
│       ├── widgets/note.rs       notes table (own connection on deck.db, like pomodoro), prune rules
│       ├── widgets/reminders.rs  reminder scheduler (habit notifications), `reminder_counts` table (own connection), reminders_* commands, prune
│       ├── widgets/schedule.rs   shared by the countdown and reminders schedulers: DST-aware local-time resolve, due window, fired-set dedupe, `workspace_changed()` wake-up
│       ├── widgets/launcher.rs   launcher_items table (own connection), launcher_* commands, save-time validation, prune
│       ├── migrations/  (P1)     schemaVersion upgrades, run at startup
│       └── companion/   (P3)     WebSocket server on 127.0.0.1:47831, see protocol.md
├── scripts/lint-hex.mjs          CI: no hardcoded hex under src/widgets/**
├── docs/design/                  design handoff (DESIGN.md, reference comps, theme JSON)
└── .claude/                      agents + skills (SPEC §0)
```

## Platform trait

```rust
pub trait Platform: Send + Sync {
    fn capabilities(&self) -> Vec<Capability>;                         // required
    fn has(&self, c: Capability) -> bool;                              // derived
    // every method below defaults to Err(Unsupported(cap))
    fn audio_state(&self) -> Result<AudioState>;                       // + volume/mute/devices
    fn set_default_audio_device(&self, id: &str) -> Result<()>;
    fn audio_sessions(&self) -> Result<Vec<AudioSession>>;             // + per-session volume/mute
    fn watch_audio(&self, on_change: ChangeFn) -> Result<Watch>;       // drop = unregister
    fn mic_state(&self) -> Result<MicState>;                           // default capture device; no device = Ok(empty)
    fn set_mic_level(&self, l: f32) -> Result<()>;  fn set_mic_muted(&self, m: bool) -> Result<()>;
    fn set_default_mic_device(&self, id: &str) -> Result<()>;
    fn watch_mic(&self, on_change: ChangeFn) -> Result<Watch>;         // Capability::Microphone
    fn media_state(&self) -> Result<MediaState>;
    fn media_control(&self, a: MediaAction) -> Result<()>;
    fn media_seek(&self, seconds: f64) -> Result<()>;
    fn watch_media(&self, on_change: ChangeFn) -> Result<Watch>;
    fn battery(&self) -> Result<Option<BatteryStat>>;                  // Ok(None) = no battery
    fn gpu_usage(&self) -> Result<f32>;  fn gpu_name(&self) -> Result<String>;  fn gpu_release(&self);
    fn idle_seconds(&self) -> Result<u64>;                             // whole-session idle time; no Capability variant (like open_path); Windows only
    fn set_window_opacity(&self, w: NativeWindow, opacity: f64) -> Result<()>;
    fn check_launch(&self, kind: LaunchKind, target: &str) -> Result<()>; // Launcher: validate only
    fn launch(&self, kind: LaunchKind, target: &str) -> Result<()>;       // Launcher: validate + start
}
pub fn current() -> &'static dyn Platform;                            // cfg-selected impl
```

Windows: COM/WinRT calls run on dedicated MTA worker threads (`platform/windows/com.rs`); watchers own their own thread and only signal a debounced "changed" — callers re-read state.

`Capability` = `monitors | system-info | gpu | battery | audio | media | notifications | transparency | companion | launcher | video` (kebab-case on the wire, same strings as widget manifests' `capabilities`). Methods grow per phase; each new one gets an `Unsupported` default so unimplemented OSes keep compiling.

`Platform::launch(kind, target)` (Launcher widget; `LaunchKind` = `app | url | folder | file`, Windows and Linux): refusals are `PlatformError::Launch(LaunchError)` whose code is `invalid-url | not-found | blocked-path | blocked-type | launch-failed`. Rules (pure ones in `platform/shared.rs`, tested on every OS; the same checks run at save time via `check_launch` and again at `launch`):
- `url`: parsed `http`/`https` written as `scheme://host`, no username or password (so no `javascript:`, `file:`, `ms-settings:`, `user@host` tricks).
- `app`, `file`, `folder` paths: anything starting with two separators (`\\server`, `\\?\`, `\\.\`, `\\host@SSL\`, `//host`) is `blocked-path`; on Windows the target must be a drive-letter path `X:\`. The path is then canonicalised (8.3 names, junctions and symlinks resolved; Windows strips the `\\?\` prefix only from plain drive paths) and the result is re-checked, so a link to a UNC share or device is `blocked-path`; the canonical path is what is opened. Mapped drive letters work unless Windows resolves them to their UNC path.
- `folder`: existing directory. `app`: Windows `.exe` (judged on the resolved file), started with `ShellExecuteW "open"`, no parameters, working dir = its folder; Linux a desktop id `^[A-Za-z0-9._-]+\.desktop$` found in the XDG application dirs, started with `gtk-launch <id>`, falling back to `gio launch <path>` only when `gtk-launch` cannot be run at all (never after a non-zero exit, which could start the app twice).
- `file`: an allowlist, not a blocklist (`FILE_ALLOWLIST` in `shared.rs`, same on both OSes): documents (pdf txt md csv log json docx xlsx pptx odt ods odp odg epub), images (png jpg jpeg gif webp bmp tif tiff heic), audio (mp3 wav flac ogg m4a aac), video (mp4 m4v mkv webm mov avi). svg/html/xml (script or script-host associations), archives, macro formats, legacy doc/xls/ppt and rtf are out, as is every executable, script, shortcut or installer type; anything else is `blocked-type`. Judged on the resolved file; Windows also refuses alternate data streams; Linux also refuses any file with an execute bit. Opened with the default app (`ShellExecuteW` / `xdg-open`).
No shell, no arguments, targets are never logged (kind + outcome only).

## IPC contract

- Frontend → backend: `invoke('<area>_<verb>', args)`; args/results are serde types, never OS handles.
  - Source of truth for names and shapes: `src/lib/ipc/index.ts`. Rust mirrors it with `#[serde(rename_all = "camelCase")]`.
  - `platform_capabilities() -> Capability[]` (Phase 0)
  - `settings_get() / settings_set(patch)` — `DeckSettings` in `tauri-plugin-store` (`settings.json`)
  - `workspace_list() / workspace_save(workspace) / workspace_delete(id)` — files under `~/.kotilo/deck/workspaces/`
  - `monitor_list() / monitor_current() / monitor_select(name)`, `tray_set_workspaces(items, active)`
  - `system_info() / system_subscribe() / system_unsubscribe() / system_top_processes()` — sampler runs only while subscribed
  - `idle_subscribe(thresholds: number[]) -> bool / idle_unsubscribe() / idle_supported() -> bool` — idle auto-switch: one backend thread polls `idle_seconds` at 1 Hz while subscribed and the deck is visible, and emits `idle://state` only when the highest crossed threshold changes; the `bool` says whether the OS can report idle time (deck-only, never on the LAN allowlist)
  - `weather_geocode(query) / weather_get(latitude, longitude, unit)` — Open-Meteo, 15 min cache, stale fallback
  - Phase 2: `settings_open / settings_export_all / settings_import_all`, `wallpaper_list / wallpaper_import`, `theme_user_list`, `file_save_as / file_open_text`, `audio_*`, `mic_*` (default capture device; deck-only, never on the LAN allowlist), `media_*`, `todo_*` (todos live in a backend-owned SQLite so reminders fire while the UI is hidden); note widget: `note_get / note_set` (per-instance plain text in `deck.db` table `notes`, max 20 000 chars; empty text deletes; pruned at startup and on workspace delete)
  - Launcher widget: `launcher_list({workspace, instance}) / launcher_save({workspace, instance, items}) / launcher_launch({id}) / launcher_pick({kind})` (up to 8 shortcuts per instance in `deck.db` table `launcher_items`; save replaces the whole list in one transaction and validates every target with the launch rules; launch takes only a row id and reads the target from the database; errors are the stable codes `unknown-workspace, too-many, bad-label, invalid-url, not-found, blocked-path, blocked-type, launch-failed`; removed with the workspace; rows carry `updated_at` and are pruned at startup like notes: workspace file gone = now, instance missing from its workspace = after 30 days, so a tablet's `workspace_save` cannot destroy host shortcuts)
  - Reminders widget: `reminders_counts({workspace, instance}) -> {itemId: count}` (today's local-date tally per item) / `reminders_bump({workspace, instance, id, delta}) -> count` (`delta` is +1 or -1, clamped 0..=999, emits `reminders://changed` `{workspace, instance}`); tallies live in `deck.db` table `reminder_counts` (DB step v5, key workspace + instance + item + local `YYYY-MM-DD`; private, not exported); errors are the codes `unknown-workspace, bad-key, bad-id, bad-delta, database-error`; rows older than 30 days and rows of missing workspaces are pruned at startup, a workspace delete removes its rows
  - Phase 3: `pomodoro_*` (backend-owned timer + SQLite history; `pomodoro_set_task` links it to a todo, `taskId` never goes to the desktop), `companion_status / companion_snapshot / companion_respond / companion_open_desktop`, `calendar_upcoming / calendar_refresh`
  - Phase 4: `lan_status`, `plugin_list / plugin_open_folder`, `update_status / update_check / update_install`
- Backend → frontend: Tauri events named `<area>://<event>` for pushed data, so the UI never polls:
  `system://sample`, `workspace://cycle`, `workspace://switch`, `monitor://changed`; Phase 2: `settings://changed`, `deck://visibility`, `audio://state`, `mic://state` (deck-only), `idle://state` (`{level: seconds | null, seconds}`, host-only), `media://state`, `todo://changed`, `todo://reminder`, `note://changed`, `reminders://changed` (`{workspace, instance}`), `launcher://changed` (`{workspace, instance}`, host-only), `theme://user-changed`, `workspace://changed`, `deck://quitting`; Phase 3: `pomodoro://state`, `pomodoro://phase-end`, `companion://status`, `companion://snapshot`, `companion://suggest`, `calendar://changed`; Phase 4: `lan://status`, `plugin://changed`, `update://status`.
- Windows: `deck` (fullscreen/overlay) and `settings` (960×680 normal window, route `/settings`), same SPA.
- Countdown notifications: no commands. `src-tauri/src/widgets/countdown.rs` scans every workspace file for `countdown` instances (`target`, `notify`, `repeat`) at startup and on each workspace write (`widgets::schedule::workspace_changed()` from `WorkspaceStore::save/delete` and import, which wakes both this scheduler and the reminders one), and fires one OS notification per target instant, even while the deck is hidden or the workspace is inactive. Targets that passed while the app was closed are not fired.
- Reminders notifications: `widgets/reminders.rs` scans `reminders` instances (`notify`, `items[]`: interval or fixed-times schedules on chosen weekdays, local wall time, same DST rules and due-window/catch-up/dedupe as the countdown through `widgets/schedule.rs`). Invalid items are skipped silently. The notification (title "Reminder", body = label plus ` · count/goal` when the item has a goal) is skipped once today's count has reached the goal.
- Widgets: `src/widgets/index.ts` globs every `<id>/manifest.json` + `Widget.svelte` (+ optional `settings.ts`, `Settings.svelte`); contract types in `src/widgets/types.ts`.
- Companion (Phase 3): `protocol.md` (repo root) is the single source of truth; server in `src-tauri/src/companion/`, reference client `scripts/mock-desktop.mjs`.
- Approvals (frontend): `src/lib/companion/` owns the pending list and the undo window. Widgets may import its store directly (still no deck context). It imports only `ipc/` and `time/`, never `ui/` or `widgets/`; only `+page.svelte` starts it and turns its events into toasts.

## Phase 4

### Linux platform (`platform/linux/`)
- Audio: `pactl` (works on PulseAudio and on PipeWire via pipewire-pulse) with `-f json` output, `wpctl` as fallback for volume/mute; sessions = sink-inputs; `watch_audio` = one long-lived `pactl subscribe` child, killed on drop. Media: MPRIS over the session D-Bus (`zbus`, blocking API on the platform's own threads); `watch_media` = `PropertiesChanged` + `NameOwnerChanged` signals. `open_url_scheme` = `xdg-mime query default x-scheme-handler/<scheme>` then `xdg-open`. GPU: AMD `gpu_busy_percent` in sysfs when present, otherwise unsupported.
- The module is compiled for `target_os = "linux"` **and** for `cfg(test)` on every OS, so the parsers and D-Bus mapping are type-checked and unit-tested on the Windows dev machine (fixtures of real `pactl`/MPRIS output). Unix-only APIs stay behind an inner `#[cfg(unix)]`.

### LAN mode (`src-tauri/src/lan/`, `src/lib/ipc/transport.ts`)
- Off by default. When `lan.enabled`, an HTTP server binds `0.0.0.0:<lan.port>` (default 47832) and serves the prerendered SPA (embedded assets; `../build` from disk in debug builds), `/plugins/<folder>/…` (same CSP as the URI scheme) and `/wallpapers/<file>` (streamed; every `Range` answer is capped at 4 MiB). The page CSP has `connect-src 'self' ws://<Host>` (never a bare `ws:`) and `frame-src 'self'`.
- Auth: the companion token. `GET /?token=<t>` sets an `HttpOnly; SameSite=Strict` cookie and redirects to `/`; every other request needs that cookie (or `Authorization: Bearer <t>`), else 401. Constant-time compare; 10 failed attempts per IP per minute → 429. No CORS headers.
- Exception: `GET/HEAD /plugins/<folder>/…` and `/plugins/_sdk/…` need no credential (and never count toward the 429 limit), because the `sandbox="allow-scripts"` plugin iframe has an opaque origin and browsers withhold the SameSite=Strict cookie on its sub-resources; these are the user's read-only, PLUGIN_CSP'd plugin files with no secrets, and the path checks still apply.
- `POST /api/invoke/<command>` with the JSON args object → `200` JSON result or `4xx/5xx {"error": "..."}`. `GET /api/events` upgrades to a WebSocket that pushes `{ "event": "<area>://<name>", "payload": … }` for every `DeckEvents` name. `GET /api/hello` → `{ "app": "kotilo-deck", "version": "…", "remote": true }` (the SPA uses it to detect remote mode).
- Allowlist (everything else → 403): `platform_capabilities, settings_get, workspace_list, workspace_save, system_info, system_subscribe, system_unsubscribe, system_top_processes, weather_geocode, weather_get, wallpaper_list, theme_user_list, todo_*, note_get, note_set, reminders_counts, reminders_bump, audio_*, media_*, pomodoro_*, companion_status, companion_snapshot, companion_respond, calendar_upcoming, calendar_refresh, plugin_list`. Not reachable: `mic_*` (remote unmute = eavesdropping risk), `idle_*` (idle rules run on the host's deck only), settings_set/open/import/export, workspace_delete, monitor_*, tray_*, file_*, wallpaper_import, companion_open_desktop, lan_*, update_*, launcher_* (the Launcher starts programs on the host).
- Ref-counted subscriptions (`*_subscribe`) made by a browser are tracked per events-socket and released when it closes: the socket's first frame is `{event:"lan://hello", payload:{socketId}}`, and `*_subscribe`/`*_unsubscribe` invokes send `X-Kotilo-Socket: <socketId>` (missing/unknown → 400). Hub subscriptions keep separate deck and remote owner counts. `platform_capabilities` over LAN omits `microphone`, `launcher` and `video` (`allowlist::lan_capabilities`), so a tablet's mic, launcher and video widgets show "not available" (the Video widget embeds YouTube and Vimeo players that only the deck window's CSP allows; the LAN page keeps `frame-src 'self'`). Host-only events (`mic://state`, `idle://state`, `launcher://changed`, `workspace://switch|cycle`, `monitor://changed`, `deck://visibility|quitting`, and `lan://status`, which carries the token URLs and QR code) are not forwarded; a remote `workspace_save` emits `workspace://changed`.
- Frontend: `transport.ts` exports `invoke`, `listen`, `isTauri()`, `isRemote()` and `hasBackend()`; `ipc/index.ts` imports from it instead of `@tauri-apps/api`. Remote mode is the deck only (`/settings` shows "Open settings on the host"); per-device state (active workspace, theme override) lives in localStorage, never in `settings_set`. `convertFileSrc` → `/wallpapers/<file>` in remote mode.

### Widget plugins (`src-tauri/src/plugins/`, `src/lib/plugins/`)
- Contract: `docs/plugin-api.md`. Backend scans `~/.kotilo/deck/widgets/`, validates manifests, watches the folder (`plugin://changed`), serves files via the `kotilo-widget` URI scheme with a no-network CSP and the SDK at `_sdk/kotilo-widget.js`.
- Frontend: a reactive registry merges built-in widgets with `ext.<folder>` plugin definitions; a plugin's component is the generic `PluginFrame.svelte` (sandboxed iframe + postMessage bridge). The deck CSP gains `frame-src http://kotilo-widget.localhost kotilo-widget:`.

### Auto-update (`src-tauri/src/update.rs`)
- `tauri-plugin-updater` + `tauri-plugin-process`; endpoint `https://github.com/kotilo-dev/kotilo-deck/releases/latest/download/latest.json`; minisign public key in `tauri.conf.json`, private key outside the repo. Backend checks at startup (+30 s) and every 24 h when `updates.autoCheck`; never installs without `update_install`. Debug builds report `unsupported`. Settings ▸ About shows status, Check now, Install.

## Data

| Data | Where | Format |
|---|---|---|
| Settings | `tauri-plugin-store` | JSON, `schemaVersion` |
| Workspaces | `~/.kotilo/deck/workspaces/<slug>.json` | JSON (SPEC §4.1), `schemaVersion` |
| Todos, pomodoro history, widget notes, launcher shortcuts | SQLite via `tauri-plugin-sql` | migrations in `src-tauri/src/migrations/` |
| User themes | `~/.kotilo/themes/*.json` | theme contract, hot-reloaded |
| Plugin widgets | `~/.kotilo/deck/widgets/<folder>/` | `docs/plugin-api.md`, hot-reloaded |
| Logs | `~/.kotilo/deck/logs/` | `tracing`, daily rotation |

`KOTILO_DECK_DATA_DIR=<absolute path>` replaces `~/.kotilo/deck` (its parent replaces `~/.kotilo`) and holds `settings.json` too; that deck also skips the single-instance check. Only the idle soak run (`scripts/soak.mjs`) sets it.

## Rendering layers (SPEC §5.3)

background layer → widget surfaces (`--k-surface-a`) → content (`opacity: var(--k-dim)`).
