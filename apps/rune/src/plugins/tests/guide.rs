//! The examples of the guides "Customize the desktop app" and "Write a desktop plugin", and the
//! example `workers`.

use usine_rune_core::api::types::PreflightCheckView;
use usine_rune_core::plugins::{HttpError, HttpErrorCode, PluginResponse};

use super::display::{Shown, in_details};
use super::*;

const CUSTOMIZE: &str =
    include_str!("../../../../docs/src/content/docs/guides/customize-the-desktop-app.md");
const WRITE: &str =
    include_str!("../../../../docs/src/content/docs/guides/write-a-desktop-plugin.md");

/// The code blocks of `guide`, each with the file in its title.
fn blocks(guide: &str) -> Vec<(String, String)> {
    let mut blocks = Vec::<(String, String)>::new();
    let mut open = false;
    for line in guide.lines() {
        // The blocks within a step are indented, which means nothing in JavaScript and JSON.
        let line = line.trim();
        match (line.strip_prefix("```"), open) {
            (Some(_), true) => open = false,
            (Some(info), false) => {
                let title = info.split_once("title=\"").map(|(_, title)| title);
                let title = title.and_then(|title| title.strip_suffix('"'));
                let title = title.unwrap_or_else(|| panic!("a block without a title: {info}"));
                blocks.push((title.to_owned(), String::new()));
                open = true;
            }
            (None, true) => {
                let (_, text) = blocks.last_mut().expect("the open block");
                text.push_str(line);
                text.push('\n');
            }
            (None, false) => {}
        }
    }
    blocks
}

/// `init.js` of the guide. Its blocks continue one file, as a reader who follows the steps has it.
fn init() -> Vec<ScriptFiles> {
    let blocks = blocks(CUSTOMIZE).into_iter();
    let code = blocks.filter(|(file, _)| file == "init.js");
    let code: String = code.map(|(_, text)| text).collect();
    vec![user_script(&code)]
}

/// Catches an example that doesn't run as the guide has it, a second shortcut that does nothing, and
/// a clock that stands still.
#[test]
fn the_examples_of_the_guide_run_together() {
    let (mut rt, _sent) = mount(init(), &[]);
    let desk = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    assert_eq!(
        status(&rt, "user"),
        Status::On,
        "{:?}",
        problem(&rt, "user")
    );
    assert_eq!(log(&rt, "user"), Vec::<String>::new());
    assert_eq!(entry(&rt, "user.failed").as_deref(), Some("2 failed"));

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

    assert_eq!(in_details(&mut rt, "user", "user.failed"), Shown::Key);
    rt.state.route = Route::Workers;
    frame(&mut rt);
    rt.click("status-user.failed");
    frame(&mut rt);
    assert_eq!(page(&rt), "nav.overview", "the entry");
    rt.state.route = Route::Workers;
    frame(&mut rt);
    press(&mut rt, 'u');
    assert_eq!(page(&rt), "nav.overview", "the second shortcut");
}

/// Catches an example of a request that shows nothing, or hides that the service doesn't answer.
#[test]
fn the_card_of_the_guide_shows_the_answer_and_the_error() {
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.take_plugin_files(all(init(), &[]));
    });
    frame(&mut rt);
    let shows = |rt: &Runtime<AppState>, text: &str| {
        let mut elements = rt.elements().into_iter();
        elements.any(|e| e.path.contains("/overview-content/") && e.text.as_deref() == Some(text))
    };
    assert!(shows(&rt, "Reading the status…"));
    let response = |status, text: &str| PluginResponse {
        status,
        headers: std::collections::BTreeMap::new(),
        text: text.to_owned(),
    };
    let status =
        r#"{ "status": { "indicator": "none", "description": "All Systems Operational" } }"#;
    let failure = HttpError {
        code: HttpErrorCode::Timeout,
        message: "No answer from www.githubstatus.com in 15 seconds".to_owned(),
    };
    let answers = [
        (Ok(response(200, status)), "All Systems Operational"),
        (Ok(response(503, "")), "The status page answered 503"),
        (
            Ok(response(200, r#"{ "status": "up" }"#)),
            "The status page answered without a status",
        ),
        (
            Err(failure),
            "No answer from www.githubstatus.com in 15 seconds",
        ),
    ];
    for (result, text) in answers {
        let asked = std::iter::from_fn(|| sent.try_recv().ok());
        let asked = asked.filter_map(|command| match command {
            AppCommand::PluginFetch { request, .. } => Some(request),
            _ => None,
        });
        let [request] = asked.collect::<Vec<_>>()[..] else {
            panic!("one request before {text}");
        };
        let event = BackendEvent::PluginFetched {
            plugin: "user".to_owned(),
            request,
            result,
        };
        apply(&mut rt, event);
        frame(&mut rt);
        assert!(shows(&rt, text), "{text}");
        wait(&mut rt, 61.0);
    }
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
        let (mut rt, _sent) = mount_in(scene, init(), &[]);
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

/// Catches an example of a page that draws nothing or throws, and a manifest that the app refuses.
#[test]
fn the_page_of_the_guide_opens_from_init_js_and_from_a_plugin() {
    let blocks = blocks(CUSTOMIZE).into_iter();
    let manifests = blocks.filter(|(file, _)| file == "plugin.json");
    let [(_, manifest)] = &manifests.collect::<Vec<_>>()[..] else {
        panic!("one plugin.json");
    };
    let manifest = serde_json::from_str(manifest).expect("JSON");
    let code = r#"import { definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
export default definePlugin({ pages: { runs: () => ui.text("No runs") } });"#;
    let declared = plugin_from(PluginSource::Installed, "ci-builds", &manifest, code);
    let scripts = init().into_iter().chain([declared]).collect();
    let (mut rt, _sent) = mount(scripts, &[]);
    for (target, last) in [("user.runs", "Succeeded"), ("ci-builds.runs", "No runs")] {
        rt.update(|state, tx| {
            state.run_command(ids::PAGE_OPEN.on(target), tx);
        });
        frame(&mut rt);
        frame(&mut rt);
        let inside = rt.elements().into_iter();
        let inside = inside.filter(|e| !e.exiting && e.path.contains("/plugin-page"));
        let texts: Vec<String> = inside.filter_map(|e| e.text).collect();
        assert_eq!(texts[0], "All recent runs", "{target}");
        assert_eq!(texts.last().map(String::as_str), Some(last), "{texts:?}");
    }
}

/// Catches a step of the guide whose files don't run together, or show something else than it says.
#[test]
fn each_step_of_the_guide_changes_the_new_plugin() {
    let steps = blocks(WRITE);
    let files: Vec<&str> = steps.iter().map(|(file, _)| file.as_str()).collect();
    assert_eq!(
        files,
        [
            "init.js",
            "plugin.json",
            "init.js",
            "init.js",
            "init.js",
            "init.js"
        ]
    );
    let [
        (_, card),
        (_, manifest),
        (_, sections),
        (_, table),
        (_, slots),
        (_, keeps),
    ] = &steps[..]
    else {
        panic!("three steps, two parts of the example, and a last version");
    };
    let workers = include_str!("../../../../../examples/desktop-plugins/workers/init.js");
    let workers: Vec<&str> = workers.lines().map(str::trim).collect();
    for part in [table, slots] {
        assert!(workers.join("\n").contains(part.trim()), "{part}");
    }
    let created = include_str!("../../../../../examples/desktop-plugins/hello/plugin.json");
    let created = created.replace("\"hello\"", "\"ci-builds\"");
    let created = created.replace("\"Hello\"", "\"CI builds\"");
    let plugin = |manifest: &str, code: &str| {
        let manifest = serde_json::from_str(manifest).expect("JSON");
        plugin_from(PluginSource::LaunchOption, "ci-builds", &manifest, code)
    };
    let inside = |rt: &Runtime<AppState>, part: &str| -> Vec<String> {
        let inside = rt.elements().into_iter().filter(|e| e.path.contains(part));
        inside.filter_map(|e| e.text).collect()
    };

    let (mut rt, _sent) = mount_in("agent-detail", vec![plugin(&created, card)], &[]);
    let desk = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    rt.state.route = Route::Overview;
    frame(&mut rt);
    let shown = inside(&rt, "/plugin-card-ci-builds.card/");
    assert_eq!(
        shown,
        ["CI builds", "Recent runs", "2 failed", "Open tasks"]
    );

    save(&mut rt, plugin(manifest, card));
    let words = "Couldn't reload CI builds: init.js has no handler for the section to-check";
    assert!(rt.state.has_error_toast(words));
    assert!(!inside(&rt, "/plugin-card-ci-builds.card/").is_empty());

    save(&mut rt, plugin(manifest, sections));
    assert_eq!(status(&rt, "ci-builds"), Status::On);
    let sidebar = inside(&rt, "/section-ci-builds.to-check/");
    assert_eq!(sidebar.first().map(String::as_str), Some("To check"));
    assert_eq!(sidebar.len(), 3, "{sidebar:?}");
    rt.update(|state, tx| {
        state.run_command(ids::AGENT_OPEN.on("coding-agent"), tx);
    });
    frame(&mut rt);
    frame(&mut rt);
    let section = inside(&rt, "/plugin-agent-section-ci-builds.agent-runs/");
    assert_eq!(section.last().map(String::as_str), Some("Failed"));

    save(&mut rt, plugin(manifest, keeps));
    let mut desk = super::desk(&rt, 2);
    desk.last_outcomes[0].run = sample_run_summary("run-0", "core/review", "Succeeded");
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    rt.state.route = Route::Overview;
    frame(&mut rt);
    let card = "/plugin-card-ci-builds.card/";
    assert_eq!(
        inside(&rt, card)[1..],
        ["Only failed", "core/review", "core/implement"]
    );
    let switch = rt.elements().into_iter();
    let mut switch = switch.filter(|e| e.path.contains(card) && e.role == "switch");
    let [x, y, _, h] = switch.next().expect("the switch").rect;
    rt.pointer_move(x + 4.0, y + h / 2.0);
    rt.pointer_down(x + 4.0, y + h / 2.0);
    rt.pointer_up(x + 4.0, y + h / 2.0);
    frame(&mut rt);
    // The run that leaves fades out first.
    frame(&mut rt);
    assert_eq!(inside(&rt, card)[1..], ["Only failed", "core/implement"]);
    assert_eq!(
        log(&rt, "ci-builds").len(),
        1,
        "{:?}",
        log(&rt, "ci-builds")
    );
}

/// Catches an example that doesn't start, a table without the workers, a page that the palette doesn't
/// open, and a row that opens another worker.
#[test]
fn the_workers_example_opens_its_page_and_a_worker() {
    let manifest = include_str!("../../../../../examples/desktop-plugins/workers/plugin.json");
    let manifest = serde_json::from_str(manifest).expect("JSON");
    let code = include_str!("../../../../../examples/desktop-plugins/workers/init.js");
    let source = PluginSource::LaunchOption;
    let scripts = vec![plugin_from(source, "workers", &manifest, code)];
    let (mut rt, _sent) = mount(scripts, &[]);
    let mut desk = desk(&rt, 0);
    let worker = desk.workers.first().cloned().expect("a worker");
    desk.workers = [("idle", 0, false), ("busy", 2, false), ("off", 0, true)]
        .map(|(name, used, paused)| {
            let mut worker = worker.clone();
            (worker.name, worker.paused) = (name.to_owned(), paused);
            (worker.slots.leased, worker.slots.capacity) = (used, 2);
            worker.preflight = (!paused).then(|| PreflightCheckView::Passed {
                checked_at: chrono::Utc::now().to_rfc3339(),
            });
            worker
        })
        .to_vec();
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    let inside = |rt: &Runtime<AppState>, part: &str| {
        let inside = rt.elements().into_iter();
        let inside = inside.filter(|e| !e.exiting && e.path.contains(part));
        inside.filter(|e| e.text.is_some()).collect::<Vec<_>>()
    };
    let table = [
        "Worker",
        "Slots",
        "State",
        "Last preflight",
        "idle",
        "0 / 2",
        "Available",
        "just now",
        "busy",
        "2 / 2",
        "Full",
        "just now",
        "off",
        "0 / 2",
        "Paused",
        "None",
    ];
    let texts = |shown: &[rune::ElementInfo]| -> Vec<String> {
        shown.iter().filter_map(|e| e.text.clone()).collect()
    };
    let card = texts(&inside(&rt, "/plugin-card-workers.card/"));
    assert_eq!(
        (card[0].as_str(), &card[1..]),
        ("Workers", &table.map(str::to_owned)[..])
    );

    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("Worker slots");
    rt.state.palette_query.focused = true;
    frame(&mut rt);
    press_key(&mut rt, Key::Enter);
    frame(&mut rt);
    assert_eq!(page(&rt), "page.open:workers.all");
    let shown = inside(&rt, "/plugin-page");
    assert_eq!(texts(&shown)[1..], table);
    let meters = rt.elements().into_iter();
    let meters = meters.filter(|e| e.path.contains("/plugin-page") && e.role == "meter");
    let meters: Vec<_> = meters.filter_map(|e| e.label).collect();
    assert_eq!(meters, ["0 of 2 slots", "2 of 2 slots", "0 of 2 slots"]);
    let problems = (problem(&rt, "workers"), log(&rt, "workers"));
    assert_eq!(problems, (None, Vec::new()));

    let busy = shown.iter().find(|e| e.text.as_deref() == Some("busy"));
    let [x, y, _, h] = busy.expect("the row").rect;
    rt.pointer_move(x, y + h / 2.0);
    rt.pointer_down(x, y + h / 2.0);
    rt.pointer_up(x, y + h / 2.0);
    frame(&mut rt);
    assert_eq!(page(&rt), "worker.open:busy");
}
