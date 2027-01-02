//! Which version of a script runs: after a save that fails, a stop, or another connection.

use std::cell::RefCell;
use std::io;
use std::rc::Rc;
use std::time::{Duration, Instant};

use super::super::engine::{Compiler, Trial, Work};
use super::super::imports::Reach;
use super::*;

/// What was handed to the compiler and waits.
pub(super) type Held = Rc<RefCell<Vec<Work>>>;

/// A window that compiles its scripts beside itself, once the test lets it.
pub(super) fn mount_held(scripts: Vec<ScriptFiles>) -> (Mounted, Held) {
    mount_held_in("overview", scripts)
}

pub(super) fn mount_held_in(scene: &str, scripts: Vec<ScriptFiles>) -> (Mounted, Held) {
    let held = Held::default();
    let compiler = {
        let held = Rc::clone(&held);
        beside(move |work| {
            held.borrow_mut().push(work);
            Ok(())
        })
    };
    let mounted = mount_scene(scene, (1360.0, 860.0), |state| {
        state.is_scene_fixture = false;
        state.desk_loaded = true;
        state.desktop_plugins.compiler = compiler;
        state.take_plugin_files(all(scripts, &[]));
    });
    (mounted, held)
}

/// A compiler that hands its work to `spawn`, and tries no script in another process.
pub(super) fn beside(spawn: impl Fn(Work) -> io::Result<()> + 'static) -> Compiler {
    Compiler::Beside {
        spawn: Rc::new(spawn),
        trial: |code| Ok(Reach::of(code, |_, _| {})),
    }
}

pub(super) fn compile(held: &Held) {
    for work in held.take() {
        work();
    }
}

fn runs(rt: &Runtime<AppState>, id: &str) -> bool {
    let script = rt.state.desktop_plugins.get(id).expect("script");
    script.running().is_some()
}

/// Loops for ever on its command.
const LOOPS: &str = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({
  commands: { open: () => { for (;;) {} } },
  slots: { status_bar: { item: () => ({ text: "First" }) } },
});"#;

/// The version 0.2.0 of the plugin `builds`, which calls itself Next.
fn renamed(code: &str) -> ScriptFiles {
    let manifest = json!({
        "id": "builds",
        "name": "Next",
        "version": "0.2.0",
        "contract": contract::VERSION,
        "contributes": declares("builds", "mod+shift+u"),
    });
    plugin_from(PluginSource::Installed, "builds", &manifest, code)
}

/// Every text in the window.
fn texts(rt: &Runtime<AppState>) -> Vec<String> {
    let elements = rt.elements().into_iter();
    elements.filter_map(|e| e.text).collect()
}

fn has(texts: &[String], text: &str) -> bool {
    texts.iter().any(|shown| shown == text)
}

/// Opens the details of `id` in **Desktop plugins**.
fn open_details(rt: &mut Runtime<AppState>, id: &str) {
    rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_OPEN.on(id), tx);
    });
    frame(rt);
}

/// Catches a retry that runs files which the app refused, or which don't compile, in place of the
/// version that stopped, and a stop under the name or the number of those files, also once the
/// script stays stopped.
#[test]
fn a_script_that_stopped_starts_the_version_that_ran() {
    let refusal = format!(
        "Builds requires contract 0.99. This version of usine has {}.",
        contract::VERSION
    );
    let broken = renamed("const = 1;");
    for (newer, words) in [
        (newer("console.log('wrong version ran');"), refusal.as_str()),
        (broken, "init.js"),
    ] {
        let (mut rt, _sent) = mount(vec![opens("builds", "mod+shift+u", LOOPS)], &[]);
        save(&mut rt, newer.clone());
        press(&mut rt, 'U');
        assert_eq!(entry(&rt, "builds.item"), None);
        assert!(rt.state.has_error_toast("Builds stopped: "));
        // The same files again, during the pause.
        save(&mut rt, newer);
        wait(&mut rt, 2.3);
        assert_eq!(entry(&rt, "builds.item").as_deref(), Some("First"));
        let problem = problem(&rt, "builds").expect("problem");
        assert!(problem.starts_with(words), "{problem}");
        let log = log(&rt, "builds");
        assert!(
            !log.iter().any(|line| line == "wrong version ran"),
            "{log:?}"
        );

        // The second stop is final.
        press(&mut rt, 'U');
        wait(&mut rt, 2.3);
        assert_eq!(entry(&rt, "builds.item"), None);
        open_details(&mut rt, "builds");
        let shown = texts(&rt);
        for text in ["Builds", "0.1.0", "Stopped: it ran for too long"] {
            assert!(has(&shown, text), "{text}: {shown:?}");
        }
        assert!(!has(&shown, "Next") && !has(&shown, "0.2.0"), "{shown:?}");
    }
}

/// Catches a pause that a save cuts short although its version fails, and one that a save which
/// works has to wait for.
#[test]
fn a_save_that_fails_in_the_pause_leaves_the_rest_of_it() {
    for broken in ["const = 1;", "throw new Error('not yet');"] {
        let (mut rt, _sent) = mount(vec![opens("builds", "mod+shift+u", LOOPS)], &[]);
        press(&mut rt, 'U');
        save(&mut rt, opens("builds", "mod+shift+u", broken));
        assert!(
            rt.state
                .has_error_toast("Couldn't reload Builds: init.js:1")
        );
        wait(&mut rt, 1.5);
        assert_eq!(entry(&rt, "builds.item"), None, "{broken}");
        assert_eq!(status(&rt, "builds"), Status::Error, "{broken}");
        wait(&mut rt, 0.8);
        let shown = entry(&rt, "builds.item");
        assert_eq!(shown.as_deref(), Some("First"), "{broken}");
    }

    let (mut rt, _sent) = mount(vec![opens("builds", "mod+shift+u", LOOPS)], &[]);
    press(&mut rt, 'U');
    let fixed = code("nav.board", "Fixed");
    save(&mut rt, opens("builds", "mod+shift+u", &fixed));
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("Fixed"));
}

/// Catches a pause that ends while a newer version still compiles, and that then starts the old one
/// in its place.
#[test]
fn a_save_that_still_compiles_when_the_pause_ends_replaces_the_version_that_stopped() {
    let ((mut rt, _sent), held) = mount_held(vec![opens("builds", "mod+shift+u", LOOPS)]);
    compile(&held);
    frame(&mut rt);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("First"));
    press(&mut rt, 'U');
    assert_eq!(status(&rt, "builds"), Status::Error);

    let fixed = code("nav.board", "Fixed");
    save(&mut rt, opens("builds", "mod+shift+u", &fixed));
    wait(&mut rt, 2.4);
    compile(&held);
    frame(&mut rt);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("Fixed"));
}

/// Catches a save that fails without a word because the entry that it brings on screen, and not the
/// save itself, starts the plugin.
#[test]
fn a_save_that_first_shows_an_entry_says_why_it_fails() {
    let commands = json!({ "commands": [{ "id": "open", "title": "Open builds" }] });
    let idle = plugin("builds", "Builds", commands, &code("nav.board", "Builds"));
    for (code, words) in [
        ("const = 1;", "init.js:1: Unexpected token '='"),
        ("throw new Error('not yet');", "init.js:1: not yet"),
    ] {
        let broken = opens("builds", "mod+shift+u", code);
        let toast = format!("Couldn't reload Builds: {words}");
        for before in [Vec::new(), vec![idle.clone()]] {
            let (mut rt, _sent) = mount(before, &[]);
            save(&mut rt, broken.clone());
            assert_eq!(status(&rt, "builds"), Status::Error, "{code}");
            assert!(rt.state.has_error_toast(&toast), "{code}");
        }

        // At the launch, the user saved nothing.
        let (rt, _sent) = mount(vec![broken], &[]);
        assert_eq!(status(&rt, "builds"), Status::Error, "{code}");
        assert!(!rt.state.has_error_toast("Couldn't reload"), "{code}");
    }
}

/// Catches a manifest that the running plugin gets its name from although its code failed.
#[test]
fn a_plugin_keeps_its_name_when_a_save_that_renames_it_fails() {
    let says = r#"import { definePlugin, toast } from "@usine/desktop";
export default definePlugin({
  commands: { open: () => toast("old") },
  slots: { status_bar: { item: () => ({ text: "Old" }) } },
});"#;
    let (mut rt, _sent) = mount(vec![opens("builds", "mod+shift+u", says)], &[]);
    save(&mut rt, renamed("const = 1;"));
    assert!(rt.state.has_error_toast("Couldn't reload Next: init.js:1"));

    press(&mut rt, 'U');
    assert!(rt.state.has_toast("Builds: old"));

    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("Open builds");
    frame(&mut rt);
    let shown = texts(&rt);
    assert!(has(&shown, "Builds") && !has(&shown, "Next"), "{shown:?}");
    rt.state.palette_open = false;

    open_details(&mut rt, "builds");
    let shown = texts(&rt);
    assert!(has(&shown, "Builds") && has(&shown, "0.1.0"), "{shown:?}");
    assert!(!has(&shown, "Next") && !has(&shown, "0.2.0"), "{shown:?}");

    save(&mut rt, renamed(says));
    let shown = texts(&rt);
    assert!(has(&shown, "Next") && has(&shown, "0.2.0"), "{shown:?}");
    press_key(&mut rt, Key::Escape);
    press_key(&mut rt, Key::Escape);
    press(&mut rt, 'U');
    assert!(rt.state.has_toast("Next: old"));
}

/// Catches a retry that prefers the files on disk, although their code failed at its start.
#[test]
fn a_retry_does_not_run_code_that_failed_to_start() {
    let (mut rt, _sent) = mount(vec![opens("builds", "mod+shift+u", LOOPS)], &[]);
    let fails = "console.log('new tried');\nthrow new Error('not yet');";
    save(&mut rt, opens("builds", "mod+shift+u", fails));
    let tried = |rt: &Runtime<AppState>| {
        let log = log(rt, "builds");
        log.iter().filter(|line| *line == "new tried").count()
    };
    assert_eq!(tried(&rt), 1);

    press(&mut rt, 'U');
    assert_eq!(entry(&rt, "builds.item"), None);
    wait(&mut rt, 2.3);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("First"));
    assert_eq!(tried(&rt), 1);
}

/// Catches old code that starts under the manifest of a version that failed.
#[test]
fn another_connection_starts_the_version_that_ran_with_its_own_manifest() {
    let first = opens("builds", "mod+shift+u", &code("nav.board", "First"));
    let (mut rt, _sent) = mount(vec![first], &[]);
    let contributes = json!({ "commands": [{ "id": "new", "title": "New" }] });
    save(
        &mut rt,
        plugin("builds", "Builds", contributes, "const = 1;"),
    );
    let problem_of_save = problem(&rt, "builds").expect("problem");

    connect_elsewhere(&mut rt);
    assert!(runs(&rt, "builds"));
    assert_eq!(problem(&rt, "builds"), Some(problem_of_save));
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("First"));
    press(&mut rt, 'U');
    assert_eq!(page(&rt), "nav.board:core");
}

/// Catches an engine that goes on with the data of the next instance until a newer version is
/// compiled, or for good when that version fails.
#[test]
fn no_engine_sees_two_connections() {
    let shows = r#"import { addEntry } from "@usine/desktop/init";
import { app } from "@usine/desktop";
const born = app.connection().name;
addEntry("status_bar", { id: "seen", show: () => {
  console.log(`${born} sees ${app.connection().name}`);
  return { text: "Seen" };
} });"#;
    for newer in [None, Some("const = 1;")] {
        let ((mut rt, _sent), held) = mount_held(vec![user_script(shows)]);
        compile(&held);
        frame(&mut rt);
        let first = log(&rt, "user").pop().expect("a line");
        if let Some(newer) = newer {
            save(&mut rt, user_script(newer));
        }

        connect_elsewhere(&mut rt);
        assert!(!runs(&rt, "user"));
        // The newer version fails, and the one that ran then compiles again.
        for _ in 0..3 {
            compile(&held);
            frame(&mut rt);
        }
        assert!(runs(&rt, "user"));
        let log = log(&rt, "user");
        let seen: Vec<&String> = log.iter().filter(|line| line.contains(" sees ")).collect();
        let last = "other.example.com sees other.example.com";
        assert!(
            seen.iter().all(|line| **line == first || **line == last),
            "{log:?}"
        );
        assert!(seen.iter().any(|line| **line == last), "{log:?}");
        assert_eq!(status(&rt, "user") == Status::Error, newer.is_some());
    }
}

/// Catches a window that waits for its scripts, a script that delays the first frame, and scripts
/// that all start in one frame.
#[test]
fn scripts_compile_beside_the_window_and_start_one_per_frame() {
    let scripts = vec![
        opens("builds", "mod+shift+y", &code("nav.board", "Builds")),
        opens("deploys", "mod+shift+u", &code("nav.board", "Deploys")),
        user_script(COUNTS_FAILED),
    ];
    let started = |rt: &Runtime<AppState>| {
        let ids = ["builds", "deploys", "user"].into_iter();
        ids.filter(|id| runs(rt, id)).count()
    };
    let ((mut rt, _sent), held) = mount_held(scripts);
    frame(&mut rt);
    assert!(entry(&rt, "connection").is_some(), "the window shows");
    assert_eq!((started(&rt), held.borrow().len()), (0, 3));

    compile(&held);
    for expected in 1..=3 {
        // The window can draw several frames for one tick of its clock.
        for _ in 0..3 {
            rt.invalidate();
            rt.frame(0.0);
            assert!(started(&rt) <= expected);
        }
        rt.frame(FRAME);
    }
    frame(&mut rt);
    assert_eq!(started(&rt), 3);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("Builds"));
    assert_eq!(entry(&rt, "deploys.item").as_deref(), Some("Deploys"));
}

/// Catches a script that starts before the window has shown its first frame.
#[test]
fn the_first_frame_starts_no_script() {
    let mut state = AppState::new("/tmp/usine-first-frame".into(), None);
    state.desktop_plugins.compiler = beside(|work| {
        work();
        Ok(())
    });
    state.take_plugin_files(all(vec![user_script(COUNTS_FAILED)], &[]));
    let env = rune::Env::new(true, 1.0);
    let mut rt = Runtime::new(state, crate::ui::shell::view, (1360.0, 860.0), env);
    rt.poll = Some(crate::ui::live_clock::poll_live_timers);
    rt.frame(0.0);
    assert!(!runs(&rt, "user"));
    rt.frame(FRAME);
    assert!(runs(&rt, "user"));
}

/// Catches a script that stays in **Loading** for ever, with the commands that wait for it, when
/// the system has no thread left to compile it.
#[test]
fn a_script_that_cannot_be_compiled_now_says_so() {
    let builds = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.is_scene_fixture = false;
        let refuse = |_| Err(io::Error::other("no thread is left"));
        state.desktop_plugins.compiler = beside(refuse);
        drop(
            state
                .slots
                .set_layout(&json!({ "status_bar": ["connection"] })),
        );
        drop(state.commands.set_keymap(&json!({ "mod+u": "nav.typo" })));
        state.take_plugin_files(all(vec![user_script(COUNTS_FAILED), builds], &[]));
    });
    let words = "The script can't be compiled now: no thread is left";
    frame(&mut rt);
    assert_eq!(problem(&rt, "user").as_deref(), Some(words));
    assert!(rt.state.has_toast("nav.typo"), "the unknown IDs are named");

    press(&mut rt, 'U');
    frame(&mut rt);
    assert_eq!(problem(&rt, "builds").as_deref(), Some(words));
    let toast = format!("Open builds failed: {words}");
    assert!(rt.state.has_error_toast(&toast));
}

/// Catches a script that the app compiles although its trial says that this would end the app.
#[test]
fn a_script_that_fails_its_trial_is_not_compiled() {
    let start = |trial: Option<Trial>| {
        mount_scene("overview", (1360.0, 860.0), |state| {
            state.is_scene_fixture = false;
            if let (Some(tried), Compiler::Beside { trial, .. }) =
                (trial, &mut state.desktop_plugins.compiler)
            {
                *trial = tried;
            }
            state.take_plugin_files(all(vec![user_script(COUNTS_FAILED)], &[]));
        })
        .0
    };
    let fails = |mut rt: Runtime<AppState>| {
        let deadline = Instant::now() + Duration::from_secs(20);
        while status(&rt, "user") == Status::Loading {
            assert!(Instant::now() < deadline, "it still compiles");
            std::thread::sleep(Duration::from_millis(5));
            frame(&mut rt);
        }
        assert_eq!(entry(&rt, "user.failed"), None);
        problem(&rt, "user").expect("problem")
    };
    const REFUSAL: &str = "init.js nests its code too deeply";
    let refuses: Trial = |_| Err(REFUSAL.to_owned());
    assert_eq!(fails(start(Some(refuses))), REFUSAL);

    // Without another trial, the app uses its own. That starts this test program, which doesn't
    // know how to try a script.
    let own = fails(start(None));
    assert!(own.starts_with("The script can't be checked: "), "{own}");
}

/// Catches a change in `init.js` that takes all its commands away without a word, because the app
/// can't read what is registered.
#[test]
fn what_was_registered_stays_when_the_new_list_cannot_be_read() {
    let breaks = format!(
        r#"{COUNTS_FAILED}
addCommand({{ id: "break", title: "Break", key: "mod+shift+y", run: () => {{
  Array.prototype.map = () => {{ throw new Error("no map"); }};
  addCommand({{ id: "late", title: "Late", run: () => {{}} }});
}} }});"#
    );
    let (mut rt, _sent) = mount(vec![user_script(&breaks)], &[]);
    press(&mut rt, 'Y');
    assert!(rt.state.commands.can_run(&"user.failed".into(), &rt.state));
    assert_eq!(status(&rt, "user"), Status::Error);
    let problem = problem(&rt, "user").expect("problem");
    assert!(problem.contains("no map"), "{problem}");

    // At the start, a version whose list can't be read doesn't replace the one that runs.
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    let broken =
        format!("Array.prototype.map = () => {{ throw new Error('no map'); }};\n{COUNTS_FAILED}");
    save(&mut rt, user_script(&broken));
    assert!(rt.state.commands.can_run(&"user.failed".into(), &rt.state));
    assert!(rt.state.has_error_toast("Couldn't reload init.js: "));
}

/// Catches an ID that the script has no handler for, but every JavaScript object has a function.
#[test]
fn an_inherited_function_is_no_handler() {
    let contributes = json!({ "commands": [{ "id": "constructor", "title": "Construct" }] });
    let empty = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({ commands: {} });"#;
    let (mut rt, _sent) = mount(vec![plugin("builds", "Builds", contributes, empty)], &[]);
    rt.update(|state, tx| {
        state.run_command("builds.constructor", tx);
    });
    frame(&mut rt);
    let words = "init.js has no handler for the command constructor";
    assert_eq!(problem(&rt, "builds").as_deref(), Some(words));
}

/// Catches a key that stays free after the script took that back, and chords that nobody can press
/// but that no error names.
#[test]
fn a_script_frees_a_key_and_gives_it_back() {
    let frees = r#"import { addCommand, bindKey } from "@usine/desktop/init";
const giveBack = bindKey("mod+shift+u", null);
addCommand({ id: "back", title: "Back", key: "mod+shift+y", run: () => giveBack() });"#;
    let builds = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let (mut rt, _sent) = mount(vec![builds, user_script(frees)], &[]);
    press(&mut rt, 'U');
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, 'Y');
    press(&mut rt, 'U');
    assert_eq!(page(&rt), "nav.board:core");

    let wrong = opens("builds", "mod+nothing+u", &code("nav.board", "Builds"));
    let binds = r#"import { bindKey } from "@usine/desktop/init"; bindKey("mod+nothing+u", null);"#;
    let (rt, _sent) = mount(vec![wrong, user_script(binds)], &[]);
    let words = "contributes.commands[0].key isn't a key chord";
    assert_eq!(problem(&rt, "builds").as_deref(), Some(words));
    let words = problem(&rt, "user").expect("problem");
    assert!(
        words.contains("There is no key \"mod+nothing+u\""),
        "{words}"
    );
}

/// Catches a typo in the ID of a command that `bindKey` gets and that nothing tells the user, one
/// that fills the log, and a line about a command that comes later or that its plugin brings back.
#[test]
fn a_key_for_a_command_that_does_not_exist_is_named_once() {
    let init = r#"import { addCommand, bindKey } from "@usine/desktop/init";
addCommand({ id: "failed", title: "Failed", run: () => {} });
bindKey("mod+u", "user.faild");
bindKey("mod+y", "user.late");
bindKey("mod+j", "builds.open");
bindKey("mod+o", "builds.opne");
bindKey("mod+p", "deploys.open");
bindKey("mod+i", "nav.loops:core");
setTimeout(() => addCommand({ id: "late", title: "Late", run: () => {} }), 100);"#;
    let builds = opens("builds", "mod+shift+b", &code("nav.board", "Builds"));
    // Its `plugin.json` doesn't say which commands it has.
    let manifest = json!({ "id": "deploys" });
    let deploys = plugin_from(PluginSource::Installed, "deploys", &manifest, "");
    let (mut rt, _sent) = mount(vec![user_script(init), builds, deploys], &["builds"]);
    let named = [
        "mod+u is bound to user.faild, which isn't a command.",
        "mod+y is bound to user.late, which isn't a command.",
        "mod+o is bound to builds.opne, which isn't a command.",
    ];
    assert_eq!(log(&rt, "user"), named);
    wait(&mut rt, 0.5);
    assert!(rt.state.chord("user.late").is_some());
    assert_eq!(log(&rt, "user"), named);

    save(&mut rt, user_script(&init.replace("faild", "fail")));
    let last = log(&rt, "user").split_off(3);
    assert!(last[0].contains("user.fail,"), "{last:?}");
}

/// Catches a typo that nobody hears about because the app refuses the plugin, although its
/// `plugin.json` says which commands it has.
#[test]
fn a_key_for_a_refused_plugin_is_checked_against_its_manifest() {
    let init = r#"import { bindKey } from "@usine/desktop/init";
bindKey("mod+j", "builds.open");
bindKey("mod+o", "builds.opne");"#;
    let manifest = |key: &str| {
        json!({
            "id": "builds",
            "name": "Builds",
            "version": "0.1.0",
            "contract": contract::VERSION,
            "contributes": declares("builds", key),
        })
        .to_string()
    };
    let (complete, wrong_key) = (manifest("mod+shift+b"), manifest("mod+nokey"));
    let works = code("nav.board", "Builds");
    for (files, words) in [
        (
            vec![("plugin.json", complete.as_str())],
            "init.js is missing",
        ),
        (
            vec![("plugin.json", wrong_key.as_str()), ("init.js", &works)],
            "contributes.commands[0].key isn't a key chord",
        ),
    ] {
        let place = Place::Plugin {
            folder: "builds".to_owned(),
            source: PluginSource::Installed,
        };
        let (rt, _sent) = mount(vec![user_script(init), script(place, &files)], &[]);
        assert_eq!(problem(&rt, "builds").as_deref(), Some(words));
        let named = ["mod+o is bound to builds.opne, which isn't a command."];
        assert_eq!(log(&rt, "user"), named, "{words}");
    }
}

/// Catches a typo that nobody hears about because a folder that can't be a plugin, or a plugin that
/// can't have such a command, has the first word of its ID.
#[test]
fn a_folder_without_a_readable_manifest_hides_only_keys_for_commands_it_could_have() {
    let init = r#"import { bindKey } from "@usine/desktop/init";
bindKey("mod+u", "nav.overveiw");
bindKey("mod+j", "builds.open");
bindKey("mod+o", "builds");
bindKey("mod+y", "builds.Open");"#;
    let refused = |id: &str| {
        let manifest = json!({ "id": id });
        plugin_from(PluginSource::Installed, id, &manifest, "")
    };
    let scripts = vec![user_script(init), refused("nav"), refused("builds")];
    let (rt, _sent) = mount(scripts, &[]);
    let named = [
        "mod+u is bound to nav.overveiw, which isn't a command.",
        "mod+o is bound to builds, which isn't a command.",
        "mod+y is bound to builds.Open, which isn't a command.",
    ];
    assert_eq!(log(&rt, "user"), named);
}

/// Catches a way to import a file that runs without it, and an import that the engine erases, or a
/// function of the script with the name `require`, that brings in the error of its file.
#[test]
fn every_import_brings_in_its_file_and_a_type_brings_in_none() {
    let plugin = |init: &str| {
        let manifest = json!({
            "id": "builds",
            "name": "Builds",
            "version": "0.1.0",
            "contract": contract::VERSION,
            "contributes": { "slots": { "status_bar": [{ "id": "item" }] } },
        });
        let init = format!(
            r#"import {{ definePlugin }} from "@usine/desktop";
{init}
export default definePlugin({{ slots: {{ status_bar: {{ item: () => ({{ text }}) }} }} }});"#
        );
        let place = Place::Plugin {
            folder: "builds".to_owned(),
            source: PluginSource::Installed,
        };
        let files = [
            ("plugin.json", manifest.to_string()),
            ("init.tsx", init),
            ("lib/text.ts", "export const text = 'here';".to_owned()),
            (
                "lib/default.jsx",
                "export { text as default } from '../lib/text.js';".to_owned(),
            ),
            ("lib/index.js", "export * from './text';".to_owned()),
            (
                "lib/common.js",
                "exports.text = require('@self/lib/text').text;".to_owned(),
            ),
            (
                "lib/runs.js",
                "// Nothing takes a name from this.".to_owned(),
            ),
            ("data.json", r#"{ "text": "here" }"#.to_owned()),
            (
                "broken.ts",
                "export type Text = string; const = 1;".to_owned(),
            ),
        ];
        let files = files.each_ref().map(|(path, text)| (*path, text.as_str()));
        script(place, &files)
    };
    for init in [
        "import { text } from './lib/text';",
        "import { text } from './lib/text.js';",
        "import text from './lib/default.jsx';",
        "import { text } from './lib';",
        "import * as lib from './lib/common'; const { text } = lib;",
        "import './lib/runs.js'; const text = 'here';",
        "import { text } from './data.json';",
        "const { text } = require('./data');",
        "const { text } = require(('./lib/text'));",
        "const { text } = require('./lib/text' as const);",
        "const { text } = require(`./lib/text`);",
        "declare const require: (path: string) => any; const { text } = require('./lib/text');",
        "import './lib/text'; const path = './lib/text'; const { text } = require(path);",
        "import './lib/text'; const load = require; const { text } = load('./lib/text');",
        "const own = (require: any) => require('./broken'); const text = own(() => 'here');",
        "import type { Text } from './broken'; const text: Text = 'here';",
        "import { type Text } from './broken'; const text: Text = 'here';",
        "export type { Text } from './broken'; const text = 'here';",
        "declare module 'tools' { import { Text } from '@self/broken'; } const text = 'here';",
        "declare module 'tools' { export * from './broken'; } const text = 'here';",
        "declare global { class Own extends require('./broken').Own {} } const text = 'here';",
        "declare namespace own { const a = require('./broken'); } const text = 'here';",
        "declare enum Own { A = require('./broken').a } const text = 'here';",
        "declare const own = require('./broken'); const text = 'here';",
        "declare class Own extends require('./broken').Own {} const text = 'here';",
        "function own(a = require('./broken')): any; function own() {} const text = 'here';",
        "interface Own { [require('./broken').a]: string } const text = 'here';",
        "type Own = { [require('./broken').a]: string }; const text = 'here';",
        "abstract class Own { abstract [require('./broken').a]: string } const text = 'here';",
        "abstract class Own { abstract [require('./broken').a](): void } const text = 'here';",
        "abstract class Own { abstract accessor [require('./broken').a]: any } const text = 'here';",
        "class Own { declare [require('./broken').a]: string } const text = 'here';",
    ] {
        let (rt, _sent) = mount(vec![plugin(init)], &[]);
        let shown = entry(&rt, "builds.item");
        assert_eq!(
            shown.as_deref(),
            Some("here"),
            "{init}: {:?}",
            log(&rt, "builds")
        );
    }
}

/// Catches a typo in a field that whoever writes the plugin only finds by luck, and one that takes
/// an installed plugin's entry away.
#[test]
fn an_unknown_field_is_an_error_only_in_a_folder_of_the_command_line() {
    let typo = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({
  commands: { open: () => {} },
  slots: { status_bar: { item: () => ({ text: "Typo", colour: "red" }) } },
});"#;
    let manifest = json!({
        "id": "builds",
        "name": "Builds",
        "version": "0.1.0",
        "contract": contract::VERSION,
        "contributes": declares("builds", "mod+shift+u"),
    });
    let show = |source| {
        let builds = plugin_from(source, "builds", &manifest, typo);
        let (rt, _sent) = mount(vec![builds], &[]);
        (
            entry(&rt, "builds.item").expect("entry"),
            problem(&rt, "builds"),
        )
    };
    assert_eq!(show(PluginSource::Installed), ("Typo".to_owned(), None));
    let words = "builds.item: there is no field colour".to_owned();
    let refused = ("Builds".to_owned(), Some(words));
    assert_eq!(show(PluginSource::LaunchOption), refused);
}
