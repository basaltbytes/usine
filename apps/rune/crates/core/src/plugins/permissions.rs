//! The hosts of a plugin, and whether an approval covers them.

use serde::{Deserialize, Serialize};
use usine_rune_plugin_contract::{HostDeclaration, METHODS};

use super::manifest::is_host;

/// The methods of a host that `plugin.json` names without `methods`.
const DEFAULT_METHODS: [&str; 2] = ["GET", "HEAD"];

/// The hosts of one version of a plugin, or the ones that the user approved for it. Each host is
/// once in it, with all its methods.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<AllowedHost>")]
pub struct Permissions(Vec<AllowedHost>);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AllowedHost {
    /// A host name, or `*.` and one for every host below it.
    host: String,
    /// In the order of [`METHODS`].
    methods: Vec<String>,
}

impl Permissions {
    /// The permissions that `egress` of a checked `plugin.json` asks for.
    pub(super) fn of_egress(egress: Vec<HostDeclaration>) -> Self {
        Self::merge(egress.into_iter().map(|item| {
            let methods = if item.methods.is_empty() {
                DEFAULT_METHODS.map(str::to_owned).to_vec()
            } else {
                item.methods
            };
            AllowedHost {
                host: item.host,
                methods,
            }
        }))
    }

    fn merge(items: impl IntoIterator<Item = AllowedHost>) -> Self {
        let mut hosts: Vec<AllowedHost> = Vec::new();
        for item in items {
            match hosts.iter_mut().find(|known| known.host == item.host) {
                Some(known) => known.methods.extend(item.methods),
                None => hosts.push(item),
            }
        }
        for AllowedHost { methods, .. } in &mut hosts {
            let named = METHODS.iter().map(|method| (*method).to_owned());
            *methods = named.filter(|method| methods.contains(method)).collect();
        }
        Self(hosts)
    }

    /// Whether these permissions include every host and method of `asked`.
    pub fn covers(&self, asked: &Self) -> bool {
        asked.0.iter().all(|item| {
            let mut methods = item.methods.iter();
            methods.all(|method| self.allows(&item.host, method))
        })
    }

    fn allows(&self, host: &str, method: &str) -> bool {
        self.0.iter().any(|item| {
            matches(&item.host, host) && item.methods.iter().any(|allowed| allowed == method)
        })
    }
}

/// Reads what the app saved. Another form is an error, so that a file from elsewhere approves
/// nothing by mistake.
impl TryFrom<Vec<AllowedHost>> for Permissions {
    type Error = String;

    fn try_from(items: Vec<AllowedHost>) -> Result<Self, String> {
        for AllowedHost { host, methods } in &items {
            if !is_host(host) {
                return Err(format!("{host:?} isn't a host"));
            }
            if methods.is_empty() {
                return Err(format!("{host} has no methods"));
            }
            if let Some(unknown) = methods
                .iter()
                .find(|name| !METHODS.contains(&name.as_str()))
            {
                return Err(format!("{host} has the unknown method {unknown:?}"));
            }
        }
        Ok(Self::merge(items))
    }
}

/// Whether `pattern` is `host`, or is for the hosts below a name and `host` is one of them. `host`
/// can also be such a pattern.
fn matches(pattern: &str, host: &str) -> bool {
    let below = pattern.strip_prefix('*');
    pattern == host || below.is_some_and(|suffix| host.ends_with(suffix))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn permissions(egress: &[(&str, &[&str])]) -> Permissions {
        let declared = egress.iter().map(|(host, methods)| HostDeclaration {
            host: (*host).to_owned(),
            methods: methods.iter().map(|method| (*method).to_owned()).collect(),
        });
        Permissions::of_egress(declared.collect())
    }

    /// Catches a plugin that starts with a host or a method that the user didn't approve, and one
    /// that asks again for a shorter list.
    #[test]
    fn an_approval_covers_only_its_hosts_and_methods() {
        type Hosts = &'static [(&'static str, &'static [&'static str])];
        const A: &str = "a.example.com";
        const B: &str = "b.example.com";
        const BELOW: &str = "*.example.com";
        let cases: &[(Hosts, Hosts, bool)] = &[
            (&[(A, &[])], &[(A, &[])], true),
            (&[(A, &[]), (B, &[])], &[(A, &[])], true),
            (&[(A, &[])], &[], true),
            (&[], &[], true),
            (&[], &[(A, &[])], false),
            (&[(A, &[])], &[(B, &[])], false),
            (&[(A, &[])], &[(A, &[]), (B, &[])], false),
            (&[(A, &[])], &[(A, &["GET", "POST"])], false),
            (&[(A, &["GET", "POST"])], &[(A, &["POST"])], true),
            (&[(A, &["POST"])], &[(A, &[])], false),
            (
                &[(BELOW, &[])],
                &[(A, &[]), ("a.b.example.com", &[]), ("*.b.example.com", &[])],
                true,
            ),
            (&[(BELOW, &[])], &[("example.com", &[])], false),
            (&[(BELOW, &[])], &[("evilexample.com", &[])], false),
            (&[(BELOW, &[])], &[("*.com", &[])], false),
            (&[(A, &[])], &[(BELOW, &[])], false),
            (
                &[(BELOW, &[]), (A, &["POST"])],
                &[(A, &["GET", "POST"])],
                true,
            ),
            (&[("localhost", &[])], &[("127.0.0.1", &[])], false),
        ];
        for (approved, asked, covered) in cases {
            assert_eq!(
                permissions(approved).covers(&permissions(asked)),
                *covered,
                "approved {approved:?}, asked {asked:?}"
            );
        }
    }

    /// Catches a question that names a host twice, and a method of the second item that it hides.
    #[test]
    fn each_host_is_once_in_the_list_with_all_its_methods() {
        let twice = permissions(&[
            ("b.example.com", &["POST", "POST"]),
            ("a.example.com", &[]),
            ("b.example.com", &[]),
        ]);
        assert_eq!(
            serde_json::to_value(twice).expect("JSON"),
            json!([
                { "host": "b.example.com", "methods": ["GET", "HEAD", "POST"] },
                { "host": "a.example.com", "methods": ["GET", "HEAD"] },
            ])
        );
    }

    /// Catches a saved list that approves something although the app didn't write it.
    #[test]
    fn a_saved_list_of_another_form_is_refused() {
        let read = |item: Value| serde_json::from_value::<Permissions>(json!([item]));
        assert!(read(json!({ "host": "a.example", "methods": ["GET"] })).is_ok());
        for item in [
            json!("a.example"),
            json!({ "host": "a.example" }),
            json!({ "host": "a.example", "methods": [] }),
            json!({ "host": "a.example", "methods": ["get"] }),
            json!({ "host": "*", "methods": ["GET"] }),
            json!({ "host": "a.example", "methods": ["GET"], "port": 8443 }),
        ] {
            assert!(read(item.clone()).is_err(), "{item}");
        }
    }
}
