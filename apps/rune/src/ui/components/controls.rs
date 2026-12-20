//! Shared interactive controls: underline tab strips, segmented pill tabs, choice pills,
//! toggle switches, two-step destructive buttons, popover menu rows, and disclosures.

use std::rc::Rc;

use rune::{Color, Cursor, El, Icon, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;

type ChoiceSelectHandler = Rc<dyn Fn(&mut AppState, String)>;

/// Single item in a horizontal underline [`tab_strip`].
pub struct TabItem {
    pub key: String,
    pub label: String,
    pub active: bool,
    pub on_press: Box<dyn Fn(&mut AppState)>,
}

/// Renders a full-width underline tab strip with uniform `38px` height and accent indicator.
pub fn tab_strip(key: &str, items: Vec<TabItem>, theme: &UsineTheme) -> El {
    let mut bar = row()
        .key(key.to_owned())
        .role("tablist")
        .w_full()
        .gap(20.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);

    for item in items {
        let active = item.active;
        let on_press = item.on_press;
        let mut tab = row()
            .key(item.key)
            .role("tab")
            .h(38.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .focusable(true)
            .on_press(move |s: &mut AppState| on_press(s))
            .child(
                text(item.label)
                    .font(if active {
                        theme.kit.ty.ui_medium
                    } else {
                        theme.kit.ty.ui
                    })
                    .color(if active {
                        theme.colors.text
                    } else {
                        theme.colors.text_muted
                    }),
            );
        if active {
            tab = tab.border_sides([0.0, 0.0, 2.0, 0.0], theme.colors.accent);
        } else {
            tab = tab
                .border_sides([0.0, 0.0, 2.0, 0.0], Color::TRANSPARENT)
                .hover_fill(theme.colors.hover_subtle);
        }
        bar = bar.child(tab);
    }

    bar
}

/// Renders a segmented pill selector (`7d/30d/all`, `Unified/Split`, `Stable/Next`, etc.).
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
        .fill(theme.colors.sunken.alpha(0.65))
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
                        theme.colors.text_muted
                    })
                    .single_line(),
            );

        if active {
            pill = pill
                .fill(theme.colors.surface)
                .border(1.0, theme.colors.border_input);
        } else {
            pill = pill.border(1.0, Color::TRANSPARENT);
            if !disabled {
                pill = pill.hover_fill(theme.colors.hover_subtle);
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

/// Renders a toggle switch (`36x20` track, `16x16` thumb) for boolean settings.
pub fn toggle_switch(
    key: &str,
    checked: bool,
    disabled: bool,
    on_toggle: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    let track_fill = if checked {
        theme.colors.accent
    } else {
        theme.colors.surface_hover
    };
    let track_border = if checked {
        theme.colors.accent.alpha(0.60)
    } else {
        theme.colors.border_input
    };
    let thumb_fill = if checked {
        theme.colors.ink_on_accent
    } else {
        theme.colors.text
    };
    let thumb_x = if checked { 18.0 } else { 2.0 };

    let mut switch = rune::el()
        .key(safe_key)
        .role("switch")
        .label(if checked { "On" } else { "Off" })
        .size(36.0, 20.0)
        .shrink_by(0.0)
        .radius(10.0)
        .fill(track_fill)
        .border(1.0, track_border)
        .child(
            rune::el()
                .absolute(thumb_x, 2.0)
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

/// Reusable two-step destructive action control (`Idle -> Cancel / Confirm`) for Delete, Remove,
/// Revoke, Cancel, and Revert flows.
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

/// Uniform popover or context menu item row with optional leading icon, danger tone, and press
/// handler.
pub fn menu_item_row(
    key: impl Into<String>,
    label: impl Into<String>,
    glyph: Option<&'static Icon>,
    danger: bool,
    on_press: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let label_str = label.into();
    let fg = if danger {
        theme.colors.run_failed
    } else {
        theme.colors.text
    };
    let hover = if danger {
        theme.colors.run_failed.alpha(0.14)
    } else {
        theme.colors.hover_strong
    };

    let mut item = row()
        .key(key.into())
        .role("menu-item")
        .label(label_str.clone())
        .w_full()
        .h(28.0)
        .px(10.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover(hover)
        .on_press(on_press);
    if let Some(g) = glyph {
        item = item.child(icon(g, 14.0).color(fg).a11y_hidden());
    }
    item.child(
        text(label_str)
            .font(theme.kit.ty.small_medium)
            .color(fg)
            .truncate()
            .shrink()
            .min_w(0.0),
    )
}

/// Compact chevron disclosure trigger used for expandable details, raw payloads, and collapsible
/// cards.
pub fn disclosure_header(
    key: impl Into<String>,
    label: impl Into<String>,
    expanded: bool,
    trailing: Option<El>,
    on_toggle: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let label_str = label.into();
    let chevron = if expanded {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };
    let mut trigger = row()
        .key(key.into())
        .role("button")
        .label(label_str.clone())
        .px(6.0)
        .py(3.0)
        .gap(5.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .on_press(on_toggle)
        .child(
            icon(chevron, 13.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
        .child(
            text(label_str)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        );
    if let Some(extra) = trailing {
        trigger = trigger.child(extra);
    }
    trigger
}
