//! Shared native Settings design primitives: pages, headers, cards, field rows/blocks,
//! status pills, two-step danger buttons, toggle switches, and choice pills.

use crate::ui::components::inset_header_corners;
use std::rc::Rc;

use rune::{Color, Cursor, El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{page_header, page_scroll};
use crate::ui::markdown::sanitize_key_segment;

pub enum PageKind {
    List,
    Form,
}

pub fn settings_page(key: &str, kind: PageKind, content: El, theme: &UsineTheme) -> El {
    let safe_key = sanitize_key_segment(key);
    let content = content.w_full().gap(20.0);
    let content = match kind {
        PageKind::List => content,
        PageKind::Form => content.max_w(920.0),
    };
    let inner = col().key(format!("{safe_key}-inner")).child(content);
    page_scroll(&safe_key, inner, theme)
}

pub fn settings_page_header(
    title: &str,
    subtitle: Option<&str>,
    trailing_actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let subtitle = subtitle.filter(|s| !s.trim().is_empty()).map(|s| {
        text(s.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0)
            .wrap()
    });
    page_header(
        text(title.to_owned()).wrap(),
        None,
        subtitle,
        trailing_actions,
        theme,
    )
}

/// Embedded editors share their host page's title. Standalone editors can place tabs or
/// navigation controls between their header and their fields.
pub enum EditorLayout {
    Page(Vec<El>),
    Embedded(Vec<El>),
}

impl EditorLayout {
    pub(super) fn header(
        self,
        title: &str,
        subtitle: Option<&str>,
        actions: Option<El>,
        badges: Option<El>,
        theme: &UsineTheme,
    ) -> El {
        let (heading, below) = match self {
            Self::Page(below) => (settings_page_header(title, subtitle, actions, theme), below),
            Self::Embedded(below) => (
                col()
                    .w_full()
                    .gap(4.0)
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(8.0)
                            .child(
                                text(title.to_owned())
                                    .font(theme.heading_lg())
                                    .color(theme.colors.text)
                                    .grow(1.0)
                                    .wrap(),
                            )
                            .children(actions),
                    )
                    .children(subtitle.map(|s| {
                        text(s.to_owned())
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.subtext0)
                            .wrap()
                    })),
                below,
            ),
        };
        col()
            .w_full()
            .gap(20.0)
            .child(col().w_full().gap(8.0).child(heading).children(badges))
            .children(below)
    }
}

/// Renders a grouped Catppuccin Mocha settings card with a subtle tinted header bar, bottom
/// hairline divider, optional right-aligned header action, and generous `16px` padded body.
pub fn settings_card(
    title: &str,
    description: Option<&str>,
    header_action: Option<El>,
    body: El,
    theme: &UsineTheme,
) -> El {
    let mut title_col = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(
        text(title.to_owned())
            .font(theme.kit.ty.body_medium)
            .color(theme.colors.text),
    );
    if let Some(desc) = description
        && !desc.trim().is_empty()
    {
        title_col = title_col.child(
            text(desc.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    let mut header = row()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(12.0)
        .justify_between()
        .center_y()
        .flex_wrap()
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.surface0.alpha(0.28))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(title_col);
    if let Some(action) = header_action {
        header = header.child(row().gap(8.0).center_y().shrink_by(0.0).child(action));
    }

    col()
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header)
        .child(col().w_full().padding(16.0).gap(14.0).child(body))
}

/// Renders a vertical form field: medium label, control, optional muted hint, and optional inline
/// red validation diagnostic.
pub fn field_block(
    label: &str,
    hint: Option<&str>,
    error: Option<&str>,
    control: El,
    theme: &UsineTheme,
) -> El {
    let mut block = col()
        .w_full()
        .gap(6.0)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(control);

    if let Some(err) = error
        && !err.trim().is_empty()
    {
        block = block.child(
            text(err.to_owned())
                .role("alert")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }
    if let Some(h) = hint
        && !h.trim().is_empty()
    {
        block = block.child(
            text(h.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }
    block
}

/// Renders a horizontal macOS-settings-style row: label and muted helper text on the left,
/// right-aligned control on the right.
pub fn field_row(label: &str, hint: Option<&str>, control: El, theme: &UsineTheme) -> El {
    let mut left = col().grow(1.0).shrink().min_w(180.0).gap(2.0).child(
        text(label.to_owned())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text),
    );
    if let Some(h) = hint
        && !h.trim().is_empty()
    {
        left = left.child(
            text(h.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    row()
        .w_full()
        .py(8.0)
        .gap(16.0)
        .justify_between()
        .center_y()
        .flex_wrap()
        .child(left)
        .child(row().shrink_by(0.0).center_y().child(control))
}

/// Subtle horizontal hairline divider between grouped [`field_row`] entries inside a card.
pub fn field_divider(theme: &UsineTheme) -> El {
    el().w_full()
        .h(1.0)
        .fill(theme.colors.border_subtle)
        .a11y_hidden()
}

/// Renders a key-value fact row for read-only facts rails and inspection panels.
pub fn fact_row(label: &str, value: El, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .py(5.0)
        .gap(16.0)
        .justify_between()
        .center_y()
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .shrink_by(0.0),
        )
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .justify_end()
                .center_y()
                .child(value),
        )
}

/// Renders an sRGB-alpha tinted status pill (`tone.alpha(0.14)` fill, `tone.alpha(0.32)` border).
pub fn status_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    row()
        .h(22.0)
        .px(8.0)
        .center_y()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone.alpha(0.32))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone)
                .single_line(),
        )
}

/// Reusable two-step destructive action control (`Idle -> Confirm / Cancel`) for Delete, Remove,
/// Revoke, and Revert flows.
#[allow(clippy::too_many_arguments)]
pub fn two_step_danger_button(
    key: &str,
    idle_label: &str,
    confirm_label: &str,
    cancel_label: &str,
    is_confirming: bool,
    busy: bool,
    on_arm: impl Fn(&mut AppState) + 'static,
    on_confirm: impl Fn(&mut AppState) + 'static,
    on_cancel: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    if !is_confirming {
        return Button::new(idle_label.to_owned())
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .disabled(busy)
            .on_press(on_arm)
            .build(&theme.kit)
            .key(format!("{safe_key}-arm"));
    }

    row()
        .key(format!("{safe_key}-confirm-group"))
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .justify_end()
        .child(
            Button::new(cancel_label.to_owned())
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .disabled(busy)
                .on_press(on_cancel)
                .build(&theme.kit)
                .key(format!("{safe_key}-cancel")),
        )
        .child(
            Button::new(confirm_label.to_owned())
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .disabled(busy)
                .on_press(on_confirm)
                .build(&theme.kit)
                .key(format!("{safe_key}-confirm")),
        )
}

/// Native pill toggle switch (`36×20` track, crisp `16×16` circular thumb, mauve when checked,
/// `surface1` when off) for boolean settings.
pub fn toggle_switch(
    key: &str,
    checked: bool,
    disabled: bool,
    on_toggle: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    let track_fill = if checked {
        theme.colors.mauve
    } else {
        theme.colors.surface1
    };
    let track_border = if checked {
        theme.colors.mauve.alpha(0.60)
    } else {
        theme.colors.border_input
    };
    let thumb_fill = if checked {
        theme.colors.crust
    } else {
        theme.colors.text
    };
    let thumb_x = if checked { 18.0 } else { 2.0 };

    let mut switch = el()
        .key(safe_key)
        .role("switch")
        .label(if checked { "On" } else { "Off" })
        .size(36.0, 20.0)
        .shrink_by(0.0)
        .radius(10.0)
        .fill(track_fill)
        .border(1.0, track_border)
        .child(
            el().absolute(thumb_x, 2.0)
                .size(16.0, 16.0)
                .radius(8.0)
                .fill(thumb_fill)
                .a11y_hidden(),
        );

    if disabled {
        switch = switch.opacity(0.45);
    } else {
        switch = switch
            .cursor(Cursor::Pointer)
            .focusable(true)
            .on_press(on_toggle);
    }
    switch
}

type ChoiceSelectHandler = Rc<dyn Fn(&mut AppState, String)>;

/// Clean segmented pill selector for small enums (`7d/30d/all`, `local/ssh/cloudflare`,
/// `off/deliveries/endpoint`, `all/essential`, `latest/next`, `viewer/operator/maintainer`, etc.).
pub fn choice_pills(
    key: &str,
    options: &[(String, String)],
    selected: &str,
    disabled: bool,
    on_select: impl Fn(&mut AppState, String) + 'static,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    let handler: ChoiceSelectHandler = Rc::new(on_select);

    let mut group = row()
        .key(safe_key.clone())
        .role("radiogroup")
        .shrink_by(0.0)
        .padding(2.0)
        .gap(2.0)
        .center_y()
        .flex_wrap()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust.alpha(0.65))
        .border(1.0, theme.colors.border_subtle);

    for (value, label) in options {
        let active = value == selected;
        let opt_key = format!("{safe_key}-{}", sanitize_key_segment(value));
        let mut pill = row()
            .key(opt_key)
            .role("radio")
            .label(label.clone())
            .h(24.0)
            .px(10.0)
            .center()
            .radius(theme.kit.radius.xs)
            .child(
                text(label.clone())
                    .font(if active {
                        theme.kit.ty.small_medium
                    } else {
                        theme.kit.ty.small
                    })
                    .color(if active {
                        theme.colors.text
                    } else {
                        theme.colors.subtext0
                    })
                    .single_line(),
            );

        if active {
            pill = pill
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_input);
        } else {
            pill = pill.border(1.0, Color::TRANSPARENT);
            if !disabled {
                pill = pill.hover_fill(Color::WHITE.alpha(0.05));
            }
        }

        if disabled {
            pill = pill.opacity(0.50);
        } else {
            let cb = Rc::clone(&handler);
            let val = value.clone();
            pill = pill
                .cursor(Cursor::Pointer)
                .focusable(true)
                .on_press(move |s: &mut AppState| cb(s, val.clone()));
        }

        group = group.child(pill);
    }

    group
}
