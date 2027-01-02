//! The nodes that draw numbers.

use super::contents::{named, showing};
use super::nodes::drawn;
use super::*;
use crate::ui::tests_design::pixel_of;

/// The pixels that the node `key` paints, row by row: how far each is from the left and from the
/// top, as shares of the size of the node, and its color.
fn ink(rt: &mut Runtime<AppState>, key: &str) -> Vec<([f32; 2], [u8; 4])> {
    let path = named(rt, key).path;
    let pixels = rt.capture_subtree_pixels(&path).expect("the node");
    let (width, height) = pixels.size();
    let pixels = pixels.rgba();
    let all = pixels.as_chunks::<4>().0.iter().enumerate();
    let painted = all.filter(|(_, pixel)| pixel[3] >= 128);
    let place = |at: usize| {
        let (x, y) = (at % width as usize, at / width as usize);
        [x as f32 / width as f32, y as f32 / height as f32]
    };
    painted.map(|(at, pixel)| (place(at), *pixel)).collect()
}

/// The rows from top to bottom in which the node `key` paints something, as `[first, last]` shares
/// of its height, for its left and its right half.
fn painted(rt: &mut Runtime<AppState>, key: &str) -> [Option<[f32; 2]>; 2] {
    let mut halves = [None; 2];
    for ([x, y], _) in ink(rt, key) {
        let half = &mut halves[usize::from(x >= 0.5)];
        let [first, _] = half.unwrap_or([y; 2]);
        *half = Some([first, y]);
    }
    halves
}

/// Catches a range of zero that divides by it, a chart whose line is at an edge or missing, and one
/// that has only the dot of its last value.
#[test]
fn a_sparkline_without_a_range_is_flat() {
    for values in ["[7]", "[7, 7, 7]", "[0]", "[0, 0]", "[-3, -3]"] {
        let (mut rt, problem) = drawn(&format!(
            "ui.col([ui.sparkline({values}, {{ key: 'line' }})])"
        ));
        assert_eq!(problem, None, "{values}");
        assert_eq!(named(&rt, "line").rect[2..], [96.0, 34.0], "{values}");
        let [left, right] = painted(&mut rt, "line").map(|half| half.expect("a line"));
        for [first, last] in [left, right] {
            assert!(first > 0.3 && last < 0.7, "{values}: {first} to {last}");
        }
        let across = ink(&mut rt, "line").into_iter().map(|([x, _], _)| x);
        let (start, end) = across.fold((1.0_f32, 0.0_f32), |(start, end), x| {
            (start.min(x), end.max(x))
        });
        assert!(start < 0.1 && end > 0.9, "{values}: {start} to {end}");
    }
}

/// Catches a chart that leaves out the color of the script, in its line or only in its dot.
#[test]
fn a_chart_has_the_color_that_it_gets() {
    for node in ["sparkline", "bars"] {
        let (mut rt, problem) = drawn(&format!(
            "ui.col([
  ui.{node}([5, 5, 5, 5], {{ key: 'plain' }}),
  ui.{node}([5, 5, 5, 5], {{ key: 'failed', color: 'run-failed' }}),
])"
        ));
        assert_eq!(problem, None, "{node}");
        let colors = &rt.state.theme.colors;
        let [accent, failed] = [colors.accent, colors.run_failed].map(pixel_of);
        for (key, color, other) in [("plain", accent, failed), ("failed", failed, accent)] {
            let ink = ink(&mut rt, key);
            // The dot of a line is at its right end.
            let left = ink.iter().filter(|([x, _], _)| *x < 0.5);
            let left: Vec<_> = left.map(|(_, pixel)| *pixel).collect();
            let has = |color| left.iter().any(|pixel| is_near(*pixel, color));
            assert!(has(color) && !has(other), "{node}, {key}: {left:?}");
        }
    }
}

/// Whether `pixel` has `color`, however much of the pixel a thin line covers.
fn is_near(pixel: [u8; 4], color: [u8; 4]) -> bool {
    let mut channels = pixel.iter().zip(color).take(3);
    channels.all(|(a, b)| a.abs_diff(b) < 12)
}

/// Catches a line upside down, one that starts at zero instead of the lowest value, and a range that
/// is too large for a number.
#[test]
fn a_sparkline_goes_from_the_lowest_to_the_highest_value() {
    for values in ["[100, 100, 101, 101]", "[-1e308, -1e308, 1e308, 1e308]"] {
        let (mut rt, problem) = drawn(&format!(
            "ui.col([ui.sparkline({values}, {{ key: 'line' }})])"
        ));
        assert_eq!(problem, None, "{values}");
        let [left, right] = painted(&mut rt, "line").map(|half| half.expect("a line"));
        assert!(left[1] > 0.75, "{values}: {left:?}");
        assert!(right[0] < 0.25, "{values}: {right:?}");
    }
}

/// Catches bars that don't stand on the ground or aren't as high as their share, a number below
/// zero that gets a bar, and a list without a positive number that divides by zero.
#[test]
fn bars_start_at_zero() {
    let (mut rt, problem) = drawn(
        "ui.col([
  ui.bars([1, 4], { key: 'two' }),
  ui.bars([-4, 2], { key: 'below' }),
  ui.bars([0, -1], { key: 'none' }),
])",
    );
    assert_eq!(problem, None);
    let [low, high] = painted(&mut rt, "two").map(|half| half.expect("a bar"));
    assert!((low[0] - 0.75).abs() < 0.05 && low[1] > 0.95, "{low:?}");
    assert!(high[0] < 0.05 && high[1] > 0.95, "{high:?}");
    let [below, above] = painted(&mut rt, "below");
    assert_eq!(below, None);
    assert!(above.expect("a bar")[0] < 0.05);
    assert_eq!(painted(&mut rt, "none"), [None, None]);
}

/// Catches an empty list that throws or leaves a gap between its neighbors.
#[test]
fn a_chart_without_a_value_takes_no_room() {
    for node in ["sparkline", "bars"] {
        let (rt, problem) = drawn(&format!(
            "ui.col({{ gap: 20 }}, [
  ui.text('above', {{ h: 16 }}),
  ui.{node}([], {{ key: 'none', h: 40, mt: 8, label: 'None' }}),
  ui.text('below'),
])"
        ));
        assert_eq!(problem, None, "{node}");
        let [above, below] = ["above", "below"].map(|text| showing(&rt, text).rect[1]);
        assert_eq!(below - above, 36.0, "{node}");
    }
}

/// Catches a list that the app draws in part or wrong without a word, and a refusal that fills the
/// log because it comes again in each frame.
#[test]
fn a_wrong_list_of_numbers_is_refused_once() {
    let list = |length: usize| format!("Array.from({{ length: {length} }}, (_, at) => at)");
    for (node, most) in [("sparkline", 500), ("bars", 100)] {
        for (given, problem) in [
            (list(most), None),
            (
                list(most + 1),
                Some(format!(
                    "ui.{node} has more than {most} values: {}",
                    most + 1
                )),
            ),
            (
                "7".to_owned(),
                Some(format!("ui.{node} needs a list of numbers")),
            ),
            (
                "[1, 2, 0 / 0]".to_owned(),
                Some(format!("ui.{node}: values[2] must be a finite number")),
            ),
            (
                "[1, -1 / 0]".to_owned(),
                Some(format!("ui.{node}: values[1] must be a finite number")),
            ),
            (
                "['1']".to_owned(),
                Some(format!("ui.{node}: values[0] must be a finite number")),
            ),
            (
                "[1, , 3]".to_owned(),
                Some(format!("ui.{node}: values[1] must be a finite number")),
            ),
        ] {
            let slots = format!(
                "export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  console.log('draws');
  return ui.{node}({given});
}} }} }} }});"
            );
            let (mut rt, _sent) = mount(vec![draws(&["a"], &slots)], &[]);
            for _ in 0..5 {
                frame(&mut rt);
            }
            let expected = problem.map(|problem| format!("init.js:5: {problem}"));
            assert_eq!(super::super::problem(&rt, "builds"), expected, "{given}");
            let lines = log(&rt, "builds").into_iter();
            assert_eq!(lines.filter(|line| line == "draws").count(), 1, "{given}");
        }
    }
}

/// Catches a meter that is wider than its maximum, one with a maximum below zero, one that divides
/// by zero, which `ProgressBar` refuses in a test, one that draws hundreds of bars or rounds a
/// fraction to whole ones, and one that a screen reader can't read.
#[test]
fn a_meter_shows_the_share_that_is_in_use() {
    for (given, name, width, filled) in [
        ("value: 2, max: 6", "2 of 6", 40.0, 0.33),
        ("value: 9, max: 6", "6 of 6", 40.0, 1.0),
        ("value: -1, max: 6", "0 of 6", 40.0, 0.0),
        ("value: 24, max: 24", "24 of 24", 166.0, 1.0),
        ("value: 10, max: 40", "10 of 40", 96.0, 0.25),
        ("value: 1.5, max: 2", "1.5 of 2", 96.0, 0.75),
        ("value: 3.5, max: 3", "3 of 3", 96.0, 1.0),
        ("value: 1, max: 2.5", "1 of 2.5", 96.0, 0.4),
        ("value: 3, max: 0", "0 of 0", 96.0, 0.0),
        ("value: 1, max: -2", "0 of 0", 96.0, 0.0),
        ("value: 2, max: 6, label: 'Slots'", "Slots", 40.0, 0.33),
    ] {
        let (mut rt, problem) = drawn(&format!("ui.row([ui.meter({{ key: 'meter', {given} }})])"));
        assert_eq!(problem, None, "{given}");
        let meter = named(&rt, "meter");
        assert_eq!((meter.role, meter.label.as_deref()), ("meter", Some(name)));
        assert_eq!(meter.rect[2], width, "{given}");
        let used = pixel_of(rt.state.theme.colors.run_active);
        let pixels = rt.capture_subtree_pixels(&meter.path).expect("the meter");
        let across = pixels.size().0 as usize;
        let pixels = pixels.rgba();
        let pixels = pixels.as_chunks::<4>().0;
        let is_used = |pixel: &[u8; 4]| pixel[3] > 128 && is_near(*pixel, used);
        let last = pixels
            .iter()
            .enumerate()
            .filter(|(_, pixel)| is_used(pixel));
        let last = last.map(|(at, _)| at % across + 1).max().unwrap_or(0);
        let share = last as f32 / across as f32;
        assert!((share - filled).abs() < 0.06, "{given}: {share}");
    }
    for (given, name) in [
        ("{}", "max"),
        ("{ value: 1 }", "max"),
        ("{ value: 0 / 0, max: 1 }", "value"),
        ("{ value: 1, max: 1 / 0 }", "max"),
        ("{ value: '1', max: 1 }", "value"),
    ] {
        let (_, problem) = drawn(&format!("ui.meter({given})"));
        let expected = format!("init.js:3: ui.meter: {name} must be a finite number");
        assert_eq!(problem, Some(expected), "{given}");
    }
}
