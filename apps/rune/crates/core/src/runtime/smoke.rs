//! Headless live end-to-end smoke test for `--smoke-test`.

use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tracing::info;

use crate::api::client::UsineClient;
use crate::api::sse::wait_for_initial_change_notice;
use crate::bootstrap::ensure_essential_instance;
use crate::config::{
    DesktopPaths, LaunchOptions, PersistedConfig, ServerCompatibility,
    discover_server_entry_for_instance, pick_loopback_port, resolve_instance_dir,
};
use crate::server::{ManagedServer, ServerLaunchSpec};
use crate::shell_env::load_runtime_env;
use crate::version_gate::{API_CONTRACT, CLIENT_VERSION, evaluate_versions, version_header};

const SSE_INITIAL_TIMEOUT: Duration = Duration::from_secs(5);

/// The exit code of a server that stopped on a stop request.
const STOPPED_EXIT_CODE: i32 = 130;

/// Load outcome for one bundled or declared plugin reported by `GET /api/configuration/plugins`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokePluginSummary {
    pub name: String,
    pub bundled: bool,
    pub package: String,
    pub load: String,
    pub reason: Option<String>,
}

/// Structured JSON summary printed to stdout by [`run_smoke_test`].
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokeTestSummary {
    pub ok: bool,
    pub instance_dir: PathBuf,
    pub server_entry: Option<PathBuf>,
    pub port: u16,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub web_pages: String,
    pub overview_state: String,
    pub projects: usize,
    pub loops: usize,
    pub needs_you: usize,
    pub running_attempts: usize,
    pub workers: usize,
    pub plugins: Vec<SmokePluginSummary>,
    pub sse_revision: u64,
    pub sse_reset: bool,
    pub server_exited: bool,
    pub exit_status: Option<String>,
}

/// Runs a live end-to-end check against a real local `@usine/server` process.
///
/// Bootstraps essential mode, starts `@usine/server`, verifies `/api/ready`,
/// `GET /api/overview` (`webPages == "essential"`), `GET /api/desk`, and initial SSE frame
/// delivery on `/api/changes` within 5 seconds, then cleanly stops the server via `SIGTERM`,
/// verifies exit, and returns the structured [`SmokeTestSummary`].
pub fn run_smoke_test(options: LaunchOptions) -> Result<SmokeTestSummary, String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|err| format!("failed to create Tokio runtime: {err}"))?;

    rt.block_on(run_smoke_test_async(options))
}

async fn run_smoke_test_async(options: LaunchOptions) -> Result<SmokeTestSummary, String> {
    if let Some(origin) = options.origin.clone() {
        let token = options
            .resolve_remote_token()
            .map_err(|err| format!("failed to read remote token: {err}"))?
            .ok_or_else(|| "USINE_TOKEN (or --token-file) is required with --origin".to_owned())?;
        let public = UsineClient::new_public(&origin).map_err(|err| err.to_string())?;
        let client_version = smoke_version(&public, options.allow_version_mismatch).await?;
        let client = public
            .with_device_token(token)
            .map_err(|err| format!("failed to build remote client: {err}"))?
            .with_client_version(client_version);
        let session = client
            .verify_session()
            .await
            .map_err(|err| format!("GET /api/auth/session failed: {err}"))?;
        if let Some(refusal) = session.refusal {
            return Err(format!("session refused: {refusal}"));
        }
        let verified = verify_live_client(&client, false).await?;
        return Ok(SmokeTestSummary {
            ok: true,
            instance_dir: PathBuf::from(&origin),
            server_entry: None,
            port: 0,
            pid: None,
            version: None,
            web_pages: verified.web_pages,
            overview_state: verified.overview_state,
            projects: verified.projects,
            loops: verified.loops,
            needs_you: verified.needs_you,
            running_attempts: verified.running_attempts,
            workers: verified.workers,
            plugins: verified.plugins,
            sse_revision: verified.sse_revision,
            sse_reset: verified.sse_reset,
            server_exited: true,
            exit_status: None,
        });
    }

    let paths = DesktopPaths::discover().unwrap_or_else(|_| {
        let root = std::env::temp_dir().join("usine-rune-smoke");
        DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        )
    });

    let persisted = PersistedConfig::load_or_default(&paths.config_file);
    let instance_dir = resolve_instance_dir(&options, &persisted, &paths);

    let _bootstrap = ensure_essential_instance(&instance_dir)
        .map_err(|err| format!("bootstrap failed: {err}"))?;

    let env = load_runtime_env(&paths.env_cache_file).await;
    let compat = ServerCompatibility {
        client_version: CLIENT_VERSION,
        client_contract: API_CONTRACT,
        supported_api_major: None,
        allow_version_mismatch: options.allow_version_mismatch,
    };
    let server_entry = discover_server_entry_for_instance(
        options.server_entry.as_deref(),
        Some(&instance_dir),
        &env,
        compat,
    )
    .map_err(|err| format!("server discovery failed: {err}"))?;
    let server_entry_path = server_entry.path().to_path_buf();
    let port = pick_loopback_port(options.preferred_port)
        .map_err(|err| format!("port allocation failed: {err}"))?;

    let spec = ServerLaunchSpec::for_server_entry(
        server_entry,
        instance_dir.clone(),
        port,
        env,
        paths.server_log_file.clone(),
    )
    .map_err(|err| format!("node lookup failed: {err}"))?
    .with_allow_volatile_instance();

    info!(
        instance_dir = %instance_dir.display(),
        port,
        "Starting live smoke test against @usine/server"
    );
    let server = ManagedServer::start(spec, None)
        .await
        .map_err(|err| format!("server startup failed: {err}"))?;

    let pid = server.pid();
    let version = server.version().map(ToOwned::to_owned);
    let base_url = server.base_url().to_owned();
    let admin_token = server.admin_token().to_owned();

    let probe_result =
        verify_live_endpoints(&base_url, &admin_token, options.allow_version_mismatch).await;

    // Always terminate the managed server cleanly before returning.
    let exit_status = server.stop_with_status().await;
    let verified = probe_result?;
    // A server that is killed, because it takes no stop request, ends in another way.
    let server_exited = exit_status.and_then(|status| status.code()) == Some(STOPPED_EXIT_CODE);
    if !server_exited {
        return Err(format!(
            "the managed server didn't stop when asked: {exit_status:?}"
        ));
    }

    Ok(SmokeTestSummary {
        ok: true,
        instance_dir,
        server_entry: Some(server_entry_path),
        port,
        pid,
        version,
        web_pages: verified.web_pages,
        overview_state: verified.overview_state,
        projects: verified.projects,
        loops: verified.loops,
        needs_you: verified.needs_you,
        running_attempts: verified.running_attempts,
        workers: verified.workers,
        plugins: verified.plugins,
        sse_revision: verified.sse_revision,
        sse_reset: verified.sse_reset,
        server_exited,
        exit_status: exit_status.map(|status| status.to_string()),
    })
}

struct VerifiedLiveState {
    web_pages: String,
    overview_state: String,
    projects: usize,
    loops: usize,
    needs_you: usize,
    running_attempts: usize,
    workers: usize,
    plugins: Vec<SmokePluginSummary>,
    sse_revision: u64,
    sse_reset: bool,
}

async fn smoke_version(
    public: &UsineClient,
    allow_mismatch: bool,
) -> Result<Option<String>, String> {
    if allow_mismatch {
        return Ok(None);
    }
    let versions = public
        .versions()
        .await
        .map_err(|err| format!("GET /api/versions failed: {err}"))?;
    let gate = evaluate_versions(&versions, CLIENT_VERSION, API_CONTRACT, None, None, false);
    if let Some(message) = gate.detail_message() {
        return Err(message);
    }
    Ok(Some(
        version_header(&versions, CLIENT_VERSION, API_CONTRACT).to_owned(),
    ))
}

async fn verify_live_endpoints(
    base_url: &str,
    admin_token: &str,
    allow_mismatch: bool,
) -> Result<VerifiedLiveState, String> {
    let public = UsineClient::new_public(base_url).map_err(|err| err.to_string())?;
    let client_version = smoke_version(&public, allow_mismatch).await?;
    let client = UsineClient::new(base_url, admin_token)
        .map_err(|err| format!("failed to build loopback client: {err}"))?
        .with_client_version(client_version);
    verify_live_client(&client, true).await
}

async fn verify_live_client(
    client: &UsineClient,
    require_essential: bool,
) -> Result<VerifiedLiveState, String> {
    if require_essential {
        let ready = client
            .ready()
            .await
            .map_err(|err| format!("GET /api/ready failed: {err}"))?;
        if !ready.ok {
            return Err("GET /api/ready returned ok=false".to_owned());
        }
    }

    let overview = client
        .overview()
        .await
        .map_err(|err| format!("GET /api/overview failed: {err}"))?;
    let web_pages = overview.web_pages().to_owned();
    if require_essential && !matches!(web_pages.as_str(), "all" | "essential") {
        return Err(format!(
            "expected overview.webPages to be \"all\" or \"essential\", got \"{web_pages}\""
        ));
    }
    let overview_state = if overview.is_needs_setup() {
        "NeedsSetup".to_owned()
    } else {
        "Ready".to_owned()
    };

    let desk = client
        .desk()
        .await
        .map_err(|err| format!("GET /api/desk failed: {err}"))?;

    let plugins_view = client
        .configuration_plugins()
        .await
        .map_err(|err| format!("GET /api/configuration/plugins failed: {err}"))?;
    let plugins: Vec<SmokePluginSummary> = plugins_view
        .plugins
        .into_iter()
        .map(|plugin| SmokePluginSummary {
            name: plugin.name,
            bundled: plugin.bundled,
            package: plugin.package,
            load: plugin.load,
            reason: plugin.reason,
        })
        .collect();
    if require_essential {
        let failures: Vec<String> = plugins
            .iter()
            .filter(|plugin| plugin.load != "Loaded")
            .map(|plugin| match plugin.reason.as_deref() {
                Some(reason) => {
                    format!(
                        "{} ({}): {} ({reason})",
                        plugin.name, plugin.package, plugin.load
                    )
                }
                None => format!("{} ({}): {}", plugin.name, plugin.package, plugin.load),
            })
            .collect();
        if !failures.is_empty() {
            return Err(format!(
                "one or more plugins failed to load: {}",
                failures.join("; ")
            ));
        }
    }

    let notice = wait_for_initial_change_notice(client, SSE_INITIAL_TIMEOUT)
        .await
        .map_err(|err| format!("SSE /api/changes verification failed: {err}"))?;

    Ok(VerifiedLiveState {
        web_pages,
        overview_state,
        projects: overview.projects().len(),
        loops: overview.loops().len(),
        needs_you: overview.needs_you().len(),
        running_attempts: desk.running.len(),
        workers: desk.workers.len(),
        plugins,
        sse_revision: notice.revision,
        sse_reset: notice.reset,
    })
}
