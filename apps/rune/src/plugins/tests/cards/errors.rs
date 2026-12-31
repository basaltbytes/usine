//! What the error card of a script says, and what **Copy error** copies.

use super::*;

/// Checks that the card `a` of `builds` shows and copies `problem`.
fn check_error(builds: ScriptFiles, problem: &str, case: &str) {
    let (mut rt, _sent) = mount(vec![builds], &[]);
    frame(&mut rt);
    let words = format!("Builds: {problem}");
    let shown = ["Couldn't show Card a", &words, "Reload", "Copy error"];
    assert_eq!(texts(&rt, "builds.a"), shown, "{case}");
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.click("copy-error");
    assert_eq!(clipboard.text().expect("a copy").as_str(), words, "{case}");
}

/// Catches an error card without the words of a thrown value, one that names a place in the code of
/// the app, and one that takes a part of the script's words for a place or a note of the compiler.
#[test]
fn a_thrown_value_shows_the_words_of_the_script() {
    for (draw, problem) in [
        ("throw 'broken';", "broken"),
        ("throw '';", "it threw an empty text"),
        ("throw { code: 3 };", "{ code: 3 }"),
        ("throw '12:30: Build failed';", "12:30: Build failed"),
        ("throw 'Build failed (12:30)';", "Build failed (12:30)"),
        (
            "throw 'Build failed. Code must be numeric.';",
            "Build failed. Code must be numeric.",
        ),
        (
            "throw 'TypeError: broken\\n    at f (init.js:3:1)';",
            "TypeError: broken at f (init.js:3:1)",
        ),
        (
            "throw { message: 'Build failed', stack: new Error('debug').stack };",
            "Build failed",
        ),
        (
            "throw { code: 3, stack: 'Error: debug' };",
            "{ code: 3, stack: \"Error: debug\" }",
        ),
        (
            "const error = new Error('no stack'); error.stack = ''; throw error;",
            "no stack",
        ),
        (
            "throw new Error('12:30: Build failed (12:30). Code must be numeric');",
            "init.js:3: 12:30: Build failed (12:30). Code must be numeric",
        ),
        (
            "const error = new Error('broken'); error.message = 'Build 7: broken'; throw error;",
            "init.js:3: Build 7: broken",
        ),
        (
            "const orig = new Error('orig');\nconst error = new Error('Wrapped ' + orig.stack); String(error.stack); error.message = 'new text'; throw error;",
            "new text",
        ),
        (
            "throw new Error('Wrapped: Error: broken\\n    at f (init.js:1:1)');",
            "init.js:3: Wrapped: Error: broken at f (init.js:1:1)",
        ),
    ] {
        let row = format!("return ui.virtualList({{ count: 1, renderRow: () => {{ {draw} }} }});");
        for draw in [draw, &row] {
            let slots = format!(
                "export default definePlugin({{ slots: {{ overview: {{ a: () => {{ {draw} }} }} }} }});"
            );
            check_error(draws(&["a"], &slots), problem, draw);
        }
    }
}

/// Catches an `Error` that loses its file and line because its message is longer than the text that
/// the engine writes of a value, or because its name or its message is empty or comes from a getter.
#[test]
fn an_error_names_its_line_with_any_name_and_message() {
    // The card shows 500 characters, and the last one is the ellipsis.
    let long = |part: &str| {
        let start = "init.js:4: Bad response: ";
        format!("{start}{}…", part.repeat(499 - start.len()))
    };
    for (throw, problem) in [
        (
            "throw new Error('Bad response: ' + 'x'.repeat(5000));",
            long("x"),
        ),
        (
            "throw new Error('Bad response: ' + '🚀'.repeat(1100));",
            long("🚀"),
        ),
        (
            "const e = new Error('Bad response: ' + 'x'.repeat(5000)); e.name = ''; throw e;",
            long("x"),
        ),
        (
            "const e = new Error(''); e.name = 'Loading...'; throw e;",
            "init.js:4: Loading..".to_owned(),
        ),
        (
            "class BuildError extends Error { get name() { return 'BuildError'; } } throw new BuildError('broken');",
            "init.js:4: broken".to_owned(),
        ),
    ] {
        let row = format!("return ui.virtualList({{ count: 1, renderRow: () => {{ {throw} }} }});");
        for draw in [throw, &row] {
            let slots = format!(
                "export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  {draw}
}} }} }} }});"
            );
            check_error(draws(&["a"], &slots), &problem, draw);
        }
    }
}

/// Catches a callback of `ui.each` whose error the card shows in the words of the engine, or with
/// the line that calls `ui.each`, and a script that catches something else than its callback threw.
#[test]
fn a_callback_of_each_throws_what_the_script_threw() {
    for (thrown, problem) in [
        ("'12:30: Build failed'", "12:30: Build failed"),
        ("''", "it threw an empty text"),
        (
            "{ message: 'Build failed', stack: new Error('debug').stack }",
            "Build failed",
        ),
        ("new Error('Build failed')", "init.js:4: Build failed"),
    ] {
        for callbacks in ["bad, id, item", "id, bad, item", "id, id, bad"] {
            let each = format!("ui.col(ui.each([1], {callbacks}))");
            let row = format!("ui.virtualList({{ count: 1, renderRow: () => {each} }})");
            for draw in [&each, &row] {
                let slots = format!(
                    "const value = () => (
  {thrown}
);
const bad = () => {{ throw value(); }};
const id = (n) => n, item = () => ui.text('Item');
export default definePlugin({{ slots: {{ overview: {{ a: () => {draw} }} }} }});"
                );
                check_error(draws(&["a"], &slots), problem, &format!("{thrown}: {draw}"));
            }
        }
    }

    let slots = "const value = { code: 3 }, broken = new Error('broken');
const caught = (thrown) => {
  try { ui.each([1], (n) => n, (n) => n, () => { throw thrown; }); } catch (error) { return error; }
};
export default definePlugin({ slots: { overview: { a: () => {
  if (caught(value) !== value) throw 'another value';
  const error = caught(broken);
  error.message = 'Build 7: ' + error.message;
  throw error;
} } } });";
    check_error(draws(&["a"], slots), "init.js:3: Build 7: broken", "caught");
}

/// Catches an error card that names the caller of the code that failed, or no place, because the path
/// of the file or the name of the function has parentheses, or because the script left the message
/// out of the stack.
#[test]
fn an_error_names_the_file_and_the_line_that_made_it() {
    let error = "new Error('Build failed')";
    let without_message = "const e = new Error('Build failed');
  e.stack = e.stack.split('\\n').slice(1).join('\\n'); throw e;";
    for (file, code) in [
        ("lib/build.js", format!("throw {error};")),
        ("lib/build (copy).js", format!("throw {error};")),
        ("lib/build (init.js", format!("throw {error};")),
        ("lib/build (copy).js", without_message.to_owned()),
        (
            "lib/build.js",
            format!(
                "const f = {{ 'a (init.js:1:1)'() {{ throw {error}; }} }}; f['a (init.js:1:1)']();"
            ),
        ),
    ] {
        let lib = format!("export const fail = () => {{\n  {code}\n}};");
        for draw in [
            "fail()",
            "ui.virtualList({ count: 1, renderRow: () => fail() })",
        ] {
            let init = format!(
                "import {{ definePlugin }} from '@usine/desktop';
import * as ui from '@usine/desktop/ui';
import {{ fail }} from './{file}';
export default definePlugin({{ slots: {{ overview: {{ a: () => {draw} }} }} }});"
            );
            let manifest = manifest(&["a"]).to_string();
            let files = [
                ("plugin.json", &*manifest),
                ("init.js", &init),
                (file, &lib),
            ];
            let place = Place::Plugin {
                folder: "builds".to_owned(),
                source: PluginSource::Installed,
            };
            let problem = format!("{file}:2: Build failed");
            check_error(script(place, &files), &problem, &format!("{code} {draw}"));
        }
    }
}
