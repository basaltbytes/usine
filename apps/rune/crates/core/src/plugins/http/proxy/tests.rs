use std::net::{Ipv4Addr, SocketAddr};

use reqwest::Client;
use serde_json::json;

use super::super::PluginHttp;
use super::super::tests::{fetch_with, get, port_of, requests, spawn_both};
use super::*;
use crate::api::client::tests::{MockResponse, RecordedRequest, spawn_mock_http};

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
    let proxy = |address: &str, hosts: &[&str], networks: &[&str]| {
        let owned = |all: &[&str]| all.iter().map(|entry| (*entry).to_owned()).collect();
        Some(HttpsProxy {
            address: address.to_owned(),
            bypass: Bypass(owned(hosts)),
            networks: owned(networks),
        })
    };
    let hosts = ["*.local", "intranet.example.com"];
    assert_eq!(
        of_macos(printed),
        proxy("proxy.example.com:8443", &hosts, &["169.254.0.0/16"])
    );
    let off = printed.replacen("HTTPSEnable : 1", "HTTPSEnable : 0", 1);
    assert_eq!(of_macos(&off), None);
    assert_eq!(of_macos("<dictionary> {\n}"), None);

    assert_eq!(
        of_windows("proxy.example.com:8080", "10.*; *.Example.com"),
        proxy("proxy.example.com:8080", &["10.*", "*.example.com"], &[])
    );
    let by_scheme = "http=http.example.com:80;https=proxy.example.com:81";
    assert_eq!(
        of_windows(by_scheme, "10.1.2.3"),
        proxy("proxy.example.com:81", &["10.1.2.3"], &[])
    );
    let addresses = of_windows("proxy.example.com:8080", "10.*;[2001:db8::1]");
    let bypass = addresses.expect("a proxy").bypass;
    for (url, goes_around) in [
        ("https://10.1.2.3/", true),
        ("https://110.1.2.3/", false),
        ("https://[2001:db8::1]/", true),
        ("https://[2001:db8::11]/", false),
    ] {
        assert_eq!(
            bypass.has(&Url::parse(url).expect("a URL")),
            goes_around,
            "{url}"
        );
    }
    assert_eq!(of_windows("http=http.example.com:80", ""), None);
    assert_eq!(of_windows("", ""), None);
}

/// Catches a proxy of the system that gets no request, one that gets those of its exceptions or those
/// that the environment has a proxy for, and one that gets a request to this computer. Also catches
/// an exception that covers other hosts than its pattern, and a redirect that keeps the first route.
#[tokio::test]
async fn each_request_takes_the_route_of_the_settings() {
    let down = |_: &RecordedRequest| MockResponse::json(502, &json!("down"));
    let (system, by_system) = spawn_mock_http(down).await;
    let (environment, by_environment) = spawn_mock_http(down).await;
    let (port, direct) = spawn_both().await;

    let macos = |short_names: u8| {
        of_macos(&format!(
            "<dictionary> {{
  ExceptionsList : <array> {{
    0 : *.example.invalid
  }}
  ExcludeSimpleHostnames : {short_names}
  HTTPSEnable : 1
  HTTPSPort : {}
  HTTPSProxy : 127.0.0.1
}}",
            port_of(&system)
        ))
    };
    let windows = |except: &str| of_windows(system.trim_start_matches("http://"), except);
    let (ci, build) = ("https://ci.example.invalid", "https://build");
    let (east, msbuild) = (
        "https://ci-east.example.invalid",
        "https://msbuild.example.invalid",
    );
    let (other, bare) = ("https://ci.example.com", "https://example.com");
    let address = "https://[2001:db8::1]";
    let in_environment = [("HTTPS_PROXY", environment.as_str())];
    let with_exception = [in_environment[0], ("NO_PROXY", "ci.example.invalid")];
    let only_exception = [("NO_PROXY", "ci.example.com")];

    let routes = async |settings: Option<HttpsProxy>, variables: &[(&str, &str)], url: String| {
        // Each name leads to the server of the test, whose certificate is for another one.
        let base = || {
            let here = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
            let names = [ci, east, msbuild, other, bare, build];
            let names = names.map(|url| url.trim_start_matches("https://"));
            let builder = Client::builder().danger_accept_invalid_certs(true);
            names
                .iter()
                .fold(builder, |all, name| all.resolve(name, here))
        };
        let variable = |name: &str| {
            let found = variables.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        let http = PluginHttp::from_settings(base, variable, async { settings }).await;
        let http = http.expect("the clients");
        let result = fetch_with(&http, get(&url), &[]).await;

        let sent = std::mem::take(&mut *direct.lock().expect("the requests"));
        let sent = sent.into_iter();
        let mut reached: Vec<(&str, String)> = sent
            .map(|(_, sent)| ("direct", format!("GET {}", sent.headers["host"])))
            .collect();
        for (name, asked) in [("system", &by_system), ("environment", &by_environment)] {
            let asked_now = requests(asked).into_iter();
            reached
                .extend(asked_now.map(|sent| (name, format!("{} {}", sent.method, sent.target))));
            asked.lock().expect("the requests").clear();
        }
        (result, reached)
    };

    for (settings, variables, url, route) in [
        (macos(1), &[][..], other, "system"),
        (macos(1), &[], ci, "direct"),
        (macos(1), &[], build, "direct"),
        (macos(1), &[], address, "system"),
        (macos(1), &[], "http://localhost", "direct"),
        (macos(0), &[], build, "system"),
        (windows("*.example.invalid;<local>"), &[], other, "system"),
        (windows("*.example.invalid;<local>"), &[], ci, "direct"),
        (windows("*.example.invalid;<local>"), &[], build, "direct"),
        (windows("*.example.invalid"), &[], build, "system"),
        (windows("ms*"), &[], msbuild, "direct"),
        (windows("ms*"), &[], ci, "system"),
        (windows("ci-*.example.invalid"), &[], east, "direct"),
        (windows("ci-*.example.invalid"), &[], ci, "system"),
        (windows("*b*ld*.invalid"), &[], msbuild, "direct"),
        (windows("*.example.com"), &[], other, "direct"),
        (windows("*.example.com"), &[], bare, "system"),
        (windows("example.com"), &[], bare, "direct"),
        (windows("example.com"), &[], other, "system"),
        (macos(1), &[], "https://example.invalid", "system"),
        (macos(1), &only_exception, other, "direct"),
        (macos(1), &in_environment, other, "environment"),
        (macos(1), &in_environment, build, "environment"),
        (None, &in_environment, other, "environment"),
        (None, &with_exception, ci, "direct"),
        (None, &[], other, "direct"),
    ] {
        let case = format!("{settings:?} {variables:?} {url}");
        let (result, reached) = routes(settings, variables, format!("{url}:{port}/")).await;
        assert_eq!(result.is_ok(), route == "direct", "{case}: {result:?}");
        let host = format!("{}:{port}", url.split_once("://").expect("a scheme").1);
        let method = if route == "direct" { "GET" } else { "CONNECT" };
        assert_eq!(reached, [(route, format!("{method} {host}"))], "{case}");
    }

    let redirect = format!("{msbuild}:{port}/to/{ci}");
    let (_, reached) = routes(windows("ms*"), &[], redirect).await;
    let expected = [
        ("direct", format!("GET msbuild.example.invalid:{port}")),
        ("system", format!("CONNECT ci.example.invalid:{port}")),
    ];
    assert_eq!(reached, expected);
}
