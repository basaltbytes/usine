//! Flow canvas node cards: `LabelNode`, `LoopNode`, `NewLabelNode`, and shared moment/token helpers.

use rune::{Color, Cursor, El, Icon, Live, col, el, icon, row, text};
use usine_rune_core::api::types::{
    AgentConfigSummary, ConfigProblem, ConfigurationCapabilitiesView,
};
use usine_rune_core::flow::{
    FLOW_SIZES, FlowLabel, FlowLoop, FlowRow, FlowStream, Focus, LabelChange, LabelEffect,
    LabelNote, Moment, MomentRef, ProblemPlace, canonical_label_name, label_effects, node_rows,
    other_start_labels, problem_place, same_label,
};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, ink_over, painted, tone_border};
use crate::ui::components::plugin_mark_el;
pub use crate::ui::components::{brand_mark_el, with_raised_shadow};
use crate::ui::loops::state::{
    LoopsAccess, open_label_popover, open_loop_drawer, open_moment_popover, toggle_label_selection,
};

pub fn label_anchor_key(label_name: &str) -> String {
    format!("flow-label-{}", canonical_label_name(label_name))
}

pub fn row_anchor_key(loop_id: &str, moment_id: &str) -> String {
    format!("flow-row-{loop_id}-{moment_id}")
}

pub fn stream_icon(stream: &FlowStream) -> &'static Icon {
    match stream {
        FlowStream::Pr => &icons::PULL_REQUEST,
        FlowStream::Issue => &icons::ISSUE,
        FlowStream::Schedule => &icons::CLOCK,
        FlowStream::Plugin(_) => &icons::LOOPS,
    }
}

/// The mark of the plugin that `streams` are from, then the icon of each kind of item on them. A
/// plugin without a mark has the icon of its stream.
pub fn stream_marks(streams: &[FlowStream], color: Color) -> El {
    let plugin = streams.first().map_or("", FlowStream::plugin);
    let mark = plugin_mark_el(plugin, 12.0, color);
    let marked = mark.is_some();
    let kinds = streams
        .iter()
        .filter(|stream| !marked || stream.is_item_stream());
    row()
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .children(mark)
        .children(kinds.map(|stream| icon(stream_icon(stream), 12.0).color(color)))
}

pub fn stream_short_label(stream: &FlowStream) -> String {
    match stream {
        FlowStream::Issue => "Issue",
        FlowStream::Pr => "PR",
        FlowStream::Schedule => "Schedule",
        FlowStream::Plugin(name) => name,
    }
    .to_owned()
}

pub fn moment_icon(kind: &MomentRef) -> &'static Icon {
    match kind {
        MomentRef::Start => &icons::PLAY,
        MomentRef::Outcome(_) | MomentRef::OpenedIssue(_) => &icons::OUTCOME_SPLIT,
        MomentRef::Green | MomentRef::GreenPr => &icons::GREEN_CHECK,
        MomentRef::Question => &icons::QUESTION,
        MomentRef::Blocked => &icons::BLOCKED,
    }
}

pub fn moment_icon_tone(kind: &MomentRef, theme: &UsineTheme) -> Color {
    match kind {
        MomentRef::Outcome(_) | MomentRef::OpenedIssue(_) => theme.colors.text,
        _ => theme.colors.text_muted,
    }
}

/// The text for the issues that a run opened, as what a label change is on.
pub const OPENED_ISSUE: &str = "Opened issue";

/// Returns the icon and the text of what `moment` changes the labels of, unless it's the item that
/// the loop runs on.
fn moment_target(moment: &Moment, stream: &FlowStream) -> Option<(&'static Icon, String)> {
    if matches!(moment.kind, MomentRef::OpenedIssue(_)) {
        return Some((stream_icon(&FlowStream::Issue), OPENED_ISSUE.to_owned()));
    }
    let on = moment.item_stream(stream.clone());
    (on != *stream).then(|| (stream_icon(&on), stream_short_label(&on)))
}

/// Returns `(row_title, phrase)` matching `apps/web/src/features/configuration/strings.ts`.
pub fn moment_title_and_phrase(kind: &MomentRef) -> (String, String) {
    match kind {
        MomentRef::Start => ("At start".to_owned(), "when an attempt starts".to_owned()),
        MomentRef::Outcome(name) | MomentRef::OpenedIssue(name) => {
            (name.clone(), format!("when the run ends with {name}"))
        }
        MomentRef::Green => (
            "CI passes".to_owned(),
            "when CI passes on the pushed commit".to_owned(),
        ),
        MomentRef::GreenPr => (
            "CI passes".to_owned(),
            "on the pull request when CI passes".to_owned(),
        ),
        MomentRef::Question => (
            "Question".to_owned(),
            "when an attempt ends with a question".to_owned(),
        ),
        MomentRef::Blocked => (
            "Blocked".to_owned(),
            "when an attempt ends with a blocker".to_owned(),
        ),
    }
}

pub fn label_token_color(name: &str, labels: &[FlowLabel], theme: &UsineTheme) -> Color {
    labels
        .iter()
        .find(|entry| same_label(&entry.name, name))
        .map(|entry| theme.label_ink(&entry.accent_hex))
        .unwrap_or(theme.colors.text_secondary)
}

/// Inline colored label token (`+ name`, `− name`, or plain `name`).
pub fn label_token_el(
    name: &str,
    prefix: Option<&str>,
    muted: bool,
    labels: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    let color = if muted {
        theme.control_ink(theme.colors.text_muted)
    } else {
        theme.control_ink(label_token_color(name, labels, theme))
    };
    let display = match prefix {
        Some(p) => format!("{p}{name}"),
        None => name.to_owned(),
    };
    text(display)
        .font(theme.kit.ty.small)
        .color(color)
        .truncate()
        .shrink()
        .min_w(0.0)
}

/// Renders a positioned `LabelNode` (`200 × 52`) in world coordinates. A press opens the label's
/// form, or selects the label when the access is read-only.
pub fn label_node(
    label: &FlowLabel,
    rect: [f32; 4],
    selected: bool,
    access: LoopsAccess,
    opacity: &Live<f32>,
    theme: &UsineTheme,
) -> El {
    let accent = theme.label_ink(&label.accent_hex);
    let lit = accent.alpha(0.18);
    let anchor = label_anchor_key(&label.name);
    let label_clone = label.clone();
    let hover_name = label.name.clone();
    let anchor_for_click = anchor.clone();

    let note_suffix = match label.note {
        Some(LabelNote::ByHand) => Some(" · Added by hand"),
        Some(LabelNote::Unused) => Some(" · No loop uses this label"),
        None => None,
    };
    let subtitle = match note_suffix {
        Some(note) => format!("{}{note}", label.lane.as_deref().unwrap_or("No lane")),
        None => label.lane.clone().unwrap_or_else(|| "No lane".to_owned()),
    };

    let mut top_row = row().w_full().center_y().gap(6.0).child(
        text(label.name.clone())
            .font(theme.kit.ty.ui_medium)
            .color(accent)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    );
    if !label.items.is_empty() {
        top_row = top_row.child(stream_marks(&label.items, accent.alpha(0.70)));
    }

    let (border_w, border_col) = if selected {
        (2.0, theme.colors.accent)
    } else {
        (1.0, theme.colors.border_strong)
    };

    col()
        .key(anchor)
        .absolute(rect[0], rect[1])
        .size(rect[2], rect[3])
        .px(12.0)
        .justify_center()
        .gap(2.0)
        .radius(theme.kit.radius.md)
        .fill(accent.alpha(0.12))
        .border(border_w, border_col)
        .hover_fill(lit)
        .cursor(Cursor::Pointer)
        .live_opacity(opacity)
        .on_hover_change(move |s: &mut AppState, inside, tx| {
            s.loops_ui
                .live_hover
                .set_hover_for(Focus::Label(hover_name.clone()), inside);
            tx.live_only();
        })
        .on_press(move |s: &mut AppState| match access {
            LoopsAccess::Edit => {
                open_label_popover(s, Some(&label_clone), anchor_for_click.clone());
            }
            LoopsAccess::ReadOnly => toggle_label_selection(s, &label_clone.name),
        })
        .child(top_row)
        .child(
            text(subtitle)
                .font(theme.kit.ty.small)
                .color(ink_over(
                    theme.ink(theme.colors.text_muted),
                    painted(lit, theme.colors.canvas),
                ))
                .truncate(),
        )
}

/// Renders the dashed `+ New label` slot node (`200 × 52`) placed below the Flow layout.
pub fn new_label_node(slot: [f32; 4], open: bool, theme: &UsineTheme) -> El {
    let border_col = if open {
        tone_border(theme.colors.accent)
    } else {
        theme.colors.border_strong
    };
    row()
        .key("flow-new-label")
        .absolute(slot[0], slot[1])
        .size(slot[2], slot[3])
        .px(12.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel.alpha(0.6))
        .border(1.0, border_col)
        .border_dash(4.0, 4.0)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut AppState| {
            open_label_popover(s, None, "flow-new-label".to_owned());
        })
        .child(icon(&icons::PLUS, 14.0).color(theme.colors.text_muted))
        .child(
            text("New label")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text_muted),
        )
}

/// Parameters required to render one positioned `LoopNode` card.
pub struct LoopNodeProps<'a> {
    pub flow: &'a FlowLoop,
    pub rect: [f32; 4],
    pub labels: &'a [FlowLabel],
    pub agent_info: Option<&'a AgentConfigSummary>,
    pub capabilities: &'a ConfigurationCapabilitiesView,
    pub paused: bool,
    pub changed: bool,
    pub failed: bool,
    pub selected: bool,
    pub access: LoopsAccess,
    pub opacity: &'a Live<f32>,
    pub open_moment: Option<&'a (String, MomentRef)>,
    pub problems: &'a [ConfigProblem],
}

/// Renders a positioned `LoopNode` (`336 × node_height`) in world coordinates.
pub fn loop_node(props: LoopNodeProps<'_>, theme: &UsineTheme) -> El {
    let flow = props.flow;
    let loop_id_hover = flow.id.clone();
    let loop_id_click = flow.id.clone();

    let (border_w, border_col) = if props.selected {
        (2.0, tone_border(theme.colors.accent))
    } else if props.failed {
        (1.0, tone_border(theme.colors.run_failed))
    } else {
        (1.0, theme.colors.border_input)
    };

    // Header row 1: short monospace name, calm inline status text, right-aligned item-kind badge.
    let mut header_row_1 = row().w_full().center_y().gap(8.0).child(
        text(flow.short_name.clone())
            .font(theme.mono_md())
            .color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0),
    );
    if props.failed {
        header_row_1 = header_row_1.child(
            text("Not saved")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed)),
        );
    } else if props.changed {
        header_row_1 = header_row_1.child(
            text("Changed")
                .font(theme.kit.ty.small)
                .color(theme.control_ink(theme.colors.text_muted)),
        );
    }
    let runs_on_tip = match flow.stream {
        FlowStream::Pr => "Runs on pull requests",
        FlowStream::Issue => "Runs on issues",
        FlowStream::Schedule => "Runs on a schedule",
        FlowStream::Plugin(_) => "Runs on plugin events",
    };
    header_row_1 = header_row_1.child(el().grow(1.0)).child(
        row()
            .gap(4.0)
            .center_y()
            .help(runs_on_tip)
            .child(stream_marks(
                std::slice::from_ref(&flow.stream),
                theme.colors.text_muted,
            ))
            .child(
                text(stream_short_label(&flow.stream))
                    .font(theme.kit.ty.small)
                    .color(theme.control_ink(theme.colors.text_muted)),
            ),
    );

    // Header row 2: plain-text agent name + unboxed vendor BrandMark + monospace model ID.
    let agent_label = if props.paused {
        format!("{}, paused", flow.agent)
    } else {
        flow.agent.clone()
    };
    let mut header_row_2 = row().w_full().center_y().gap(8.0).child(
        text(agent_label)
            .font(theme.kit.ty.small)
            .color(theme.control_ink(theme.colors.text_muted))
            .truncate()
            .shrink(),
    );
    if let Some(agent) = props.agent_info {
        let harness_pres = props.capabilities.harness(&agent.harness);
        let mut brain_row = row().center_y().gap(6.0).shrink().min_w(0.0);
        if let Some(mark) = harness_pres.and_then(|h| h.mark.as_ref()) {
            brain_row = brain_row.child(brand_mark_el(mark, theme));
        } else {
            let label = harness_pres
                .map(|h| h.label.clone())
                .unwrap_or_else(|| agent.harness.clone());
            brain_row = brain_row.child(
                text(label)
                    .font(theme.kit.ty.small)
                    .color(theme.control_ink(theme.colors.text_muted)),
            );
        }
        brain_row = brain_row.child(
            text(agent.model.clone())
                .font(theme.kit.ty.mono)
                .color(theme.control_ink(theme.colors.text_muted))
                .truncate()
                .shrink()
                .min_w(0.0),
        );
        header_row_2 = header_row_2.child(brain_row);
    }

    let header = col()
        .key(format!("flow-loop-header-{}", flow.id))
        .w_full()
        .h(FLOW_SIZES.loop_head)
        .px(12.0)
        .justify_center()
        .gap(2.0)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            open_loop_drawer(s, &loop_id_click);
        })
        .child(header_row_1)
        .child(header_row_2);

    let mut inner = col()
        .w_full()
        .h_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .child(header);

    let also_on = other_start_labels(props.labels, flow);
    if !also_on.is_empty() {
        inner = inner.child(chip_line("Also starts on", &also_on, props.labels, theme));
    }
    if !flow.without.is_empty() {
        inner = inner.child(chip_line(
            "Skips items with",
            &flow.without,
            props.labels,
            theme,
        ));
    }

    let open_ref = props.open_moment.map(|(lp, moment)| (lp.as_str(), moment));
    let visible_rows = node_rows(flow, open_ref);

    let mut rows_col = col()
        .w_full()
        .pt(FLOW_SIZES.loop_top)
        .pb(FLOW_SIZES.loop_bottom)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    if visible_rows.is_empty() {
        // An effect at a moment without a row, such as `succeeded`, still changes labels.
        let changes = label_effects(flow).iter().any(LabelEffect::changes_labels);
        rows_col = rows_col.child(
            row()
                .w_full()
                .h(FLOW_SIZES.row_height)
                .px(12.0)
                .center_y()
                .children((!changes).then(|| {
                    text("No label changes")
                        .font(theme.kit.ty.small)
                        .color(theme.control_ink(theme.colors.text_muted))
                })),
        );
    } else {
        for FlowRow { moment, editable } in &visible_rows {
            let is_open = props
                .open_moment
                .is_some_and(|(lp, m)| lp == &flow.id && *m == moment.kind);
            let has_problem = props
                .problems
                .iter()
                .any(|p| problem_place(p) == ProblemPlace::Moment(moment.kind.clone()));
            rows_col = rows_col.child(moment_row(
                flow,
                moment,
                props.labels,
                is_open,
                has_problem,
                *editable && props.access == LoopsAccess::Edit,
                theme,
            ));
        }
    }

    with_raised_shadow(
        theme,
        col()
            .key(format!("flow-loop-node-{}", flow.id))
            .absolute(props.rect[0], props.rect[1])
            .size(props.rect[2], props.rect[3])
            .radius(theme.kit.radius.md)
            .fill(theme.colors.surface)
            .border(border_w, border_col)
            .live_opacity(props.opacity)
            .on_hover_change(move |s: &mut AppState, inside, tx| {
                s.loops_ui
                    .live_hover
                    .set_hover_for(Focus::Loop(loop_id_hover.clone()), inside);
                tx.live_only();
            })
            .child(inner.child(rows_col)),
    )
}

fn chip_line(words: &str, names: &[String], labels: &[FlowLabel], theme: &UsineTheme) -> El {
    let tip = format!("{words} {}", names.join(", "));
    let mut line = row()
        .w_full()
        .h(FLOW_SIZES.loop_chips)
        .px(12.0)
        .gap(8.0)
        .center_y()
        .clip_soft(0.0)
        .help(tip)
        .child(
            text(words.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.control_ink(theme.colors.text_muted)),
        );
    for name in names {
        line = line.child(label_token_el(name, None, false, labels, theme));
    }
    line
}

const ROW_INSET: f32 = 12.0;
const ROW_GAP: f32 = 8.0;
const CHANGE_GAP: f32 = 12.0;
const PROBLEM_MARK: f32 = 12.0;

/// A label change of a moment, with the sign that stands before the name.
struct SignedLabel<'a> {
    sign: &'static str,
    name: &'a str,
    removed: bool,
}

impl SignedLabel<'_> {
    fn words(&self) -> String {
        format!("{}{}", self.sign, self.name)
    }
}

fn signed_labels(change: &LabelChange) -> Vec<SignedLabel<'_>> {
    let added = change.add.iter().map(|name| SignedLabel {
        sign: "+ ",
        name,
        removed: false,
    });
    let removed = change.remove.iter().map(|name| SignedLabel {
        sign: "− ",
        name,
        removed: true,
    });
    added.chain(removed).collect()
}

/// The changes that fit whole in `room`, then the number of the others, such as "+2".
fn change_tokens(
    changes: &[SignedLabel],
    room: f32,
    labels: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    let font = theme.kit.ty.small;
    let width = |words: &str| rune::text::measure(words, &[], font, None).0.ceil();
    let more =
        |shown: usize| (shown < changes.len()).then(|| format!("+{}", changes.len() - shown));
    let fits = |shown: &usize| {
        let names = changes[..*shown].iter().map(SignedLabel::words);
        let widths = names
            .chain(more(*shown))
            .map(|words| width(&words) + CHANGE_GAP);
        widths.sum::<f32>() - CHANGE_GAP <= room
    };
    // Only the single change of a row is ever cut: a count of one would say less than its start.
    let shown = (1..=changes.len()).rev().find(fits);
    let shown = shown.unwrap_or(usize::from(changes.len() == 1));

    row()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(CHANGE_GAP)
        .center_y()
        .clip_soft(0.0)
        .children(changes[..shown].iter().map(|change| {
            label_token_el(
                change.name,
                Some(change.sign),
                change.removed,
                labels,
                theme,
            )
        }))
        .children(more(shown).map(|more| {
            text(more)
                .font(font)
                .color(theme.control_ink(theme.colors.text_muted))
                .shrink_by(0.0)
        }))
}

fn moment_row(
    flow: &FlowLoop,
    moment: &Moment,
    labels: &[FlowLabel],
    is_open: bool,
    has_problem: bool,
    editable: bool,
    theme: &UsineTheme,
) -> El {
    let (title, phrase) = moment_title_and_phrase(&moment.kind);
    let target = moment_target(moment, &flow.stream);
    let anchor = row_anchor_key(&flow.id, &moment.id);

    let names_outcome = matches!(
        moment.kind,
        MomentRef::Outcome(_) | MomentRef::OpenedIssue(_)
    );
    let title_font = if names_outcome {
        theme.kit.ty.mono
    } else {
        theme.kit.ty.small
    };
    let title_color = if names_outcome {
        theme.colors.text
    } else {
        theme.control_ink(theme.colors.text_muted)
    };

    // "Opened issue" would leave no room for the outcome's name in the usual width.
    let lead_width = if matches!(moment.kind, MomentRef::OpenedIssue(_)) {
        176.0
    } else {
        128.0
    };
    let mut lead = row()
        .w(lead_width)
        .center_y()
        .gap(6.0)
        .clip_soft(0.0)
        .child(icon(moment_icon(&moment.kind), 13.0).color(moment_icon_tone(&moment.kind, theme)))
        .child(
            text(title)
                .font(title_font)
                .color(title_color)
                .truncate()
                .shrink(),
        );

    if let Some((glyph, name)) = target {
        lead = lead.child(
            row()
                .gap(2.0)
                .center_y()
                .shrink_by(0.0)
                .child(icon(glyph, 12.0).color(theme.colors.text_muted))
                .child(
                    text(name)
                        .font(theme.kit.ty.small)
                        .color(theme.control_ink(theme.colors.text_muted)),
                ),
        );
    }

    let mut room = FLOW_SIZES.loop_width - 2.0 * ROW_INSET - lead_width - ROW_GAP;
    if has_problem {
        room -= ROW_GAP + PROBLEM_MARK;
    }
    let changes = signed_labels(&moment.change);
    let tokens = change_tokens(&changes, room, labels, theme);

    let mut help = format!("{} {phrase}", flow.short_name);
    if !changes.is_empty() {
        let all: Vec<_> = changes.iter().map(SignedLabel::words).collect();
        help = format!("{help}: {}", all.join(", "));
    }

    let mut btn = row()
        .key(anchor.clone())
        .w_full()
        .h(FLOW_SIZES.row_height)
        .px(ROW_INSET)
        .gap(ROW_GAP)
        .center_y()
        .fill(if is_open {
            theme.colors.surface_hover.alpha(0.55)
        } else {
            Color::TRANSPARENT
        })
        .help(help)
        .child(lead)
        .child(tokens);

    if editable {
        let loop_id = flow.id.clone();
        let kind = moment.kind.clone();
        btn = btn
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                open_moment_popover(s, loop_id.clone(), kind.clone(), anchor.clone(), false);
            });
    }

    if has_problem {
        btn = btn
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(icon(&icons::ALERT, PROBLEM_MARK).color(theme.colors.run_failed));
    }
    btn
}
