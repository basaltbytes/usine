//! The examples of the guide "Customize the desktop app".

use std::collections::BTreeMap;

use super::display::{Shown, in_details};
use super::*;

const GUIDE: &str =
    include_str!("../../../../docs/src/content/docs/guides/customize-the-desktop-app.md");

/// The code blocks of the guide under the path in their titles. Blocks with one title continue one
/// file, as a reader who follows the steps has it.
fn examples() -> BTreeMap<String, String> {
    let mut files = BTreeMap::<String, String>::new();
    let mut open: Option<String> = None;
    for line in GUIDE.lines() {
        // The blocks within a step are indented, which means nothing in JavaScript and JSON.
        let line = line.trim();
        match (line.strip_prefix("```"), &open) {
            (Some(_), Some(_)) => open = None,
            (Some(info), None) => {
                let title = info.split_once("title=\"").map(|(_, title)| title);
                let title = title.and_then(|title| title.strip_suffix('"'));
                let title = title.unwrap_or_else(|| panic!("a block without a title: {info}"));
                open = Some(title.to_owned());
            }
            (None, Some(path)) => {
                let file = files.entry(path.clone()).or_default();
                file.push_str(line);
                file.push('\n');
            }
            (None, None) => {}
        }
    }
    files
}

/// `init.js` and the plugin of the guide.
fn scripts() -> Vec<ScriptFiles> {
    let mut files = examples();
    let init = files.remove("init.js").expect("init.js");
    let manifest = files.remove("plugins/builds/plugin.json");
    let manifest = serde_json::from_str(&manifest.expect("plugin.json")).expect("JSON");
    let code = files.remove("plugins/builds/init.js").expect("the code");
    assert!(files.is_empty(), "nothing runs {:?}", files.keys());

    vec![
        user_script(&init),
        plugin_from(PluginSource::LaunchOption, "builds", &manifest, &code),
    ]
}

/// Catches an example that doesn't run as the guide has it, one that takes the key or the title of
/// another one, a second shortcut that does nothing, and a clock that stands still.
#[test]
fn the_examples_of_the_guide_run_together() {
    let (mut rt, _sent) = mount(scripts(), &[]);
    let desk = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    for id in ["user", "builds"] {
        assert_eq!(status(&rt, id), Status::On, "{:?}", problem(&rt, id));
        assert_eq!(log(&rt, id), Vec::<String>::new(), "{id}");
    }
    assert_eq!(entry(&rt, "user.failed").as_deref(), Some("2 failed"));
    assert_eq!(entry(&rt, "builds.running").as_deref(), Some("Builds"));

    let shown = rt.elements().into_iter().filter_map(|e| {
        let on_page = e.path.contains("/overview-content/");
        e.text.filter(|_| on_page)
    });
    let shown: Vec<String> = shown.collect();
    let sidebar = rt.elements().into_iter();
    let sidebar = sidebar.filter(|e| e.path.contains("/section-user.to-check/"));
    let sidebar: Vec<String> = sidebar.filter_map(|e| e.text).collect();
    assert_eq!(sidebar[..3], ["To check", "Failed runs", "2"]);
    for text in ["Failed runs", "2 failed", "Open the board", "Projects"] {
        assert!(shown.iter().any(|on| on == text), "{text} in {shown:?}");
    }

    let before = entry(&rt, "user.clock").expect("the clock");
    let changes = (0..40).any(|_| {
        std::thread::sleep(std::time::Duration::from_millis(50));
        wait(&mut rt, 1.0);
        entry(&rt, "user.clock").is_some_and(|now| now != before)
    });
    assert!(changes, "the clock stays at {before}");

    let examples = [
        ("user", "user.failed", "status-user.failed"),
        ("builds", "builds.open", "status-builds.running"),
    ];
    for (id, command, item) in examples {
        assert_eq!(in_details(&mut rt, id, command), Shown::Key, "{command}");
        rt.state.route = Route::Workers;
        frame(&mut rt);
        rt.click(item);
        frame(&mut rt);
        assert_eq!(page(&rt), "nav.overview", "{command}");
    }
    rt.state.route = Route::Workers;
    frame(&mut rt);
    press(&mut rt, 'u');
    assert_eq!(page(&rt), "nav.overview", "the second shortcut");

    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("Show");
    frame(&mut rt);
    let titles = examples.map(|(_, command, _)| {
        let row = format!("/palette-item-{command}/");
        let mut inside = rt.elements().into_iter().filter(|e| e.path.contains(&row));
        inside.find_map(|e| e.text).expect("a row in the palette")
    });
    assert_ne!(titles[0], titles[1]);
}

/// Catches an example of an inspector section that draws nothing or throws.
#[test]
fn the_sections_of_the_guide_show_in_both_inspectors() {
    let pages = [
        (
            "agent-detail",
            ids::AGENT_OPEN.on("coding-agent"),
            "/plugin-agent-section-user.agent-runs/",
            "Succeeded",
        ),
        (
            "worker-detail",
            ids::WORKER_OPEN.on("local-worker"),
            "/plugin-worker-section-user.load/",
            "1 of 4 slots in use",
        ),
    ];
    for (scene, open, section, last) in pages {
        let (mut rt, _sent) = mount_in(scene, scripts(), &[]);
        rt.update(|state, tx| {
            state.run_command(open, tx);
        });
        frame(&mut rt);
        frame(&mut rt);
        let inside = rt
            .elements()
            .into_iter()
            .filter(|e| e.path.contains(section));
        let texts: Vec<String> = inside.filter_map(|e| e.text).collect();
        assert_eq!(texts.last().map(String::as_str), Some(last), "{texts:?}");
    }
}
