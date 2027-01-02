//! Checks `plugin.json`.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{Value, json};
use usine_rune_plugin_contract::{
    self as contract, Contributes, Declaration, Kind, Manifest, SectionDeclaration,
};

use super::permissions::Permissions;
use super::script::{About, ScriptId};
use super::text::one_line;
use crate::config::is_id_like;

/// The first words of the app's own command IDs. A plugin with such an ID would cover them.
const APP_AREAS: &[&str] = &[
    "account",
    "agent",
    "app",
    "app-badge",
    "binding",
    "browser",
    "computer",
    "config",
    "connections",
    "conversation",
    "desktop-plugins",
    "diff",
    "editor",
    "experimental",
    "flow",
    "history",
    "init",
    "inspector",
    "lane",
    "link",
    "login-item",
    "loop",
    "member",
    "menu-bar",
    "nav",
    "need",
    "page",
    "palette",
    "plugin",
    "project",
    "provider",
    "repository",
    "rule",
    "run",
    "session",
    "settings",
    "sidebar",
    "supervisor",
    "tab",
    "task",
    "theme",
    "tray",
    "turn",
    "update-channel",
    "updates",
    "upgrade",
    "view",
    "window",
    "worker",
];

/// The most commands of a plugin.
const MAX_ITEMS: usize = 100;
/// The most entries of a plugin in one slot, and the most pages. The app asks each entry what it shows
/// within a frame.
const MAX_ENTRIES: usize = 32;
/// The longest name or version that the app shows whole.
const MAX_NAME: usize = 60;

/// What `plugin.json` says.
#[derive(Debug)]
pub(super) enum Checked {
    Ours {
        id: ScriptId,
        about: About,
        contributes: Box<Contributes>,
        permissions: Permissions,
        /// The fields that the app doesn't know.
        unknown: Vec<String>,
    },
    /// What the plugin declares can have another form, so the app doesn't read it.
    OtherContract { about: About, contract: String },
}

/// Reads the manifest of the plugin in the folder `folder`. The error names the field that is
/// wrong.
pub(super) fn check(text: &str, folder: &str) -> Result<Checked, String> {
    let mut value: Value =
        serde_json::from_str(text).map_err(|error| format!("plugin.json isn't JSON: {error}"))?;
    let ours = value["contract"] == contract::VERSION;
    if !ours && let Some(fields) = value.as_object_mut() {
        fields.remove("contributes");
        fields.remove("egress");
    }
    let mut unknown = Vec::new();
    check_object(&value, &contract::MANIFEST, "", &mut unknown)?;
    expand_hosts(&mut value);
    let manifest = Manifest::deserialize(&value).map_err(|error| error.to_string())?;
    if manifest.id != folder {
        return Err(format!("id must be the name of the folder, {folder}"));
    }
    let id = ScriptId::of_plugin(&manifest.id)?;
    let about = About {
        name: one_line(&manifest.name, MAX_NAME),
        version: one_line(&manifest.version, MAX_NAME),
    };
    if !ours {
        return Ok(Checked::OtherContract {
            about,
            contract: one_line(&manifest.contract, MAX_NAME),
        });
    }
    let contributes = manifest.contributes;
    let commands = contributes.commands.iter().map(|command| &command.id);
    check_full_ids(&id, "contributes.commands", commands)?;
    let slots = &contributes.slots;
    let entries = slots.status_bar.iter().map(|entry| &entry.id);
    let cards = slots.overview.iter().map(|card| &card.id);
    let pages = contributes.pages.iter().map(|page| &page.id);
    let of_slots = [
        ("sidebar", ids_of(&slots.sidebar)),
        ("status_bar", entries.collect()),
        ("inspector.agent", ids_of(&slots.inspector_agent)),
        ("inspector.worker", ids_of(&slots.inspector_worker)),
        ("overview", cards.collect()),
    ]
    .map(|(slot, ids)| (place("contributes.slots", slot), ids));
    let of_pages = ("contributes.pages".to_owned(), pages.collect());
    for (path, ids) in of_slots.into_iter().chain([of_pages]) {
        if ids.len() > MAX_ENTRIES {
            return Err(format!("{path} has more than {MAX_ENTRIES} items"));
        }
        check_full_ids(&id, &path, ids.into_iter())?;
    }
    Ok(Checked::Ours {
        id,
        about,
        contributes: Box::new(contributes),
        permissions: Permissions::of_egress(manifest.egress),
        unknown,
    })
}

fn check_object(
    value: &Value,
    declaration: &Declaration,
    path: &str,
    unknown: &mut Vec<String>,
) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        let what = if path.is_empty() { "plugin.json" } else { path };
        return Err(format!("{what} must be an object"));
    };
    for name in object.keys() {
        if !declaration.fields.iter().any(|field| field.name == name) {
            unknown.push(place(path, name));
        }
    }
    for field in declaration.fields {
        let path = place(path, field.name);
        let value = match object.get(field.name) {
            Some(value) => value,
            None if field.optional => continue,
            None => return Err(format!("{path} is missing")),
        };
        match field.kind {
            Kind::Text => {
                if value.as_str().is_none_or(|text| text.trim().is_empty()) {
                    return Err(format!("{path} must be text"));
                }
            }
            Kind::Id => {
                if !value.as_str().is_some_and(is_script_id) {
                    return Err(not_an_id(&path));
                }
            }
            Kind::Position => {
                if value.as_u64().is_none_or(|at| at > u64::from(u16::MAX)) {
                    return Err(format!("{path} must be a whole number from 0 to 65535"));
                }
            }
            Kind::Icon => {
                let known = |name: &str| contract::ICONS.contains(&name);
                match value.as_str() {
                    Some(name) if known(name) => {}
                    Some(name) => {
                        let name = one_line(name, MAX_NAME);
                        return Err(format!("{path}: there is no icon {name:?}"));
                    }
                    None => return Err(format!("{path} must be text")),
                }
            }
            Kind::Object(declaration) => check_object(value, declaration, &path, unknown)?,
            Kind::List(declaration) => {
                for (index, item) in list(value, &path, MAX_ITEMS)?.iter().enumerate() {
                    check_object(item, declaration, &format!("{path}[{index}]"), unknown)?;
                }
            }
            Kind::Host => check_host(value, &path)?,
            Kind::Methods => check_methods(value, &path)?,
            Kind::Hosts(declaration) => {
                for (index, item) in list(value, &path, contract::MAX_HOSTS)?.iter().enumerate() {
                    let path = format!("{path}[{index}]");
                    match item {
                        Value::String(_) => check_host(item, &path)?,
                        Value::Object(_) => check_object(item, declaration, &path, unknown)?,
                        _ => return Err(format!("{path} must be a host name or an object")),
                    }
                }
            }
        }
    }
    Ok(())
}

/// The items of the list at `path`, which has at most `most`.
fn list<'a>(value: &'a Value, path: &str, most: usize) -> Result<&'a [Value], String> {
    let Some(items) = value.as_array() else {
        return Err(format!("{path} must be a list"));
    };
    if items.len() > most {
        return Err(format!("{path} has more than {most} items"));
    }
    Ok(items)
}

fn check_host(value: &Value, path: &str) -> Result<(), String> {
    if value.as_str().is_some_and(is_host) {
        return Ok(());
    }
    Err(format!(
        "{path} must be a lowercase host name, such as ci.example.com"
    ))
}

/// Whether `text` is a host that a plugin can name. `HostPattern` in `packages/plugin/src/host.ts`
/// is the same rule for the plugins of the server, without the limit on the length.
pub(super) fn is_host(text: &str) -> bool {
    let inner = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let is_label = |label: &str| {
        label.starts_with(inner)
            && label.ends_with(inner)
            && label.chars().all(|c| inner(c) || c == '-')
    };
    let name = text.strip_prefix("*.").unwrap_or(text);
    text.len() <= contract::MAX_HOST_LENGTH && name.split('.').all(is_label)
}

fn check_methods(value: &Value, path: &str) -> Result<(), String> {
    let methods = list(value, path, contract::MAX_METHODS)?;
    if methods.is_empty() {
        return Err(format!("{path} is empty"));
    }
    for (index, method) in methods.iter().enumerate() {
        let Some(name) = method.as_str() else {
            return Err(format!("{path}[{index}] must be text"));
        };
        if !contract::METHODS.contains(&name) {
            let name = one_line(name, MAX_NAME);
            return Err(format!("{path}[{index}]: there is no method {name:?}"));
        }
    }
    Ok(())
}

/// Puts an object with only the host in place of each text in `egress`.
fn expand_hosts(manifest: &mut Value) {
    let items = manifest.get_mut("egress").and_then(Value::as_array_mut);
    for item in items.into_iter().flatten().filter(|item| item.is_string()) {
        *item = json!({ "host": item.take() });
    }
}

fn ids_of(sections: &[SectionDeclaration]) -> Vec<&String> {
    sections.iter().map(|section| &section.id).collect()
}

/// The place of `field` in the object at `path`, as in `slots["inspector.agent"]`.
fn place(path: &str, field: &str) -> String {
    match path {
        "" => field.to_owned(),
        path if field.contains('.') => format!("{path}[{field:?}]"),
        path => format!("{path}.{field}"),
    }
}

/// Whether the app's own commands begin with `area`, as in `nav.overview`.
pub fn is_app_area(area: &str) -> bool {
    APP_AREAS.contains(&area)
}

pub(super) fn not_an_id(path: &str) -> String {
    format!("{path} must be lowercase letters, digits, and hyphens, and start with a letter")
}

fn check_full_ids<'a>(
    plugin: &ScriptId,
    path: &str,
    ids: impl Iterator<Item = &'a String>,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    for (index, id) in ids.enumerate() {
        let full = plugin.full(id);
        if !is_id_like(&full) {
            return Err(format!("{path}[{index}].id is too long: {full}"));
        }
        if !seen.insert(id) {
            return Err(format!("{path}[{index}].id is used twice: {id}"));
        }
    }
    Ok(())
}

/// Whether `text` can be the ID of a plugin, or of a command or an entry of a script.
pub fn is_script_id(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_lowercase())
        && text
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::LazyLock;

    use super::*;
    use crate::plugins::{Place, PluginSource, RawScript, ScriptFiles};

    static BUILDS: LazyLock<String> = LazyLock::new(|| {
        r#"{
        "$schema": "./usine.schema.json",
        "id": "builds",
        "name": "Builds",
        "version": "0.1.0",
        "contract": "CONTRACT",
        "contributes": {
            "commands": [{ "id": "open", "title": "Show failed runs", "key": "mod+shift+u" }],
            "slots": {
                "status_bar": [{ "id": "failed", "position": 35 }],
                "overview": [{ "id": "runs", "title": "CI builds" }]
            },
            "pages": [{ "id": "history", "title": "Build history", "icon": "chart" }]
        }
    }"#
        .replace("CONTRACT", contract::VERSION)
    });

    fn problem(from: &str, to: &str) -> String {
        assert!(BUILDS.contains(from), "{from}");
        check(&BUILDS.replace(from, to), "builds").expect_err("the manifest is wrong")
    }

    /// Catches an error that doesn't tell the author which field to correct.
    #[test]
    fn an_error_names_the_field() {
        assert_eq!(
            problem(r#""title": "Show failed runs", "#, ""),
            "contributes.commands[0].title is missing"
        );
        assert_eq!(
            problem(r#""position": 35"#, r#""position": "35""#),
            "contributes.slots.status_bar[0].position must be a whole number from 0 to 65535"
        );
        assert_eq!(
            problem(r#""id": "failed""#, r#""id": "Failed""#),
            "contributes.slots.status_bar[0].id must be lowercase letters, digits, and hyphens, and start with a letter"
        );
        assert_eq!(
            problem(
                r#""id": "open""#,
                r#""id": "a-name-that-has-too-many-letters""#
            ),
            "contributes.commands[0].id is too long: builds.a-name-that-has-too-many-letters"
        );
        assert_eq!(
            problem(r#", "title": "CI builds""#, ""),
            "contributes.slots.overview[0].title is missing"
        );
        assert_eq!(
            problem(r#""icon": "chart""#, r#""icon": "bug""#),
            "contributes.pages[0].icon: there is no icon \"bug\""
        );
    }

    /// Catches a card that `config.json` can't name, and one that takes the place of another.
    #[test]
    fn the_id_of_a_card_is_short_and_its_own() {
        let card = r#"{ "id": "runs", "title": "CI builds" }"#;
        let overview = "contributes.slots.overview";
        let long = "a-name-that-has-too-many-letters";
        for (cards, expected) in [
            (
                card.replace("runs", "Runs"),
                format!(
                    "{overview}[0].id must be lowercase letters, digits, and hyphens, and start with a letter"
                ),
            ),
            (
                card.replace("runs", long),
                format!("{overview}[0].id is too long: builds.{long}"),
            ),
            (
                format!("{card}, {card}"),
                format!("{overview}[1].id is used twice: runs"),
            ),
        ] {
            assert_eq!(problem(card, &cards), expected);
        }
    }

    /// Catches a page that `page.open` can't name, one that takes the place of another, and one that
    /// the palette lists without a title or an icon.
    #[test]
    fn a_page_has_an_id_of_its_own_a_title_and_an_icon() {
        let page = r#"{ "id": "history", "title": "Build history", "icon": "chart" }"#;
        let long = "a-name-that-has-too-many-letters";
        for (pages, expected) in [
            (
                page.replace("history\"", "History\""),
                "[0].id must be lowercase letters, digits, and hyphens, and start with a letter"
                    .to_owned(),
            ),
            (
                page.replace("history\"", &format!("{long}\"")),
                format!("[0].id is too long: builds.{long}"),
            ),
            (
                format!("{page}, {page}"),
                "[1].id is used twice: history".to_owned(),
            ),
            (
                page.replace("Build history", " "),
                "[0].title must be text".to_owned(),
            ),
            (
                page.replace("\"chart\"", "1"),
                "[0].icon must be text".to_owned(),
            ),
        ] {
            assert_eq!(
                problem(page, &pages),
                format!("contributes.pages{expected}")
            );
        }
    }

    /// The plugin `builds` with this `egress`, checked as the app checks what it read from disk.
    fn with_egress(egress: &Value) -> ScriptFiles {
        let mut manifest: Value = serde_json::from_str(&BUILDS).expect("JSON");
        manifest["egress"] = egress.clone();
        let files = [
            ("plugin.json", manifest.to_string()),
            ("init.js", String::new()),
        ];
        let raw = RawScript {
            place: Place::Plugin {
                folder: "builds".to_owned(),
                source: PluginSource::Installed,
            },
            files: Ok(BTreeMap::from(
                files.map(|(path, text)| (path.to_owned(), text)),
            )),
            notes: Vec::new(),
        };
        raw.check()
    }

    /// Catches an error that doesn't tell the author which host or method to correct.
    #[test]
    fn a_mistake_in_egress_names_its_place() {
        let second = |item: Value| json!(["ci.example.com", item]);
        let methods = |methods: Value| second(json!({ "host": "a.example", "methods": methods }));
        let long = format!("GET\n{}", "X".repeat(1_000));
        let cut = format!(
            "egress[1].methods[0]: there is no method \"GET {}…\"",
            "X".repeat(55)
        );
        for (egress, expected) in [
            (json!("ci.example.com"), "egress must be a list"),
            (
                json!(vec!["a.example"; 33]),
                "egress has more than 32 items",
            ),
            (json!([1]), "egress[0] must be a host name or an object"),
            (
                json!(["CI.example.com"]),
                "egress[0] must be a lowercase host name, such as ci.example.com",
            ),
            (json!([{ "methods": ["GET"] }]), "egress[0].host is missing"),
            (
                json!([{ "host": "ci.example.com:8443" }]),
                "egress[0].host must be a lowercase host name, such as ci.example.com",
            ),
            (methods(json!("GET")), "egress[1].methods must be a list"),
            (methods(json!([])), "egress[1].methods is empty"),
            (methods(json!([1])), "egress[1].methods[0] must be text"),
            (
                methods(json!(["FETCH"])),
                "egress[1].methods[0]: there is no method \"FETCH\"",
            ),
            (
                methods(json!(["GET", "get"])),
                "egress[1].methods[1]: there is no method \"get\"",
            ),
            (methods(json!([long])), &cut),
            (
                methods(json!(vec!["GET"; 101])),
                "egress[1].methods has more than 100 items",
            ),
        ] {
            let script = with_egress(&egress);
            let refusal = script.version().expect_err(expected);
            assert_eq!(refusal.words("Builds"), expected);
        }
    }

    /// Catches a host that the desktop app accepts and the server refuses, or the other way around.
    #[test]
    fn a_host_has_the_form_that_the_server_accepts() {
        let longest = format!("{}a.example", "a.".repeat(122));
        let longest_below = format!("*.{}example", "a.".repeat(122));
        assert_eq!((longest.len(), longest_below.len()), (253, 253));
        for host in [
            "ci.example.com",
            "*.example.com",
            "localhost",
            "127.0.0.1",
            "203.0.113.5",
            "xn--bcher-kva.example",
            "a-b.example.com",
            &longest,
            &longest_below,
        ] {
            assert!(with_egress(&json!([host])).version().is_ok(), "{host}");
        }
        for host in [
            "CI.example.com",
            "*",
            "*.",
            "ci.*.com",
            "*example.com",
            "[::1]",
            "::1",
            "bücher.example",
            "-a.example.com",
            "a-.example.com",
            "a..b",
            "a.",
            "",
            "https://ci.example.com",
            "ci.example.com:8443",
            "ci.example.com/api",
            &format!("a{longest}"),
            &format!("{longest_below}e"),
        ] {
            assert!(with_egress(&json!([host])).version().is_err(), "{host}");
        }
    }

    /// Catches a correct manifest that the app refuses, and a misspelled field of a host that nobody
    /// hears about.
    #[test]
    fn both_forms_of_a_host_are_accepted() {
        let all = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
        let hosts = json!([
            "ci.example.com",
            { "host": "ci.example.com", "methods": all, "port": 8443 },
            { "host": "*.example.com" },
        ]);
        for (egress, notes) in [
            (
                hosts,
                vec!["plugin.json: usine doesn't know egress[1].port"],
            ),
            (json!([]), vec![]),
            (json!(vec!["a.example"; 32]), vec![]),
            (
                json!([{ "host": "a.example", "methods": vec!["GET"; 100] }]),
                vec![],
            ),
        ] {
            let script = with_egress(&egress);
            assert!(script.version().is_ok(), "{egress}");
            assert_eq!(script.notes(), notes);
        }
    }

    /// Catches a plugin whose hosts the app never asks about, because its version doesn't have them.
    #[test]
    fn a_version_has_the_permissions_of_its_egress() {
        let script = with_egress(&json!([
            "ci.example.com",
            { "host": "ci.example.com", "methods": ["POST"] },
        ]));
        let version = script.version().expect("a plugin");
        let asked = serde_json::to_value(version.permissions()).expect("JSON");
        let methods = ["GET", "HEAD", "POST"];
        assert_eq!(
            asked,
            json!([{ "host": "ci.example.com", "methods": methods }])
        );
    }

    /// Catches a manifest of a later version of usine that this one refuses, and a misspelled
    /// field that nobody hears about.
    #[test]
    fn an_unknown_field_is_reported_and_ignored() {
        let text = BUILDS.replace(r#""key""#, r#""shortcut""#);
        let checked = check(&text, "builds").expect("the rest is right");
        let Checked::Ours {
            contributes,
            unknown,
            ..
        } = checked
        else {
            panic!("the contract is this one: {checked:?}");
        };
        assert_eq!(contributes.commands[0].key, None);
        assert_eq!(unknown, ["contributes.commands[0].shortcut"]);
    }

    /// Catches a generated manifest that holds the window while the app registers it, and a name
    /// that fills the window.
    #[test]
    fn a_manifest_has_limits() {
        let commands = |count: usize| {
            let command = |at| format!(r#"{{ "id": "c{at}", "title": "C" }}"#);
            let commands: Vec<_> = (0..count).map(command).collect();
            let one = r#"{ "id": "open", "title": "Show failed runs", "key": "mod+shift+u" }"#;
            assert!(BUILDS.contains(one));
            check(&BUILDS.replace(one, &commands.join(",")), "builds")
        };
        assert!(commands(100).is_ok());
        assert_eq!(
            commands(101).expect_err("too many"),
            "contributes.commands has more than 100 items"
        );
        let cards = |count: usize| {
            let card = |at| format!(r#"{{ "id": "c{at}", "title": "C" }}"#);
            let cards: Vec<_> = (0..count).map(card).collect();
            let one = r#"{ "id": "runs", "title": "CI builds" }"#;
            assert!(BUILDS.contains(one));
            check(&BUILDS.replace(one, &cards.join(",")), "builds")
        };
        assert!(cards(32).is_ok());
        assert_eq!(
            cards(33).expect_err("too many"),
            "contributes.slots.overview has more than 32 items"
        );

        let pages = |count: usize| {
            let page = |at| format!(r#"{{ "id": "p{at}", "title": "P", "icon": "chart" }}"#);
            let pages: Vec<_> = (0..count).map(page).collect();
            let one = r#"{ "id": "history", "title": "Build history", "icon": "chart" }"#;
            assert!(BUILDS.contains(one));
            check(&BUILDS.replace(one, &pages.join(",")), "builds")
        };
        assert!(pages(32).is_ok());
        assert_eq!(
            pages(33).expect_err("too many"),
            "contributes.pages has more than 32 items"
        );

        let named = BUILDS.replace("Builds", &"Builds ".repeat(1_000));
        let checked = check(&named, "builds").expect("the name is text");
        let Checked::Ours { about, .. } = checked else {
            panic!("the contract is this one: {checked:?}");
        };
        assert_eq!(about.name.chars().count(), 60);
    }

    /// Catches an ID that covers the app's own commands, or that `config.json` can't tell from
    /// the ones of `init.js`.
    #[test]
    fn an_id_is_the_folders_and_not_one_of_the_app() {
        let named = |id: &str| check(&BUILDS.replace("\"builds\"", &format!("\"{id}\"")), id);
        assert!(named("ci-2").is_ok());
        for taken in ["user", "usine", "task", "nav", "page", "desktop-plugins"] {
            let error = named(taken).expect_err(taken);
            assert_eq!(error, format!("id can't be {taken}, because usine uses it"));
        }
        assert_eq!(
            check(&BUILDS, "other").expect_err("another folder"),
            "id must be the name of the folder, other"
        );
    }

    /// Catches an area of the app that a new command adds and that plugins can still take.
    #[test]
    fn the_areas_are_those_of_the_apps_commands() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/commands/ids.rs");
        let source = std::fs::read_to_string(path).expect("the IDs of the app's commands");
        let ids = source.lines().filter_map(|line| line.split('"').nth(1));
        let areas: BTreeSet<&str> = ids.filter_map(|id| Some(id.split_once('.')?.0)).collect();
        assert!(areas.contains("nav"));
        assert_eq!(areas, APP_AREAS.iter().copied().collect());
    }
}
