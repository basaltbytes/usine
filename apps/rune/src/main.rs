#![forbid(unsafe_code)]

//! Native cross-platform Rust + Rune desktop client for usine.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex, OnceLock};

use rune::{
    App, AppHandle, AppSpec, Chrome, FontSmoothing, ImageCache, KeyboardDispatch, QuitCleanup, Tx,
    Waker,
};
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

use usine_rune::state::{AppState, UnknownTheme, scenes};
use usine_rune::{trial, ui};
use usine_rune_core::auth_flow::DESKTOP_URL_SCHEME;
use usine_rune_core::commands::{AppCommand, BackendEvent, EventSink};
use usine_rune_core::config::{
    DesktopPaths, LaunchOptions, PersistedConfig, display_origin_host, resolve_instance_dir,
};
use usine_rune_core::runtime::{
    QUIT_LIMIT, RuntimeHandle, run_smoke_test, start_runtime_with_headless,
};
use usine_rune_core::updater::platform::predecessor::wait_for_predecessor;
use usine_rune_core::updater::platform::run_apply_update_cli;

/// Holds the active background Tokio runtime until `@usine/server` stopped, so that
/// `App::on_quit_cleanup` (a plain `fn` pointer) and the end of the process both reach it, also
/// one after the other.
static ACTIVE_RUNTIME: OnceLock<Mutex<Option<Arc<RuntimeHandle>>>> = OnceLock::new();

fn runtime_slot() -> &'static Mutex<Option<Arc<RuntimeHandle>>> {
    ACTIVE_RUNTIME.get_or_init(|| Mutex::new(None))
}

fn active_runtime() -> Option<Arc<RuntimeHandle>> {
    match runtime_slot().lock() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

fn take_active_runtime() -> Option<Arc<RuntimeHandle>> {
    match runtime_slot().lock() {
        Ok(mut guard) => guard.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    }
}

fn store_active_runtime(handle: RuntimeHandle) {
    let previous = match runtime_slot().lock() {
        Ok(mut guard) => guard.replace(Arc::new(handle)),
        Err(poisoned) => poisoned.into_inner().replace(Arc::new(handle)),
    };
    if let Some(prev) = previous {
        prev.shutdown_and_wait();
    }
}

struct RuneEventSink {
    handle: AppHandle<AppState>,
}

impl EventSink for RuneEventSink {
    fn is_visible(&self) -> bool {
        self.handle.is_visible()
    }

    fn emit(&self, event: BackendEvent) {
        self.handle.update(move |state, tx| {
            state.apply_backend_event(event, tx);
        });
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("usine_rune=info,usine_rune_core=info,warn"));
    drop(
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_target(true)
            .with_writer(std::io::stderr)
            .try_init(),
    );
}

/// The state of the first frame, with the theme and the experimental features that the operator
/// chose. A headless run has the defaults, whatever `config.json` says.
fn themed_state(options: &LaunchOptions, gui_launch: bool) -> Result<AppState, UnknownTheme> {
    let (instance_dir, saved) = match DesktopPaths::discover() {
        Ok(paths) => {
            let persisted = PersistedConfig::load_or_default(&paths.config_file);
            let dir = resolve_instance_dir(options, &persisted, &paths);
            (dir, gui_launch.then_some(persisted))
        }
        Err(_) => {
            let dir = options.instance_dir.clone();
            (dir.unwrap_or_else(|| PathBuf::from(".")), None)
        }
    };
    let mut state = AppState::new(instance_dir, None);
    if let Some(saved) = saved {
        state.load_theme(saved.theme);
        // Before the saved tabs come back, which needs to know whether tabs are on.
        state.load_experimental(saved.experimental);
    }
    if let Some(id) = &options.theme {
        state.launch_with_theme(id)?;
    }
    Ok(state)
}

fn handle_open_url(state: &mut AppState, url: &str, tx: &mut Tx) {
    state.show_window(None);
    state.handle_incoming_url(url, tx);
}

fn register_desktop_url_scheme(
    app_handle: &AppHandle<AppState>,
    cmd_tx: tokio::sync::mpsc::UnboundedSender<AppCommand>,
) {
    let reg = app_handle.register_url_scheme(DESKTOP_URL_SCHEME);
    let thread_tx = cmd_tx.clone();
    let spawned = std::thread::Builder::new()
        .name("usine-url-scheme".to_owned())
        .spawn(move || {
            let registered = match tokio::runtime::Builder::new_current_thread().build() {
                Ok(rt) => match rt.block_on(reg) {
                    Ok(()) => {
                        info!(
                            scheme = DESKTOP_URL_SCHEME,
                            registered = true,
                            "Registered desktop URL scheme"
                        );
                        true
                    }
                    Err(err) => {
                        info!(
                            scheme = DESKTOP_URL_SCHEME,
                            registered = false,
                            reason = %err,
                            "Desktop URL scheme registration unavailable; falling back to loopback"
                        );
                        false
                    }
                },
                Err(err) => {
                    warn!(
                        error = %err,
                        "Could not start runtime for desktop URL scheme registration"
                    );
                    false
                }
            };
            if let Err(err) = thread_tx.send(AppCommand::SetUrlSchemeRegistered(registered)) {
                warn!(
                    error = %err,
                    "Failed to send URL scheme registration status to backend runtime"
                );
            }
        });
    if let Err(err) = spawned {
        warn!(error = %err, "Could not spawn desktop URL scheme registration thread");
        if let Err(send_err) = cmd_tx.send(AppCommand::SetUrlSchemeRegistered(false)) {
            warn!(
                error = %send_err,
                "Failed to report fallback URL scheme status to backend runtime"
            );
        }
    }
}

fn handle_quit_cleanup(state: &mut AppState, cleanup: QuitCleanup, _tx: &mut Tx) {
    state.on_quitting();
    let spawned = std::thread::Builder::new()
        .name("usine-rune-shutdown".to_owned())
        .spawn(move || {
            stop_for_quit();
            cleanup.finish();
        });
    if let Err(err) = spawned {
        warn!(error = %err, "Could not spawn shutdown thread; stopping inline");
        stop_for_quit();
    }
}

/// Stops the managed server with its whole handover. The runtime stays in its slot meanwhile, where
/// the end of the session finds it.
fn stop_for_quit() {
    if let Some(runtime) = active_runtime() {
        info!("Shutting down managed local usine server before quit");
        runtime.shutdown_and_wait();
        drop(take_active_runtime());
    }
    rune::release_instance();
}

/// Stops the managed server within seconds, also when a quit already waits for it. After a quit it
/// finds nothing to stop.
fn stop_for_session_end() {
    if let Some(runtime) = take_active_runtime() {
        info!("Stopping the managed local usine server as the process ends");
        // No window can show a wait, and the system can end the process at any moment.
        runtime.end_session();
    }
    rune::release_instance();
}

struct RuntimeShutdownGuard;

impl Drop for RuntimeShutdownGuard {
    fn drop(&mut self) {
        stop_for_session_end();
    }
}

/// Stops the managed server however the app ends. `last_step` registers what runs last before the
/// process ends, as [`rune::fast_exit`] does.
///
/// Rune ends the process without returning from `run`, also at the end of the session, which skips
/// or cuts the cleanup of a quit. The guard covers a panic and a failed start.
fn stop_server_at_exit(
    app: App<AppState>,
    last_step: impl FnOnce(fn()),
) -> (App<AppState>, RuntimeShutdownGuard) {
    last_step(stop_for_session_end);
    let app = app.on_quit_cleanup(QUIT_LIMIT, handle_quit_cleanup);
    (app, RuntimeShutdownGuard)
}

const DEFAULT_WINDOW_SIZE: (f32, f32) = (1360.0, 860.0);
const MIN_WINDOW_SIZE: (f32, f32) = (960.0, 620.0);
const MAX_WINDOW_SIZE: (f32, f32) = (4096.0, 4096.0);

fn is_headless_cli_arg(arg: &str) -> bool {
    matches!(
        arg,
        "--list-scenes" | "--snap" | "--tree" | "--trace" | "--probe" | "--bench" | "--help" | "-h"
    ) || arg.starts_with("--snap=")
        || arg.starts_with("--tree=")
        || arg.starts_with("--trace=")
        || arg.starts_with("--probe=")
        || arg.starts_with("--bench=")
}

fn is_gui_launch(raw_args: &[String]) -> bool {
    !raw_args.iter().any(|arg| is_headless_cli_arg(arg)) && !rune::is_headless()
}

fn clamp_initial_window_size(saved: Option<(f32, f32)>) -> (f32, f32) {
    match saved {
        Some((w, h)) if w.is_finite() && h.is_finite() => (
            w.clamp(MIN_WINDOW_SIZE.0, MAX_WINDOW_SIZE.0),
            h.clamp(MIN_WINDOW_SIZE.1, MAX_WINDOW_SIZE.1),
        ),
        _ => DEFAULT_WINDOW_SIZE,
    }
}

fn init_empty_state() -> AppState {
    AppState::new(PathBuf::from("."), None)
}

fn setup_app_state(state: &mut AppState, waker: Waker) {
    state.init_avatar_cache(ImageCache::new(waker.clone()));
    let paths = DesktopPaths::discover().ok();
    let blocked_file = paths.map(|paths| paths.blocked_plugin_file);
    state.desktop_plugins.attach(waker, blocked_file);
}

/// Has the app hear what happens to its window.
fn with_window_events(app: App<AppState>) -> App<AppState> {
    app.on_visibility(|state, visible, _| state.on_window_visibility(visible))
        .on_close_request(AppState::on_close_request)
        .on_quit_request_with_reason(AppState::on_quit_request)
        .on_focus(AppState::on_window_focus)
        .on_key_up_capture(ui::on_key_up)
        .on_frame_drawn(ui::on_frame_drawn)
        .on_rest(AppState::on_rest)
}

fn main() -> ExitCode {
    init_tracing();

    // A trial needs nothing of what follows.
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(ended) = trial::run_trial(&raw_args) {
        return ended;
    }

    if let Err(err) = wait_for_predecessor() {
        warn!(error = %err, "Failed to wait for the app that this one replaces");
    }

    // Check `--smoke-test` directly from raw args so headless live E2E smoke runs never touch
    // Rune's windowing/GPU layer or consume Rune tooling flags.
    if raw_args.iter().any(|arg| arg == "--smoke-test") {
        let options = match LaunchOptions::parse_args(&raw_args) {
            Ok(opts) => opts,
            Err(err) => {
                error!(error = %err, "Invalid command-line arguments");
                eprintln!("usine-rune: {err}");
                return ExitCode::from(2);
            }
        };
        return match run_smoke_test(options) {
            Ok(summary) => {
                if let Ok(json) = serde_json::to_string_pretty(&summary) {
                    println!("{json}");
                }
                ExitCode::SUCCESS
            }
            Err(err) => {
                error!(error = %err, "Smoke test failed");
                eprintln!("smoke test failed: {err}");
                ExitCode::FAILURE
            }
        };
    }

    // Handle detached `--apply-update` / `--apply-linux-update` helper invocations before
    // single-instance locking, GPU prewarm, or `LaunchOptions::parse_args`.
    if let Some(result) = run_apply_update_cli(&raw_args) {
        return match result {
            Ok(()) => {
                info!("Applied staged desktop update successfully");
                ExitCode::SUCCESS
            }
            Err(err) => {
                error!(error = %err, "Failed to apply staged desktop update");
                eprintln!("apply update failed: {err}");
                ExitCode::FAILURE
            }
        };
    }

    let gui_launch = is_gui_launch(&raw_args);
    if gui_launch {
        rune::url_schemes([DESKTOP_URL_SCHEME]);
        if !rune::single_instance("dev.usine.desktop") {
            return ExitCode::SUCCESS;
        }
        rune::prewarm_gpu();
        drop(rune_notify::register(&rune_notify::Identity::new(
            "dev.usine.desktop",
            "usine",
        )));
    }

    // Parse remaining app options via Rune's `extra_args()` (which strips Rune tooling flags
    // in debug/tooling builds and passes every argument through untouched in release builds).
    let options = match LaunchOptions::parse_args(rune::extra_args()) {
        Ok(opts) => opts,
        Err(err) => {
            error!(error = %err, "Invalid command-line arguments");
            eprintln!("usine-rune: {err}");
            return ExitCode::from(2);
        }
    };
    let initial_state = match themed_state(&options, gui_launch) {
        Ok(state) => state,
        Err(err) => {
            error!(error = %err, "Invalid command-line arguments");
            eprintln!("usine-rune: {err}");
            return ExitCode::from(2);
        }
    };
    let initial_size = if gui_launch {
        clamp_initial_window_size(rune_mac::saved_size("usine-main"))
    } else {
        DEFAULT_WINDOW_SIZE
    };

    let spec = AppSpec {
        min_size: Some(MIN_WINDOW_SIZE),
        scenes: scenes(),
        families: (
            "Inter",
            "JetBrains Mono, JetBrainsMonoNL Nerd Font, JetBrainsMono Nerd Font, ui-monospace",
        ),
        setup: Some(setup_app_state),
        poll: Some(ui::live_clock::poll_live_timers),
        on_key: Some(ui::on_key),
        ..AppSpec::new("usine", initial_size, init_empty_state, ui::view)
    };

    let (app, _shutdown_guard) = stop_server_at_exit(App::new(spec), rune::fast_exit);
    let app_handle = app.handle();
    let launch_options = options.clone();
    let started = std::cell::Cell::new(false);

    let chrome = Chrome {
        full_size_content: true,
        traffic_lights: Some((16.0, 17.0)),
        drag_regions: true,
    };

    let initial_origin = options.origin.clone();
    let no_plugins = options.no_plugins;
    let explicit_cli_target = options.origin.is_some() || options.instance_dir.is_some();
    let color_scheme = initial_state.color_scheme();
    with_window_events(app.init(move || {
        let mut state = initial_state;
        state.explicit_cli_target = explicit_cli_target;
        if no_plugins {
            state.desktop_plugins.leave_out();
        }
        if let Some(origin) = initial_origin {
            state.server.remote_origin = Some(display_origin_host(&origin));
            state.server.url = Some(origin);
        }
        state
    }))
    // Rune picks the target of a press when the press arrives. The view that a key asked for is
    // there by then, also when no frame was drawn in between.
    .keyboard_dispatch(KeyboardDispatch::Immediate)
    // `on_key` also gets Ctrl or Command before a click with it.
    .modifier_keys()
    .on_open_url(handle_open_url)
    .ambient_fps(30.0)
    .unfocused_fps(12.0)
    .chrome(chrome)
    .color_scheme(color_scheme)
    .font_smoothing(FontSmoothing::Off)
    .standard_menus()
    .recover_panics(true)
    .on_ready(move |window| {
        if started.replace(true) {
            return;
        }
        if gui_launch {
            let click_handle = app_handle.clone();
            rune_notify::on_click(move |click| {
                click_handle.update(move |state, tx| state.handle_notification_click(click, tx));
            });
        }
        let sink = Arc::new(RuneEventSink {
            handle: app_handle.clone(),
        });
        let runtime = start_runtime_with_headless(launch_options.clone(), sink, !gui_launch);
        let cmd_tx = runtime.sender();
        let handover_skip = runtime.handover_skip();
        if gui_launch {
            register_desktop_url_scheme(&app_handle, cmd_tx.clone());
        }
        store_active_runtime(runtime);
        let window = window.clone();
        let icon_handle = gui_launch.then(|| app_handle.clone());
        app_handle.update(move |state, tx| {
            tx.instant();
            state.attach_window(window, icon_handle);
            state.set_cmd_tx(cmd_tx);
            state.set_handover_skip(handover_skip);
        });
    })
    .on_quit(|state, tx| {
        state.remember_run();
        state.flush_comments();
        state.save_workspace_on_screen(tx);
    })
    .keep_visible_during_quit_cleanup(true)
    .run();

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::TcpStream;
    use std::sync::{Arc, mpsc};
    use std::time::{Duration, Instant};

    use usine_rune_core::commands::{BackendEvent, EventSink, ServerPhase};
    use usine_rune_core::config::{DesktopPaths, LaunchOptions};
    use usine_rune_core::keychain::MemorySecretStore;
    use usine_rune_core::runtime::start_isolated_runtime;

    use rune::{App, AppSpec, Env, QuitReason, Tx};

    use super::{
        AppState, DEFAULT_WINDOW_SIZE, MAX_WINDOW_SIZE, MIN_WINDOW_SIZE, clamp_initial_window_size,
        init_empty_state, is_headless_cli_arg, stop_server_at_exit, store_active_runtime, ui,
        with_window_events,
    };

    /// Reports the port of the server once it is ready.
    struct ReadyPort(mpsc::Sender<u16>);

    impl EventSink for ReadyPort {
        fn emit(&self, event: BackendEvent) {
            if let BackendEvent::ServerStatusChanged(server) = event
                && server.phase == ServerPhase::Ready
                && let Some(port) = server.port
            {
                // The test reads only the first one.
                self.0.send(port).ok();
            }
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Ending {
        Session,
        SessionDuringQuit,
        Unwinding,
    }

    /// Catches a logout that waits a minute for a server that doesn't end, and one that leaves the
    /// server behind, also while a quit already waits for it. A panic must not leave it behind
    /// either. One test, because all share the runtime of the app.
    #[test]
    fn the_end_of_the_session_stops_a_stuck_server_within_seconds() {
        for ending in [
            Ending::Session,
            Ending::SessionDuringQuit,
            Ending::Unwinding,
        ] {
            end_over_a_stuck_server(ending);
        }
    }

    fn end_over_a_stuck_server(ending: Ending) {
        let folder = tempfile::tempdir().expect("folder");
        let path = |name: &str| folder.path().join(name);
        let entry = path("server.cjs");
        let server = include_str!("../tests/fixtures/stopping-server.cjs");
        fs::write(&entry, server).expect("server");
        fs::create_dir(path("instance")).expect("instance folder");
        fs::write(path("instance/handover"), "ignore").expect("handover");
        let (sink, ready) = mpsc::channel();
        store_active_runtime(start_isolated_runtime(
            LaunchOptions {
                instance_dir: Some(path("instance")),
                server_entry: Some(entry),
                // The default port can belong to the server of a test that runs at the same time.
                preferred_port: 0,
                allow_version_mismatch: true,
                ..LaunchOptions::default()
            },
            Arc::new(ReadyPort(sink)),
            Arc::new(MemorySecretStore::persistent()),
            DesktopPaths::from_roots(path("config"), path("cache"), path("data"), path("home")),
        ));
        let port = ready
            .recv_timeout(Duration::from_secs(30))
            .expect("a ready server");
        let requests = || fs::read_to_string(path("instance/signals")).unwrap_or_default();

        let spec = AppSpec::new("usine", DEFAULT_WINDOW_SIZE, init_empty_state, ui::view);
        let mut last_step = None;
        let (app, guard) = stop_server_at_exit(App::new(spec), |last| last_step = Some(last));
        let mut app = app.headless_runtime(DEFAULT_WINDOW_SIZE, Env::default());
        if ending == Ending::SessionDuringQuit {
            app.request_quit(QuitReason::User);
            let deadline = Instant::now() + Duration::from_secs(30);
            while requests() != "1" {
                assert!(
                    Instant::now() < deadline,
                    "the quit asks the server to stop"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let started = Instant::now();
        // A session that ends drops nothing, so the guard lives until the server is checked.
        let _undropped = if ending == Ending::Unwinding {
            drop(guard);
            None
        } else {
            app.request_quit(QuitReason::SessionEnd);
            last_step.expect("a last step")();
            Some(guard)
        };
        let took = started.elapsed();
        assert!(took < Duration::from_secs(20), "{ending:?}: {took:?}");
        assert_eq!(requests(), "2", "{ending:?}");
        assert!(
            TcpStream::connect(("127.0.0.1", port)).is_err(),
            "{ending:?}: the server still runs"
        );
    }

    /// Catches an app that never frees what its scripts left behind, because its window doesn't
    /// tell it that it rests.
    #[test]
    fn a_window_at_rest_tells_the_app() {
        let spec = AppSpec::new("usine", DEFAULT_WINDOW_SIZE, init_empty_state, ui::view);
        let app = with_window_events(App::new(spec));
        let told = app.on_rest.expect("a callback");
        assert!(std::ptr::fn_addr_eq(
            told,
            AppState::on_rest as fn(&mut AppState, &mut Tx) -> bool
        ));
    }

    #[test]
    fn clamp_initial_window_size_enforces_bounds_and_defaults() {
        assert_eq!(clamp_initial_window_size(None), DEFAULT_WINDOW_SIZE);
        assert_eq!(
            clamp_initial_window_size(Some((1440.0, 900.0))),
            (1440.0, 900.0)
        );
        assert_eq!(
            clamp_initial_window_size(Some((400.0, 300.0))),
            MIN_WINDOW_SIZE
        );
        assert_eq!(
            clamp_initial_window_size(Some((9000.0, 8000.0))),
            MAX_WINDOW_SIZE
        );
        assert_eq!(
            clamp_initial_window_size(Some((f32::NAN, 800.0))),
            DEFAULT_WINDOW_SIZE
        );
        assert_eq!(
            clamp_initial_window_size(Some((1200.0, f32::INFINITY))),
            DEFAULT_WINDOW_SIZE
        );
    }

    #[test]
    fn headless_cli_arg_detection_matches_tooling_flags() {
        for flag in [
            "--list-scenes",
            "--snap",
            "--snap=out.png",
            "--tree",
            "--tree=out.txt",
            "--trace",
            "--trace=out.json",
            "--probe",
            "--probe=foo",
            "--bench",
            "--bench=scroll",
            "--help",
            "-h",
        ] {
            assert!(is_headless_cli_arg(flag), "expected headless flag: {flag}");
        }
        for flag in [
            "--instance-dir",
            "/tmp/usine",
            "--origin",
            "http://127.0.0.1:4190",
        ] {
            assert!(
                !is_headless_cli_arg(flag),
                "unexpected headless flag: {flag}"
            );
        }
    }
}
