//! The hosts of a plugin, and whether an approval covers them.

use std::fmt;

use serde::de::value::MapAccessDeserializer;
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use usine_rune_plugin_contract::{HostDeclaration, METHODS};

use super::manifest::is_host;

/// The methods of a host that `plugin.json` names without `methods`.
const DEFAULT_METHODS: [&str; 2] = ["GET", "HEAD"];

/// The hosts of one version of a plugin, or the ones that the user approved for it. Each host is
/// once in it, with all its methods.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<SavedHost>")]
pub struct Permissions(Vec<AllowedHost>);

/// A host that a plugin can name, with its methods. [`Self::new`] is the only way to one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct AllowedHost {
    /// A host name, or `*.` and one for every host below it.
    host: String,
    /// At least one, each once and in the order of [`METHODS`].
    methods: Vec<&'static str>,
}

impl AllowedHost {
    fn new(host: String, methods: &[String]) -> Result<Self, String> {
        if !is_host(&host) {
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
        let methods = in_order(|method| methods.iter().any(|name| name == method));
        Ok(Self { host, methods })
    }
}

/// The methods that `has` accepts, in the order of [`METHODS`].
fn in_order(has: impl Fn(&str) -> bool) -> Vec<&'static str> {
    METHODS.iter().copied().filter(|name| has(name)).collect()
}

impl Permissions {
    /// The permissions that `egress` of `plugin.json` asks for.
    pub(super) fn of_egress(egress: Vec<HostDeclaration>) -> Result<Self, String> {
        let hosts = egress.into_iter().map(|item| {
            if item.methods.is_empty() {
                AllowedHost::new(item.host, &DEFAULT_METHODS.map(str::to_owned))
            } else {
                AllowedHost::new(item.host, &item.methods)
            }
        });
        hosts.collect::<Result<Vec<_>, _>>().map(Self::merge)
    }

    fn merge(items: Vec<AllowedHost>) -> Self {
        let mut hosts: Vec<AllowedHost> = Vec::new();
        for item in items {
            match hosts.iter_mut().find(|known| known.host == item.host) {
                Some(AllowedHost { methods, .. }) => {
                    *methods =
                        in_order(|name| methods.contains(&name) || item.methods.contains(&name));
                }
                None => hosts.push(item),
            }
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
        let mut items = self.0.iter();
        items.any(|item| matches(&item.host, host) && item.methods.contains(&method))
    }
}

/// An item of a saved list, before the check of its host and methods.
#[derive(Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
struct SavedHost {
    host: String,
    methods: Vec<String>,
}

/// Accepts only an object. The derived function, which this calls for the fields, also accepts a
/// list of the values without their names.
impl<'de> Deserialize<'de> for SavedHost {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Object;

        impl<'de> Visitor<'de> for Object {
            type Value = SavedHost;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object with `host` and `methods`")
            }

            fn visit_map<A: MapAccess<'de>>(self, fields: A) -> Result<SavedHost, A::Error> {
                SavedHost::deserialize(MapAccessDeserializer::new(fields))
            }
        }

        deserializer.deserialize_map(Object)
    }
}

/// Reads what the app saved. Another form is an error, so that a file from elsewhere approves
/// nothing by mistake.
impl TryFrom<Vec<SavedHost>> for Permissions {
    type Error = String;

    fn try_from(items: Vec<SavedHost>) -> Result<Self, String> {
        let hosts = items.into_iter();
        let hosts = hosts.map(|SavedHost { host, methods }| AllowedHost::new(host, &methods));
        hosts.collect::<Result<Vec<_>, _>>().map(Self::merge)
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
    use std::collections::BTreeMap;

    use serde_json::{Value, json};

    use super::*;
    use crate::plugins::tests::with_egress;
    use crate::plugins::{Place, RawScript};

    /// What a plugin with these hosts asks for. One without methods has only its name in
    /// `plugin.json`.
    fn permissions(egress: &[(&str, &[&str])]) -> Permissions {
        let items = egress.iter().map(|(host, methods)| match methods {
            [] => json!(host),
            methods => json!({ "host": host, "methods": methods }),
        });
        let script = with_egress(&items.collect());
        let version = script.version().expect("a plugin");
        version.permissions().expect("a list").clone()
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
            (&[(BELOW, &[]), (A, &["POST"])], &[(B, &["POST"])], false),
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

    /// Catches an app that takes `init.js`, which can call any host, for a plugin without hosts.
    #[test]
    fn init_js_has_no_list_of_hosts() {
        let script = RawScript {
            place: Place::User,
            files: Ok(BTreeMap::from([("init.js".to_owned(), String::new())])),
            notes: Vec::new(),
        };
        let script = script.check();
        assert_eq!(script.version().expect("a script").permissions(), None);
    }

    /// Catches permissions for a host or a method that `plugin.json` can't name.
    #[test]
    fn only_a_checked_host_gets_into_the_list() {
        for (host, method) in [("INVALID HOST", "GET"), ("a.example", "BAD")] {
            let declared = HostDeclaration {
                host: host.to_owned(),
                methods: vec![method.to_owned()],
            };
            assert!(Permissions::of_egress(vec![declared]).is_err(), "{host}");
        }
    }

    /// Catches a saved list that approves something although the app didn't write it.
    #[test]
    fn a_saved_list_of_another_form_is_refused() {
        let read = |item: Value| serde_json::from_value::<Permissions>(json!([item]));
        assert!(read(json!({ "host": "a.example", "methods": ["GET"] })).is_ok());
        for item in [
            json!("a.example"),
            json!(["a.example", ["GET"]]),
            json!({ "host": "a.example" }),
            json!({ "host": "a.example", "methods": [] }),
            json!({ "host": "a.example", "methods": ["GET", "bad"] }),
            json!({ "host": "*", "methods": ["GET"] }),
            json!({ "host": "a.example", "methods": ["GET"], "port": 8443 }),
        ] {
            assert!(read(item.clone()).is_err(), "{item}");
        }
    }
}
