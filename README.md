# Kotilo Deck

![Kotilo Deck in the glass look, switching workspaces and themes](docs/screenshots/deck.gif)

A full-screen developer dashboard for your second display. Kotilo Deck keeps the things you glance at all day on a small screen next to your main monitor: clock, weather, calendar, system load, media, volume, a pomodoro timer, todos and your AI agents. Arrange them on a snap-to-grid layout, save layouts as workspaces, and match them to the colour theme you already use in your editor. Part of [Kotilo](https://kotilo.dev); free and open source (MIT).

## Features

- **Sixteen widgets**: Clock (time zones, analog/digital), Date, Weather (Open-Meteo, no API key), Calendar (ICS feeds, countdown to the next event), System (CPU per core, RAM, GPU, 60 s sparkline, top processes), Volume (output device, per-app mixer), Media (artwork, controls, progress), Microphone (mute, level), Pomodoro (daily goal ring, the to-do you are working on, notifications), Todo (quick add like `deploy tomorrow 9am`, reminders), Countdown, Habits, Note, Shortcuts (apps, folders, links), Video (web video by address) and Agent Status.
- **Workspaces**: saved dashboards (Focus, Ops, Agents, Full presets) with their own layout and theme. Switch with a swipe, the top bar, `Ctrl+Alt+←/→`, the tray, or auto-switch rules (time of day, pomodoro, calendar event, idle computer, an approval waiting).
- **Android-style grid**: 8×4 landscape, 4×8 portrait, adjustable density; each widget has a few fixed sizes with a layout per size.
- **31 themes**: Catppuccin, Tokyo Night, Nord, Dracula, Gruvbox, Rosé Pine, Solarized, GitHub, One Dark and more, plus your own JSON themes. Light/dark auto switch, wallpapers, transparency and blur, and a frosted glass look over a wallpaper.
- **Companion for Kotilo desktop**: see running agents, review and approve or deny pending actions from the deck (with a few seconds to undo), focus suggestions for the pomodoro timer ([protocol](protocol.md)).
- **Tablet / LAN mode**: open the deck in any browser on your network (old tablet, phone) by scanning a QR code; token protected.
- **Widget plugins**: drop an HTML widget into `~/.kotilo/deck/widgets/` ([plugin API](docs/plugin-api.md)).
- **Auto-update**: signed updates, checked daily, installed only when you click.
- **Burn-in protection**: pixel shift, night dim schedule, idle dim with a screensaver clock.
- **Reading size** per monitor, 90 to 150 %, for a deck that sits further away.
- Touch first (44 px targets), fully keyboard usable, English and Turkish UI.

## Screenshots

| Catppuccin Mocha | Tokyo Night |
|---|---|
| ![Ops workspace in Catppuccin Mocha](docs/screenshots/deck-ops-catppuccin-mocha.png) | ![Agents workspace in Tokyo Night](docs/screenshots/deck-agents-tokyo-night.png) |
| **Nord** | **Catppuccin Latte** |
| ![Full workspace in Nord](docs/screenshots/deck-full-nord.png) | ![Focus workspace in Catppuccin Latte](docs/screenshots/deck-focus-catppuccin-latte.png) |
| **Glass look (Ops)** | **Glass look (Focus)** |
| ![Ops workspace in the glass look over a wallpaper](docs/screenshots/deck-ops-glass.png) | ![Focus workspace in the glass look over a wallpaper](docs/screenshots/deck-focus-glass.png) |

Edit mode, a 7" 1024×600 display, and portrait (4×8):

![Edit mode](docs/screenshots/deck-edit.png)


| 7" landscape | Portrait |
|---|---|
| ![Full workspace at 1024×600](docs/screenshots/deck-7in-full.png) | <img src="docs/screenshots/deck-portrait.png" alt="Full workspace in portrait" width="280"> |

### Widgets

| Widget | | Widget | |
|---|---|---|---|
| Clock | ![Clock](docs/screenshots/widgets/clock-catppuccin-mocha.png) | Calendar | ![Calendar](docs/screenshots/widgets/calendar-catppuccin-mocha.png) |
| Weather | ![Weather](docs/screenshots/widgets/weather-catppuccin-mocha.png) | System | ![System](docs/screenshots/widgets/system-catppuccin-mocha.png) |
| Pomodoro | ![Pomodoro](docs/screenshots/widgets/pomodoro-catppuccin-mocha.png) | Media | ![Media](docs/screenshots/widgets/media-catppuccin-mocha.png) |
| Todo | ![Todo](docs/screenshots/widgets/todo-catppuccin-mocha.png) | Agent Status | ![Agent Status](docs/screenshots/widgets/agents-catppuccin-mocha.png) |
| Date | ![Date](docs/screenshots/widgets/date-catppuccin-mocha.png) | Volume | ![Volume](docs/screenshots/widgets/volume-catppuccin-mocha.png) |

The same widgets in the glass look (Catppuccin Mocha over the bundled Ember wallpaper):

| | | |
|---|---|---|
| ![Clock, glass](docs/screenshots/widgets/clock-glass.png) | ![Calendar, glass](docs/screenshots/widgets/calendar-glass.png) | ![Weather, glass](docs/screenshots/widgets/weather-glass.png) |
| ![System, glass](docs/screenshots/widgets/system-glass.png) | ![Pomodoro, glass](docs/screenshots/widgets/pomodoro-glass.png) | ![Media, glass](docs/screenshots/widgets/media-glass.png) |
| ![Todo, glass](docs/screenshots/widgets/todo-glass.png) | ![Agent Status, glass](docs/screenshots/widgets/agents-glass.png) | ![Date, glass](docs/screenshots/widgets/date-glass.png) |
| ![Volume, glass](docs/screenshots/widgets/volume-glass.png) | | |

Every widget in all four themes and the glass look, and each preset per theme, is in [docs/screenshots](docs/screenshots). They are generated by `pnpm screenshots` from a demo backend with made-up data (open `/?demo&theme=nord` in `pnpm dev` to try it).

## Install

Details and troubleshooting: [docs/install.md](docs/install.md).

- **Windows**: NSIS installer (`.exe`, per user) or MSI from [Releases](https://github.com/kotilo-dev/kotilo-deck/releases). Code-signed after v1.4.1 (see [Code signing policy](#code-signing-policy)).
- **winget**: `winget install Kotilo.KotiloDeck`.
- **Linux AppImage**: download, `chmod +x`, run.
- **Linux .deb**: `sudo apt install ./kotilo-deck_*.deb` on Debian/Ubuntu.
- **Flatpak**: sandboxed build for any distribution.

## Hardware ideas

- **7" to 15" USB-C portable display** next to or below your main monitor. 1024×600 and 1920×1080 are both first-class layouts; one USB-C cable carries video and touch.
- **An old tablet or phone** in browser mode: enable *Tablet / LAN mode* in Settings and scan the QR code. No app to install.
- **Portrait mounts**: on a vertical display the grid becomes 4×8 automatically, which suits a monitor arm or a stand beside a laptop.
- A small always-on screen loves the burn-in options: turn on pixel shift and the night dim schedule.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `E` | Edit mode (move, resize, add, remove widgets); `Esc` leaves it |
| `Ctrl+Alt+K` | Show / hide the deck (global, configurable) |
| `Ctrl+Alt+←` / `Ctrl+Alt+→` | Previous / next workspace (global) |
| `Ctrl+,` | Settings |
| `Ctrl+Z` | Undo, while an undo toast is showing |

## Privacy

No account, no cloud, no telemetry. Kotilo Deck only goes online for:

- **Weather**: Open-Meteo forecast and city search, for the locations you add.
- **Calendar**: the ICS feed URLs you add.
- **Updates**: the release manifest on GitHub (daily; can be turned off).

The companion server and tablet mode listen on your machine / local network only. Settings, workspaces and todos stay in `~/.kotilo/deck/`.

## Develop

Requirements: Node 22+, pnpm 10, Rust stable, and the [Tauri 2 prerequisites](https://tauri.app/start/prerequisites/) for your OS (WebView2 + MSVC build tools on Windows).

```bash
pnpm install
pnpm tauri dev
```

| Command | What it does |
|---|---|
| `pnpm tauri dev` | Run the app with hot reload |
| `pnpm dev` | Browser preview only; add `?demo` for the in-memory demo backend |
| `pnpm test` | Frontend unit tests (Vitest) |
| `pnpm lint` | Hex-colour lint + `svelte-check` |
| `pnpm screenshots` | Regenerate `docs/screenshots` (Playwright: `pnpm exec playwright install chromium` once) |
| `cargo test` (in `src-tauri/`) | Backend tests |
| `pnpm tauri build` | Release build and installers |

## Docs

- [docs/install.md](docs/install.md): installing on Windows and Linux
- [docs/plugin-api.md](docs/plugin-api.md): writing widget plugins
- [protocol.md](protocol.md): Kotilo desktop companion protocol
- [docs/releasing.md](docs/releasing.md): cutting a release
- [SPEC.md](SPEC.md): product specification
- [docs/design/DESIGN.md](docs/design/DESIGN.md): UI design handoff
- [ARCHITECTURE.md](ARCHITECTURE.md): module map and contracts
- [DECISIONS.md](DECISIONS.md): defaults chosen along the way
- [CHANGELOG.md](CHANGELOG.md)

## Code signing policy

Windows releases after v1.4.1 are signed with a Certum Open Source Code Signing certificate issued to "Open Source Developer MUSTAFA SADIK" (issuer: Certum Code Signing 2021 CA), with an RFC 3161 timestamp so signatures stay valid after the certificate expires. Releases up to and including v1.4.1 are unsigned. Linux packages are not code-signed; every in-app update, on Windows and Linux, is checked against the Kotilo Deck update key (minisign).

- **What is signed:** every executable in the Windows installers: the NSIS installer and its uninstaller, the MSI, `kotilo-deck.exe` and the installer's NSIS plugins.
- **Builds:** a `v*` tag runs the release workflow on GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)), which builds all platforms and a draft release. The Windows installers are then rebuilt from the same tagged commit on the maintainer's machine and signed there ([`scripts/release-windows-signed.ps1`](scripts/release-windows-signed.ps1)), because the certificate's key lives in Certum's cloud (SimplySign) and is unlocked with a one-time code from the maintainer's phone. The script refuses to upload unless the tree matches the tag exactly, and checks every signed file before it replaces the draft's unsigned Windows assets.
- **Committers and reviewers:** [@xmsadik](https://github.com/xmsadik). Changes from other contributors are reviewed by a committer before they are merged.
- **Approvers:** [@xmsadik](https://github.com/xmsadik) is the only person who can sign; each signing session needs the one-time code from the phone.
- **Team security:** everyone with write access to the repository uses multi-factor authentication; the signing key never leaves Certum's cloud service and is not a CI secret.

**Privacy:** this program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. The exceptions are listed under [Privacy](#privacy).

## License

[MIT](LICENSE)
