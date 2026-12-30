pub mod platform;

mod companion;
mod crash;
mod files;
mod hotkeys;
mod i18n;
mod idle;
mod lan;
mod logging;
mod migrations;
mod paths;
mod plugins;
mod settings;
mod settings_window;
mod startup;
mod transfer;
mod tray;
mod update;
mod widgets;
mod window;
mod workspace;

use platform::Capability;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;

/// Capabilities the current OS provides; widgets needing a missing one render "Not available on this OS".
#[tauri::command]
fn platform_capabilities() -> Vec<Capability> {
    platform::current().capabilities()
}

pub fn run() {
    logging::init();
    // Phase 5: crash logs; installed before anything else can panic.
    crash::install();
    if paths::data_dir_override().is_some() {
        tracing::info!("data folder overridden by {}", paths::DATA_DIR_ENV);
    }
    let mut builder = tauri::Builder::default();
    // Must be first: a second launch focuses the running deck and exits. A deck started on
    // its own data folder (`KOTILO_DECK_DATA_DIR`, the soak run) shares no state with the
    // user's deck, so it may run beside it.
    if paths::data_dir_override().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show(app)
        }));
    }
    let builder = builder
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        // Phase 4 auto-update: driven from `update.rs`, no JS API is used.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Phase 4 widget plugins: files served to sandboxed iframes (docs/plugin-api.md).
        .manage(plugins::Plugins::default())
        .register_asynchronous_uri_scheme_protocol(plugins::SCHEME, plugins::protocol);
    let app = startup::manage(builder)
        .setup(startup::setup)
        .on_page_load(|webview, payload| {
            // Ref-counted subscriptions belong to the deck page; the settings window
            // loading must not reset them.
            if payload.event() == PageLoadEvent::Started && webview.label() == window::DECK_LABEL {
                webview.state::<widgets::system::Sampler>().reset();
                webview.state::<widgets::audio::AudioHub>().reset();
                webview.state::<widgets::mic::MicHub>().reset();
                webview.state::<widgets::media::MediaHub>().reset();
                webview.state::<idle::IdleWatcher>().reset();
            }
        })
        .invoke_handler(tauri::generate_handler![
            platform_capabilities,
            settings::settings_get,
            settings::settings_set,
            workspace::workspace_list,
            workspace::workspace_save,
            workspace::workspace_delete,
            window::monitor_list,
            window::monitor_current,
            window::monitor_select,
            tray::tray_set_workspaces,
            widgets::system::system_info,
            widgets::system::system_subscribe,
            widgets::system::system_unsubscribe,
            widgets::system::system_top_processes,
            idle::idle_subscribe,
            idle::idle_unsubscribe,
            idle::idle_supported,
            widgets::weather::weather_geocode,
            widgets::weather::weather_get,
            // Phase 2 core
            settings_window::settings_open,
            transfer::settings_export_all,
            transfer::settings_import_all,
            files::wallpaper_list,
            files::wallpaper_import,
            files::theme_user_list,
            files::file_save_as,
            files::file_open_text,
            widgets::todo::todo_list,
            widgets::todo::todo_add,
            widgets::todo::todo_update,
            widgets::todo::todo_delete,
            widgets::todo::todo_reorder,
            widgets::todo::todo_snooze,
            widgets::note::note_get,
            widgets::note::note_set,
            widgets::launcher::launcher_list,
            widgets::launcher::launcher_save,
            widgets::launcher::launcher_launch,
            widgets::launcher::launcher_pick,
            widgets::reminders::reminders_counts,
            widgets::reminders::reminders_bump,
            widgets::audio::audio_state,
            widgets::audio::audio_set_volume,
            widgets::audio::audio_set_muted,
            widgets::audio::audio_set_default_device,
            widgets::audio::audio_sessions,
            widgets::audio::audio_set_session_volume,
            widgets::audio::audio_set_session_muted,
            widgets::audio::audio_subscribe,
            widgets::audio::audio_unsubscribe,
            widgets::mic::mic_state,
            widgets::mic::mic_set_level,
            widgets::mic::mic_set_muted,
            widgets::mic::mic_set_default_device,
            widgets::mic::mic_subscribe,
            widgets::mic::mic_unsubscribe,
            widgets::media::media_state,
            widgets::media::media_control,
            widgets::media::media_seek,
            widgets::media::media_subscribe,
            widgets::media::media_unsubscribe,
            // Phase 3 calendar
            widgets::calendar::calendar_upcoming,
            widgets::calendar::calendar_refresh,
            // Phase 3: pomodoro + companion (app-wide; nothing resets on page load)
            widgets::pomodoro::pomodoro_state,
            widgets::pomodoro::pomodoro_start,
            widgets::pomodoro::pomodoro_pause,
            widgets::pomodoro::pomodoro_resume,
            widgets::pomodoro::pomodoro_skip,
            widgets::pomodoro::pomodoro_reset,
            widgets::pomodoro::pomodoro_set_task,
            widgets::pomodoro::pomodoro_today,
            companion::companion_status,
            companion::companion_snapshot,
            companion::companion_respond,
            companion::companion_open_desktop,
            // Phase 4: LAN mode, widget plugins, auto-update
            lan::lan_status,
            plugins::plugin_list,
            plugins::plugin_open_folder,
            update::update_status,
            update::update_check,
            update::update_install,
            // Phase 5: crash log + report issue (never on the LAN allowlist)
            crash::crash_last,
            crash::crash_dismiss,
            crash::log_frontend_error,
            crash::report_issue_url,
            crash::open_report_issue,
            crash::open_logs_folder,
        ])
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|handle, event| {
            if let RunEvent::Exit = event {
                startup::on_exit(handle);
            }
        }),
        Err(e) => {
            tracing::error!("Kotilo Deck failed to start: {e}");
            logging::flush();
            std::process::exit(1);
        }
    }
}
