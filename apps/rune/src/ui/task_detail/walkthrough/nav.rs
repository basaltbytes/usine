//! Right-hand `268px` walkthrough outline & review progress rail (`Walkthrough.Nav`).

use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::walkthrough::{
    FileStatus, NavNode, is_section_reviewed, next_unreviewed_section, section_file_progress,
    section_progress,
};

use crate::state::AppState;
use crate::theme::icons;
use crate::ui::task_detail::walkthrough::{
    WalkthroughCtx, file_status_tone, jump_to_section, sanitize_section_key,
    toggle_section_reviewed,
};

/// Renders the `268px` walkthrough outline panel with progress bar, controls, and nav tree.
pub fn walkthrough_nav_view(ctx: &WalkthroughCtx<'_>) -> El {
    let theme = ctx.theme;
    let (done, total) = section_progress(ctx.payload, ctx.review);
    let complete = total > 0 && done == total;
    let hide_reviewed = ctx.task_state.walkthrough.hide_reviewed;

    let active_id = ctx
        .task_state
        .walkthrough
        .active_section
        .as_deref()
        .or_else(|| ctx.payload.sections.first().map(|s| s.id.as_str()));

    let next_target =
        next_unreviewed_section(ctx.payload, ctx.review, active_id).map(ToOwned::to_owned);

    // Progress card.
    let progress_fill = if complete {
        theme.colors.run_succeeded
    } else {
        theme.colors.mauve
    };
    let progress_bar = if total == 0 || done == 0 {
        el().w_full().h(3.0).radius(crate::theme::RADIUS_XXS).fill(theme.colors.surface0)
    } else if done >= total {
        el().w_full().h(3.0).radius(crate::theme::RADIUS_XXS).fill(progress_fill)
    } else {
        row()
            .w_full()
            .h(3.0)
            .radius(crate::theme::RADIUS_XXS)
            .clip_rounded(crate::theme::RADIUS_XXS)
            .fill(theme.colors.surface0)
            .child(el().h(3.0).grow(done as f32).fill(progress_fill))
            .child(el().h(3.0).grow((total - done) as f32))
    };

    let mut progress_header = row().w_full().center_y().justify_between().gap(8.0).child(
        text(ctx.strings.reviewed_progress(done, total))
            .key("walkthrough-nav-progress-label")
            .font(theme.tabular_sm())
            .color(if complete {
                theme.colors.run_succeeded
            } else {
                theme.colors.text
            }),
    );
    if complete {
        progress_header =
            progress_header.child(icon(&icons::CHECK, 13.5).color(theme.colors.run_succeeded));
    }

    let mut progress_card = col()
        .key("walkthrough-nav-progress")
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(progress_header)
        .child(progress_bar);

    if ctx.persist_failed {
        progress_card = progress_card.child(
            row()
                .key("walkthrough-nav-persist-failed")
                .gap(4.0)
                .center_y()
                .child(icon(&icons::ALERT, 11.5).color(theme.colors.warning))
                .child(
                    text(ctx.strings.marks_not_saved())
                        .font(TextStyle::new(11.0, 500.0).lh(14.0))
                        .color(theme.colors.warning),
                ),
        );
    }

    // Compact action row: Hide/Show reviewed + Next unreviewed.
    let hide_btn = Button::new(if hide_reviewed {
        ctx.strings.show_reviewed()
    } else {
        ctx.strings.hide_reviewed()
    })
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Mini)
    .on_press(|s: &mut AppState| {
        if let Some(active) = s.active_task.as_mut() {
            active.walkthrough.hide_reviewed = !active.walkthrough.hide_reviewed;
            active.walkthrough.revealed_sections.clear();
        }
    })
    .build(&theme.kit)
    .key("walkthrough-nav-hide-reviewed");

    let next_btn = {
        let mut b = Button::new(ctx.strings.next_unreviewed())
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Mini)
            .disabled(next_target.is_none());
        if let Some(target) = next_target {
            b = b.on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                jump_to_section(s, target.clone(), tx);
            });
        }
        b.build(&theme.kit).key("walkthrough-nav-next-unreviewed")
    };

    let controls = row()
        .key("walkthrough-nav-controls")
        .w_full()
        .gap(6.0)
        .flex_wrap()
        .child(hide_btn)
        .child(next_btn);

    // Nav tree.
    let mut tree = col().key("walkthrough-nav-tree").w_full().gap(4.0);
    let mut counter = 0usize;
    if ctx.payload.nav.is_empty() {
        for section in &ctx.payload.sections {
            let synthetic = NavNode::Section {
                label: section.title.clone(),
                icon: section.icon.clone(),
                r#ref: section.id.clone(),
            };
            tree = tree.child(render_nav_node(ctx, &synthetic, active_id, &mut counter));
        }
    } else {
        for node in &ctx.payload.nav {
            tree = tree.child(render_nav_node(ctx, node, active_id, &mut counter));
        }
    }

    col()
        .key("walkthrough-nav")
        .w_full()
        .gap(12.0)
        .child(progress_card)
        .child(controls)
        .child(tree)
}

fn render_nav_node(
    ctx: &WalkthroughCtx<'_>,
    node: &NavNode,
    active_id: Option<&str>,
    counter: &mut usize,
) -> El {
    let theme = ctx.theme;
    match node {
        NavNode::Group { label, children } => {
            let g_idx = *counter;
            *counter += 1;
            let mut group = col()
                .key(format!("walkthrough-nav-group-{g_idx}"))
                .w_full()
                .pt(6.0)
                .gap(2.0)
                .child(
                    text(label.to_ascii_uppercase())
                        .font(TextStyle::new(11.0, 600.0).lh(16.0).tracking(0.6))
                        .color(theme.colors.overlay0)
                        .px(8.0)
                        .pb(2.0),
                );
            for child in children {
                group = group.child(render_nav_node(ctx, child, active_id, counter));
            }
            group
        }
        NavNode::Section { label, r#ref, .. } => {
            let idx = *counter;
            *counter += 1;
            render_nav_leaf(ctx, label, r#ref, None, active_id, idx)
        }
        NavNode::File {
            label,
            r#ref,
            status,
        } => {
            let idx = *counter;
            *counter += 1;
            render_nav_leaf(ctx, label, r#ref, Some(*status), active_id, idx)
        }
    }
}

fn render_nav_leaf(
    ctx: &WalkthroughCtx<'_>,
    label: &str,
    ref_id: &str,
    file_status: Option<FileStatus>,
    active_id: Option<&str>,
    idx: usize,
) -> El {
    let theme = ctx.theme;
    let is_active = active_id == Some(ref_id);
    let reviewed = is_section_reviewed(ctx.review, ref_id);
    let dimmed = ctx.task_state.walkthrough.hide_reviewed
        && reviewed
        && !ctx
            .task_state
            .walkthrough
            .revealed_sections
            .contains(ref_id);
    let safe_ref = sanitize_section_key(ref_id);

    let file_prog = ctx
        .payload
        .sections
        .iter()
        .find(|s| s.id == ref_id)
        .map(|sec| section_file_progress(ctx.payload, sec, ctx.review))
        .filter(|&(_, total)| total > 0);

    // Leading compact review toggle button.
    let toggle_label = if reviewed {
        format!("Mark {label} unreviewed")
    } else {
        format!("Mark {label} reviewed")
    };
    let mut toggle = row()
        .key(format!("walkthrough-nav-toggle-{safe_ref}-{idx}"))
        .label(toggle_label)
        .size(20.0, 20.0)
        .center()
        .radius(theme.kit.radius.xs)
        .child(
            icon(
                if reviewed {
                    &icons::CHECK
                } else {
                    &icons::CIRCLE
                },
                12.0,
            )
            .color(if reviewed {
                theme.colors.run_succeeded
            } else {
                theme.colors.overlay0
            })
            .a11y_hidden(),
        );
    if ctx.review_ready {
        let rid = ctx.run_id.to_owned();
        let out_name = ctx.output_name.to_owned();
        let sec_id = ref_id.to_owned();
        toggle = toggle
            .hover(theme.colors.surface1.alpha(0.65))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                toggle_section_reviewed(s, rid.clone(), out_name.clone(), sec_id.clone());
            });
    } else {
        toggle = toggle.opacity(0.45);
    }

    // Clickable label & trailing file count.
    let jump_id = ref_id.to_owned();
    let mut label_row = row()
        .key(format!("walkthrough-nav-item-{safe_ref}-{idx}"))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h(28.0)
        .gap(6.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            jump_to_section(s, jump_id.clone(), tx);
        });

    if let Some(status) = file_status {
        let tone = file_status_tone(status, theme);
        label_row = label_row.child(
            row()
                .size(16.0, 16.0)
                .center()
                .radius(theme.kit.radius.xs)
                .fill(tone.alpha(0.14))
                .child(
                    text(status.as_str())
                        .font(TextStyle::new(10.0, 600.0).mono().lh(12.0))
                        .color(tone),
                ),
        );
    }

    label_row = label_row.child(
        text(label.to_owned())
            .font(if is_active {
                theme.kit.ty.small_medium
            } else {
                theme.kit.ty.small
            })
            .color(if is_active {
                theme.colors.text
            } else {
                theme.colors.subtext1
            })
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    );

    if let Some((f_done, f_total)) = file_prog {
        label_row = label_row.child(
            text(format!("{f_done}/{f_total}"))
                .font(theme.tabular_xs())
                .color(if f_done == f_total {
                    theme.colors.run_succeeded
                } else {
                    theme.colors.overlay0
                }),
        );
    }

    let mut leaf = row()
        .w_full()
        .h(28.0)
        .px(6.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if is_active {
            theme.colors.mauve.alpha(0.14)
        } else {
            Color::TRANSPARENT
        })
        .hover(if is_active {
            theme.colors.mauve.alpha(0.18)
        } else {
            theme.colors.surface0.alpha(0.65)
        })
        .child(toggle)
        .child(label_row);

    if dimmed {
        leaf = leaf.opacity(0.50);
    }

    leaf
}
