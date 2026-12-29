//! What the `console` of a script writes to its log.

use rune_psychoscript::LogLevel;

use super::*;

/// The log of `init.js` after it ran `code`.
#[track_caller]
fn written(code: &str) -> Vec<String> {
    let (rt, _sent) = mount(vec![user_script(code)], &[]);
    assert_eq!(problem(&rt, "user"), None);
    log(&rt, "user")
}

/// Catches a `%s` that shows as it is, a value that shows twice or not at all, and a `%` of the
/// script's own text that goes missing.
#[test]
fn the_first_text_takes_in_the_values_after_it() {
    for (code, expected) in [
        (r#"console.log("%s has %d", "core", "3")"#, "core has 3"),
        (
            r#"console.warn("run %o", { state: "failed" }, "again")"#,
            r#"run { state: "failed" } again"#,
        ),
        (r#"console.error("%d", {})"#, "NaN"),
        (r#"console.info("%s and %s", "one")"#, "one and %s"),
        (r#"console.debug("%s", "%s", "b")"#, "%s b"),
        (r#"console.log("100% of", 5)"#, "100% of 5"),
        (r#"console.log(5, "%s", "a")"#, "5 %s a"),
        ("console.log(undefined, null)", "undefined null"),
        ("console.log()", ""),
    ] {
        assert_eq!(written(code), [expected], "{code}");
    }
}

/// Catches a `%d` or a table that runs code of the script, which can change its state or stop it.
#[test]
fn writing_a_value_runs_no_code_of_the_script() {
    let code = r#"let calls = 0;
const called = () => { calls += 1; throw new Error("called"); };
const convert = Object.assign(() => 1, { valueOf: called, toString: called });
console.log("%d %d %d", { valueOf: called, toString: called }, convert, Symbol.iterator);
console.table([{ get hours() { return called(); }, name: "core" }]);
console.table({ get run() { return called(); }, state: "failed" });
console.log(calls);"#;
    let expected = [
        "NaN NaN NaN",
        "(index)  hours     name\n0        [Getter]  core",
        "(index)  Values\nrun      [Getter]\nstate    failed",
        "0",
    ];
    assert_eq!(written(code), expected);
}

/// Catches a table that can't be read as one, or that loses a field or a value.
#[test]
fn table_writes_aligned_rows() {
    let rows = r#"[{ name: "core", failed: 12 }, { name: "a\nb", open: true }, 7]"#;
    for (code, expected) in [
        (
            format!("console.table({rows})"),
            [
                "(index)  name  failed  open  Values",
                "0        core  12",
                "1        a b           true",
                "2                            7",
            ]
            .join("\n"),
        ),
        (
            r#"console.table({ one: { a: 1, b: 2 } }, ["b"])"#.to_owned(),
            "(index)  b\none      2".to_owned(),
        ),
        (
            r#"console.table({ "a\nb": { "x\ny": 3 } })"#.to_owned(),
            "(index)  x y\na b      3".to_owned(),
        ),
        (
            r#"console.table({ one: { "x\ny": 3, z: 4 } }, ["x\ny"])"#.to_owned(),
            "(index)  x y\none      3".to_owned(),
        ),
        ("console.table([])".to_owned(), "[]".to_owned()),
        (r#"console.table("%s")"#.to_owned(), "%s".to_owned()),
    ] {
        assert_eq!(written(&code), [expected], "{code}");
    }
}

/// Catches a timer that never ends, that another one ends, or that starts again without a word.
#[test]
fn time_and_time_end_write_how_long_it_took() {
    let code = r#"console.time();
console.time("read");
console.time("read");
for (const start = Date.now(); Date.now() - start < 5; );
console.timeEnd("read");
console.timeEnd("read");
console.timeEnd();"#;
    let lines = written(code);
    let [again, read, gone, default] = lines.as_slice() else {
        panic!("{lines:?}");
    };
    assert_eq!(again, "The timer read runs already");
    assert_eq!(gone, "There is no timer read");
    for (line, label) in [(read, "read: "), (default, "default: ")] {
        let took = line.strip_prefix(label).and_then(|l| l.strip_suffix(" ms"));
        let took: Option<u64> = took.and_then(|took| took.parse().ok());
        assert!(took.is_some_and(|took| took >= 5), "{line}");
    }
}

/// Catches a group without its title, one that never ends, and an entry of more lines of which only
/// the first one is in the group.
#[test]
fn a_group_indents_what_is_in_it() {
    let code = r#"console.group("run %d", 1);
console.log("one\ntwo");
console.group();
console.warn("deep");
console.groupEnd();
console.groupEnd();
console.groupEnd();
console.log("out");"#;
    let expected = ["run 1", "  one\n  two", "    deep", "out"];
    assert_eq!(written(code), expected);
}

/// Catches text that a script pushes out of its log with groups that it never ends.
#[test]
fn groups_that_never_end_leave_the_text_in_the_log() {
    let code = r#"for (let at = 0; at < 2000; at += 1) console.group();
console.log("still here");"#;
    assert_eq!(written(code)[0].trim_start(), "still here");
}

/// Catches an assertion that writes when it holds, and one that doesn't look like an error.
#[test]
fn assert_writes_an_error_when_it_fails() {
    let code = r#"console.assert(1 === 1, "holds");
console.assert(false);
console.assert(null, "%s failed", "core", 2);"#;
    let (rt, _sent) = mount(vec![user_script(code)], &[]);
    let script = rt.state.desktop_plugins.get("user").expect("script");
    let lines = script.log().into_iter();
    let lines: Vec<_> = lines.map(|line| (line.level, line.text)).collect();
    let expected = ["Assertion failed", "Assertion failed: core failed 2"]
        .map(|text| (LogLevel::Error, text.to_owned()));
    assert_eq!(lines, expected);
}

/// Catches a `%s` in a value that `dir` takes for a placeholder.
#[test]
fn dir_writes_the_value() {
    let code = r#"console.dir({ runs: [1, 2] }, { depth: 0 });
console.dir("%s");"#;
    assert_eq!(written(code), ["{ runs: [1, 2] }", "%s"]);
}

/// Catches a trace without the place that asked for it, and one that shows the code of the app,
/// also within a group.
#[test]
fn trace_names_the_places_of_the_script() {
    let code = r#"function read() { console.trace("read %s", "core"); }
read();
console.group();
console.trace();"#;
    let lines = written(code);
    let [first, second] = lines.as_slice() else {
        panic!("{lines:?}");
    };
    let first: Vec<_> = first.lines().collect();
    assert_eq!(first.len(), 3, "{first:?}");
    assert_eq!(first[0], "Trace: read core");
    assert!(first[1].starts_with("    at read (init.js:1:"), "{first:?}");
    assert!(first[2].contains("init.js:2:"), "{first:?}");
    let second: Vec<_> = second.lines().collect();
    assert_eq!(second.len(), 2, "{second:?}");
    assert_eq!(second[0], "  Trace");
    assert!(second[1].contains("init.js:4:"), "{second:?}");
}

/// Catches labels that share one count.
#[test]
fn count_counts_each_label() {
    let code = r#"console.count();
console.count("run");
console.count();"#;
    assert_eq!(written(code), ["default: 1", "run: 1", "default: 2"]);
}
