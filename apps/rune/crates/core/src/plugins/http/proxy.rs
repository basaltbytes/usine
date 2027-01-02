//! The proxy in the settings of macOS or Windows, for the requests that scripts send to other
//! computers.
//!
//! `reqwest` reads only the environment variables. Its feature `system-proxy` would change every
//! client of the app, also the ones for the instance and for updates.

use reqwest::{NoProxy, Proxy};
use tracing::{info, warn};

use crate::env;

/// What the system says about `https` addresses, the only ones that leave this computer.
#[derive(Debug, PartialEq, Eq)]
struct SystemProxy {
    address: String,
    /// The hosts that don't use it, in the form of `NO_PROXY`.
    except: Vec<String>,
}

/// Returns the proxy of the system, or `None` when it has none or the environment sets one.
pub(super) async fn of_system() -> Option<Proxy> {
    if env::has_https_proxy() {
        return None;
    }
    let SystemProxy {
        address,
        mut except,
    } = read().await?;
    except.extend(env::no_proxy());
    let proxy = Proxy::https(address)
        .inspect_err(|error| warn!(%error, "The proxy of the system isn't valid"))
        .ok()?;
    info!("Requests of scripts use the proxy of the system");
    Some(proxy.no_proxy(NoProxy::from_string(&except.join(","))))
}

#[cfg(target_os = "macos")]
async fn read() -> Option<SystemProxy> {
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
async fn read() -> Option<SystemProxy> {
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
async fn read() -> Option<SystemProxy> {
    None
}

/// Reads what `scutil --proxy` prints.
#[cfg(any(test, target_os = "macos"))]
fn of_macos(printed: &str) -> Option<SystemProxy> {
    let (mut inside, mut except) = (Vec::new(), Vec::new());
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
            ([_, "ExceptionsList"], _) => except.push(exception(value)),
            _ => {}
        }
    }
    let host = host.filter(|host| is_on && !host.is_empty())?;
    let address = match port {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    Some(SystemProxy { address, except })
}

/// Reads the values `ProxyServer` and `ProxyOverride` of the registry. The first is one address, or
/// a list such as `http=a:80;https=b:81`.
#[cfg(any(test, windows))]
fn of_windows(servers: &str, except: &str) -> Option<SystemProxy> {
    let mut servers = servers.split(';').map(str::trim);
    let address = servers.find_map(|server| match server.split_once('=') {
        Some((scheme, address)) => (scheme == "https").then_some(address),
        None => Some(server),
    })?;
    let except = except.split(';').map(str::trim);
    (!address.is_empty()).then(|| SystemProxy {
        address: address.to_owned(),
        except: except.map(exception).collect(),
    })
}

/// Turns `*.example.com`, `10.*`, and `169.254/16` into what `NO_PROXY` can have.
#[cfg(any(test, target_os = "macos", windows))]
fn exception(entry: &str) -> String {
    let (address, bits) = match entry.split_once('/') {
        Some((address, bits)) => (address, Some(bits)),
        None => (entry, None),
    };
    let parts = address.split('.').take_while(|part| *part != "*");
    let numbers: Result<Vec<u8>, _> = parts.map(str::parse).collect();
    match numbers {
        Ok(mut numbers) if (1..4).contains(&numbers.len()) => {
            let bits = bits.map_or_else(|| (numbers.len() * 8).to_string(), str::to_owned);
            numbers.resize(4, 0);
            let numbers = numbers.iter().map(u8::to_string);
            format!("{}/{bits}", numbers.collect::<Vec<_>>().join("."))
        }
        _ => entry.strip_prefix("*.").unwrap_or(entry).to_owned(),
    }
}

/// Catches a proxy that is off or is only for `http` and that gets the requests, and one that gets
/// those to a host of its exceptions.
#[test]
fn the_settings_of_each_system_name_the_proxy_and_its_exceptions() {
    let printed = "<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : intranet.example.com
  }
  HTTPEnable : 1
  HTTPPort : 80
  HTTPProxy : http.example.com
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : proxy.example.com
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSEnable : 0
      HTTPSProxy : other.example.com
    }
  }
}";
    let proxy = |address: &str, except: &[&str]| {
        let except = except.iter().map(|entry| (*entry).to_owned()).collect();
        let address = address.to_owned();
        Some(SystemProxy { address, except })
    };
    let except = ["local", "169.254.0.0/16", "intranet.example.com"];
    assert_eq!(of_macos(printed), proxy("proxy.example.com:8443", &except));
    let off = printed.replacen("HTTPSEnable : 1", "HTTPSEnable : 0", 1);
    assert_eq!(of_macos(&off), None);
    assert_eq!(of_macos("<dictionary> {\n}"), None);

    assert_eq!(
        of_windows("proxy.example.com:8080", "10.*;192.168.1.*;*.example.com"),
        proxy(
            "proxy.example.com:8080",
            &["10.0.0.0/8", "192.168.1.0/24", "example.com"]
        )
    );
    let by_scheme = "http=http.example.com:80;https=proxy.example.com:81";
    assert_eq!(
        of_windows(by_scheme, "10.1.2.3"),
        proxy("proxy.example.com:81", &["10.1.2.3"])
    );
    assert_eq!(of_windows("http=http.example.com:80", ""), None);
    assert_eq!(of_windows("", ""), None);
}
