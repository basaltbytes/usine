//! The requests that scripts send to other services.

use std::collections::BTreeMap;
use std::sync::Weak;

use usine_rune_core::plugins::{HttpError, HttpErrorCode, PluginResponse};

use super::*;
use crate::ui::tests::traced;

/// A request that the window gave to the runtime.
struct Out {
    number: u64,
    path: String,
    wanted: Weak<()>,
}

/// The requests that went out since the last time.
fn out(sent: &mut UnboundedReceiver<AppCommand>) -> Vec<Out> {
    let commands = std::iter::from_fn(|| sent.try_recv().ok());
    commands
        .filter_map(|command| match command {
            AppCommand::PluginFetch {
                plugin,
                request,
                what,
                wanted,
            } => {
                assert_eq!(plugin, "user");
                let path = what.url().path().to_owned();
                Some(Out {
                    number: request,
                    path,
                    wanted,
                })
            }
            _ => None,
        })
        .collect()
}

fn paths(out: &[Out]) -> Vec<&str> {
    out.iter().map(|out| out.path.as_str()).collect()
}

fn says(text: &str) -> Result<PluginResponse, HttpError> {
    Ok(PluginResponse {
        status: 200,
        headers: BTreeMap::new(),
        text: text.to_owned(),
    })
}

fn no_answer() -> HttpError {
    HttpError {
        code: HttpErrorCode::Timeout,
        message: "No answer from ci.example.com in 15 seconds".to_owned(),
    }
}

/// Has the runtime answer the request `number`.
fn arrive(rt: &mut Runtime<AppState>, number: u64, result: Result<PluginResponse, HttpError>) {
    let event = BackendEvent::PluginFetched {
        plugin: "user".to_owned(),
        request: number,
        result,
    };
    apply(rt, event);
}

/// An `init.js` with the command `go` on mod+shift+u.
fn on_press(run: &str) -> ScriptFiles {
    user_script(&format!(
        r#"import {{ addCommand }} from "@usine/desktop/init";
import {{ http }} from "@usine/desktop";
const site = "https://ci.example.com";
const tell = (error) => console.log(`${{error.name}} ${{error.code}}: ${{error.message}}`);
addCommand({{ id: "go", title: "Load builds", key: "mod+shift+u", run: () => {{ {run} }} }});"#
    ))
}

type Change<'a> = &'a dyn Fn(&mut Runtime<AppState>);

const TOO_MANY: &str = "Too many requests: 60 in a minute";

/// Catches a plugin that sends a request although the user approved no host of it.
#[test]
fn a_plugin_sends_no_request() {
    let code = r#"import { definePlugin, http } from "@usine/desktop";
const tell = (error) => console.log(`${error.name} ${error.code}: ${error.message}`);
export default definePlugin({
  commands: { open: () => { http.fetch("https://ci.example.com").catch(tell); } },
  slots: { status_bar: { item: () => ({ text: "Builds" }) } },
});"#;
    let manifest = json!({
        "id": "builds",
        "name": "Builds",
        "version": "0.1.0",
        "contract": contract::VERSION,
        "contributes": declares("builds", "mod+shift+u"),
    });
    for source in [PluginSource::Installed, PluginSource::LaunchOption] {
        let script = plugin_from(source, "builds", &manifest, code);
        let (mut rt, mut sent) = mount(vec![script], &[]);
        press(&mut rt, 'U');
        frame(&mut rt);
        let refusal = "Plugins can't send requests";
        let expected = [
            refusal.to_owned(),
            format!("HttpError not_allowed: {refusal}"),
        ];
        assert_eq!(log(&rt, "builds"), expected);
        assert!(out(&mut sent).is_empty());
    }
}

/// Catches a script that sends all its requests at once or out of their order, and one that gets
/// around the limits with a reload.
#[test]
fn four_requests_go_out_at_a_time_and_sixty_in_a_minute() {
    let asks = |count: usize| {
        on_press(&format!(
            "for (let at = 1; at <= {count}; at += 1) http.fetch(`${{site}}/${{at}}`).catch(tell);"
        ))
    };
    let (mut rt, mut sent) = mount(vec![asks(60)], &[]);
    press(&mut rt, 'U');
    let first = out(&mut sent);
    assert_eq!(paths(&first), ["/1", "/2", "/3", "/4"]);
    for _ in 0..10 {
        frame(&mut rt);
    }
    assert!(out(&mut sent).is_empty());
    arrive(&mut rt, first[1].number, says(""));
    assert_eq!(paths(&out(&mut sent)), ["/5"]);
    arrive(&mut rt, first[0].number, Err(no_answer()));
    let later = out(&mut sent);
    assert_eq!(paths(&later), ["/6"]);
    let refusals = |rt: &Runtime<AppState>| {
        let lines = log(rt, "user").into_iter();
        lines.filter(|line| line == TOO_MANY).count()
    };
    assert_eq!(refusals(&rt), 0);

    press(&mut rt, 'U');
    assert_eq!(refusals(&rt), 1, "one line for sixty requests");
    frame(&mut rt);
    let told = format!("HttpError too_many_requests: {TOO_MANY}");
    let told = log(&rt, "user").into_iter().filter(|line| *line == told);
    assert_eq!(told.count(), 60);

    save(&mut rt, asks(1));
    press(&mut rt, 'U');
    assert_eq!(refusals(&rt), 2, "the count outlives a reload");
    wait(&mut rt, 61.0);
    press(&mut rt, 'U');
    assert!(out(&mut sent).is_empty(), "so do the four in progress");
    arrive(&mut rt, later[0].number, says(""));
    assert_eq!(paths(&out(&mut sent)), ["/1"]);
}

/// Catches a loop that fills the memory with requests, and a refusal that the log repeats for each.
#[test]
fn a_loop_of_requests_is_refused_with_one_line() {
    let loops = "let refused = 0;
  for (let at = 0; at < 500; at += 1) {
    http.fetch(site).catch((error) => {
      refused += 1;
      if (refused === 440) tell(error);
    });
  }";
    let ((log, sent), written) = traced(|| {
        let (mut rt, mut sent) = mount(vec![on_press(loops)], &[]);
        press(&mut rt, 'U');
        frame(&mut rt);
        (log(&rt, "user"), out(&mut sent).len())
    });
    let expected = [
        TOO_MANY.to_owned(),
        format!("HttpError too_many_requests: {TOO_MANY}"),
    ];
    assert_eq!(log, expected);
    assert_eq!(sent, 4);
    let lines = written.lines().filter(|line| line.contains(TOO_MANY));
    assert_eq!(lines.count(), 1, "{written}");
}

/// Catches requests in the background that nobody sees the answer of, and requests that are lost
/// there.
#[test]
fn no_request_goes_out_while_the_window_is_hidden() {
    let asks = r#"for (const at of [1, 2, 3, 4, 5, 6]) {
    http.fetch(`${site}/${at}`).then(({ text }) => console.log(text));
  }"#;
    let (mut rt, mut sent) = mount(vec![on_press(asks)], &[]);
    press(&mut rt, 'U');
    let first = out(&mut sent);
    assert_eq!(first.len(), 4);
    rt.update(|state, _| state.on_window_visibility(false));
    arrive(&mut rt, first[0].number, says("in the background"));
    wait(&mut rt, 1.0);
    assert!(out(&mut sent).is_empty());
    assert_eq!(log(&rt, "user"), ["in the background"]);
    rt.update(|state, _| state.on_window_visibility(true));
    frame(&mut rt);
    assert_eq!(paths(&out(&mut sent)), ["/5"]);
}

/// Catches an answer that reaches another version of the script, or the data of another instance,
/// and a request that follows its redirects although nobody waits for it.
#[test]
fn an_answer_is_only_for_the_version_that_asked() {
    let asks = |name: &str| {
        user_script(&format!(
            r#"import {{ http }} from "@usine/desktop";
for (let at = 1; at <= 5; at += 1) {{
  http.fetch(`https://ci.example.com/{name}/${{at}}`).then(
    ({{ text }}) => console.log(`{name} got ${{text}}`),
    (error) => console.log(`{name} got ${{error.code}}`),
  );
}}"#
        ))
    };
    let reload = |rt: &mut Runtime<AppState>| save(rt, asks("new"));
    let changes: [(&str, Change<'_>); 3] = [
        ("reload", &reload),
        ("another instance", &connect_elsewhere),
        ("off", &|rt| {
            rt.state.toggle_script("user");
            frame(rt);
        }),
    ];
    for (change, apply_change) in changes {
        let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.take_plugin_files(all(vec![asks("old")], &[]));
        });
        frame(&mut rt);
        let first = out(&mut sent);
        assert_eq!(
            paths(&first),
            ["/old/1", "/old/2", "/old/3", "/old/4"],
            "{change}"
        );
        assert!(first.iter().all(|out| out.wanted.strong_count() == 1));

        apply_change(&mut rt);
        assert!(
            first.iter().all(|out| out.wanted.strong_count() == 0),
            "{change}"
        );
        assert!(out(&mut sent).is_empty(), "{change}");
        for (place, out) in first.iter().enumerate() {
            let result = if place == 0 {
                Err(no_answer())
            } else {
                says("it")
            };
            arrive(&mut rt, out.number, result);
        }
        assert_eq!(log(&rt, "user"), Vec::<String>::new(), "{change}");
        let expected = match change {
            "reload" => vec!["/new/1", "/new/2", "/new/3", "/new/4"],
            "off" => Vec::new(),
            _ => vec!["/old/1", "/old/2", "/old/3", "/old/4"],
        };
        assert_eq!(paths(&out(&mut sent)), expected, "{change}");
    }
}

/// Catches a card, an entry, or a section that sends a request each time that it draws.
#[test]
fn what_draws_cannot_send_a_request() {
    let draws = r#"import { addEntry } from "@usine/desktop/init";
import { http } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
const ask = () => http.fetch("https://ci.example.com");"#;
    let show = "show can't send a request. Send it from a timer or a command";
    let draw = "draw can't send a request. Send it from a timer or onPress";
    for (entry, words) in [
        (
            r#"addEntry("status_bar", { id: "a", show: () => { ask(); return { text: "A" }; } });"#,
            show,
        ),
        (
            r#"addEntry("sidebar", { id: "a", title: "A", show: () => { ask(); return null; } });"#,
            show,
        ),
        (
            r#"addEntry("overview", { id: "a", title: "A", draw: () => { ask(); return null; } });"#,
            draw,
        ),
        (
            r#"addEntry("overview", { id: "a", title: "A", draw: () =>
  ui.virtualList({ count: 1, renderRow: () => { ask(); return ui.text("A"); } }) });"#,
            draw,
        ),
    ] {
        let script = user_script(&format!("{draws}\n{entry}"));
        let (mut rt, mut sent) = mount(vec![script], &[]);
        for _ in 0..10 {
            frame(&mut rt);
        }
        let problem = problem(&rt, "user").expect("a problem");
        assert!(problem.contains(words), "{problem}");
        assert!(out(&mut sent).is_empty(), "{entry}");
    }
}

/// Catches an answer without its parts, an error without its code, and one that the user never sees.
#[test]
fn a_script_reads_the_answer_or_the_error() {
    let asks = r#"http.fetch(site, { method: "post", headers: { "X-Build": "12" }, body: "{}" })
    .then((answer) => {
      const { status, ok, headers } = answer;
      console.log(status, ok, headers["content-type"], answer.json().builds[1]);
    }).catch(tell);
  return http.fetch(`${site}/last`);"#;
    let (mut rt, mut sent) = mount(vec![on_press(asks)], &[]);
    for status in [200, 404] {
        press(&mut rt, 'U');
        let first = out(&mut sent);
        let response = PluginResponse {
            status,
            headers: BTreeMap::from([("content-type".to_owned(), "text/json".to_owned())]),
            text: r#"{ "builds": [7, 12] }"#.to_owned(),
        };
        arrive(&mut rt, first[0].number, Ok(response));
        let line = format!("{status} {} text/json 12", status == 200);
        assert_eq!(log(&rt, "user"), [line], "{status}");
        arrive(&mut rt, first[1].number, says(""));
        rt.state.desktop_plugins.clear_log("user");
    }

    press(&mut rt, 'U');
    let first = out(&mut sent);
    let failure = no_answer();
    arrive(&mut rt, first[0].number, Err(failure.clone()));
    let expected = [
        failure.message.clone(),
        format!("HttpError timeout: {}", failure.message),
    ];
    assert_eq!(log(&rt, "user"), expected);
    arrive(&mut rt, first[1].number, Err(failure.clone()));
    let words = format!("Load builds failed: {}", failure.message);
    assert!(rt.state.has_error_toast(&words));
}

/// Catches a value of another type that goes out as some text.
#[test]
fn a_request_needs_the_types_of_the_contract() {
    let asks = r#"for (const [url, options] of [
    [12],
    [site, { method: 12 }],
    [site, { method: "POST", body: { build: 12 } }],
    [site, { headers: "X-Build: 12" }],
    [site, { headers: { "X-Build": 12 } }],
  ]) http.fetch(url, options).catch(tell);"#;
    let (mut rt, mut sent) = mount(vec![on_press(asks)], &[]);
    press(&mut rt, 'U');
    frame(&mut rt);
    let messages = [
        "The address isn't valid. Start it with https://.",
        "The method 12 isn't allowed",
        "The body must be text. Use JSON.stringify.",
        "The headers must be an object",
        "The header X-Build isn't valid",
    ];
    let told = messages.map(|message| format!("HttpError invalid_request: {message}"));
    let expected: Vec<String> = messages
        .map(str::to_owned)
        .into_iter()
        .chain(told)
        .collect();
    assert_eq!(log(&rt, "user"), expected);
    assert!(out(&mut sent).is_empty());

    let plain = on_press("http.fetch(site, { method: undefined, headers: null, body: null });");
    save(&mut rt, plain);
    press(&mut rt, 'U');
    assert_eq!(out(&mut sent).len(), 1);
}
