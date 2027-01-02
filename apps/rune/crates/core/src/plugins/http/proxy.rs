//! The proxy for the requests that scripts send to other computers: the one of the environment
//! variables, or else the one in the settings of macOS or Windows.
//!
//! `reqwest` reads only the environment variables. Its feature `system-proxy` would change every
//! client of the app, also the ones for the instance and for updates.

#[cfg(test)]
mod tests;

use reqwest::{NoProxy, Proxy, Url};
use tracing::{info, warn};

/// How Windows writes the hosts without a dot, such as `build`.
const SHORT_NAMES: &str = "<local>";

/// A proxy for `https` addresses, the only ones that leave this computer, as its source has it.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct HttpsProxy {
    address: String,
    bypass: Bypass,
    /// The ranges of addresses that don't use it, in the form of `NO_PROXY`.
    networks: Vec<String>,
}

/// The proxy that requests to other computers use.
pub(super) struct ChosenProxy {
    pub proxy: Proxy,
    pub bypass: Bypass,
}

/// The hosts that the settings of the system reach without the proxy. Each entry is
/// [`SHORT_NAMES`], or a pattern for the whole host, in which `*` is any text. In `NO_PROXY`, a name
/// also covers its subdomains, and `*` works only alone.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Bypass(Vec<String>);

impl Bypass {
    #[cfg(any(test, target_os = "macos", windows))]
    fn new<'a>(entries: impl IntoIterator<Item = &'a str>) -> Self {
        let entries = entries.into_iter().map(without_brackets);
        Self(entries.map(str::to_lowercase).collect())
    }

    pub(super) fn has(&self, url: &Url) -> bool {
        let host = without_brackets(url.host_str().unwrap_or_default());
        self.0.iter().any(|entry| match entry.as_str() {
            SHORT_NAMES => url.domain().is_some_and(|name| !name.contains('.')),
            pattern => matches(pattern, host),
        })
    }
}

/// Takes the brackets off an IPv6 address, which the settings can have with or without them.
fn without_brackets(host: &str) -> &str {
    let inside = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'));
    inside.unwrap_or(host)
}

fn matches(pattern: &str, host: &str) -> bool {
    let Some((start, rest)) = pattern.split_once('*') else {
        return pattern == host;
    };
    let (middle, end) = rest.rsplit_once('*').unwrap_or(("", rest));
    let Some(after_start) = host.strip_prefix(start) else {
        return false;
    };
    let left = middle.split('*').try_fold(after_start, |left, part| {
        left.split_once(part).map(|(_, left)| left)
    });
    left.is_some_and(|left| left.ends_with(end))
}

/// Returns the proxy that `variable` names, or else the one of `system`, which is read only then.
pub(super) async fn choose(
    variable: impl Fn(&str) -> Option<String>,
    system: impl Future<Output = Option<HttpsProxy>>,
) -> Option<ChosenProxy> {
    let first = |names: &[&str]| {
        let mut values = names.iter().filter_map(|name| variable(name));
        values.find(|value| !value.is_empty())
    };
    let named = first(&["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]);
    let (source, chosen) = match named {
        Some(address) => {
            let chosen = HttpsProxy {
                address,
                bypass: Bypass::default(),
                networks: Vec::new(),
            };
            ("environment", chosen)
        }
        None => ("system", system.await?),
    };
    let mut except = chosen.networks;
    except.extend(first(&["NO_PROXY", "no_proxy"]));
    let proxy = Proxy::https(chosen.address)
        .inspect_err(|error| warn!(source, %error, "The proxy isn't valid"))
        .ok()?;
    info!(source, "Requests of scripts use a proxy");
    Some(ChosenProxy {
        proxy: proxy.no_proxy(NoProxy::from_string(&except.join(","))),
        bypass: chosen.bypass,
    })
}

/// Reads the settings of the system.
#[cfg(target_os = "macos")]
pub(super) async fn read() -> Option<HttpsProxy> {
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(2);

    let mut command = tokio::process::Command::new("/usr/sbin/scutil");
    let printed = command.arg("--proxy").kill_on_drop(true).output();
    match tokio::time::timeout(LIMIT, printed).await {
        Ok(Ok(printed)) => of_macos(&String::from_utf8_lossy(&printed.stdout)),
        Ok(Err(error)) => {
            warn!(%error, "The proxy settings of the system can't be read");
            None
        }
        Err(_) => {
            warn!("Reading the proxy settings of the system took too long");
            None
        }
    }
}

#[cfg(windows)]
pub(super) async fn read() -> Option<HttpsProxy> {
    const SETTINGS: &str = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings";

    let settings = windows_registry::CURRENT_USER
        .open(SETTINGS)
        .inspect_err(|error| warn!(%error, "The proxy settings of the system can't be read"))
        .ok()?;
    // A value that was never set is missing.
    if settings.get_u32("ProxyEnable").unwrap_or_default() == 0 {
        return None;
    }
    let servers = settings.get_string("ProxyServer").ok()?;
    let except = settings.get_string("ProxyOverride").unwrap_or_default();
    of_windows(&servers, &except)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(super) async fn read() -> Option<HttpsProxy> {
    None
}

/// Reads what `scutil --proxy` prints.
#[cfg(any(test, target_os = "macos"))]
fn of_macos(printed: &str) -> Option<HttpsProxy> {
    let (mut inside, mut hosts, mut networks) = (Vec::new(), Vec::new(), Vec::new());
    let (mut is_on, mut host, mut port) = (false, None, None);
    for line in printed.lines().map(str::trim) {
        if line == "}" {
            inside.pop();
            continue;
        }
        let (name, value) = line.split_once(" : ").unwrap_or(("", line));
        if value.ends_with('{') {
            inside.push(name);
            continue;
        }
        match (&inside[..], name) {
            ([_], "HTTPSEnable") => is_on = value == "1",
            ([_], "HTTPSProxy") => host = Some(value),
            ([_], "HTTPSPort") => port = Some(value),
            ([_], "ExcludeSimpleHostnames") if value == "1" => hosts.push(SHORT_NAMES),
            ([_, "ExceptionsList"], _) => match network(value) {
                Some(network) => networks.push(network),
                None => hosts.push(value),
            },
            _ => {}
        }
    }
    let host = host.filter(|host| is_on && !host.is_empty())?;
    let address = match port {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    Some(HttpsProxy {
        address,
        bypass: Bypass::new(hosts),
        networks,
    })
}

/// Reads the values `ProxyServer` and `ProxyOverride` of the registry. The first is one address, or
/// a list such as `http=a:80;https=b:81`.
#[cfg(any(test, windows))]
fn of_windows(servers: &str, except: &str) -> Option<HttpsProxy> {
    let mut servers = servers.split(';').map(str::trim);
    let address = servers.find_map(|server| match server.split_once('=') {
        Some((scheme, address)) => (scheme == "https").then_some(address),
        None => Some(server),
    })?;
    (!address.is_empty()).then(|| HttpsProxy {
        address: address.to_owned(),
        bypass: Bypass::new(except.split(';').map(str::trim)),
        networks: Vec::new(),
    })
}

/// Reads a range of addresses, such as `169.254/16` or `10.1`, into the form of `NO_PROXY`. Returns
/// `None` for a host.
#[cfg(any(test, target_os = "macos"))]
fn network(entry: &str) -> Option<String> {
    let (address, bits) = match entry.split_once('/') {
        Some((address, bits)) => (address, Some(bits)),
        None => (entry, None),
    };
    let numbers: Result<Vec<u8>, _> = address.split('.').map(str::parse).collect();
    match numbers {
        Ok(mut numbers) if numbers.len() < 4 => {
            let bits = bits.map_or_else(|| (numbers.len() * 8).to_string(), str::to_owned);
            numbers.resize(4, 0);
            let numbers = numbers.iter().map(u8::to_string);
            Some(format!("{}/{bits}", numbers.collect::<Vec<_>>().join(".")))
        }
        _ => bits.map(|_| entry.to_owned()),
    }
}
