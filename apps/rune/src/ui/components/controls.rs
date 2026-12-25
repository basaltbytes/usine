use super::{field_row, surface_card};
use crate::commands::CommandId;
use crate::state::AppState;
use crate::theme::{UsineTheme, tone_border};
use crate::ui::markdown::sanitize_key_segment;
use rune::{Cursor, El, Tx, el, row, text};
use rune_kit::headless::{content_key, select_option_key};
use rune_kit::{Button, ButtonVariant, ControlSize, Switch};
use std::rc::Rc;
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

/// A row whose switch runs a command. A press anywhere on the row moves the switch.
pub(crate) struct SwitchRow<'a> {
    label: &'a str,
    hint: Option<&'a str>,
    on: bool,
    command: CommandId,
    disabled: bool,
    autofocus: bool,
}

impl<'a> SwitchRow<'a> {
    pub(crate) fn new(label: &'a str, on: bool, command: CommandId) -> Self {
        Self {
            label,
            hint: None,
            on,
            command,
            disabled: false,
            autofocus: false,
        }
    }

    /// Puts a line under the label.
    pub(crate) fn hint(mut self, hint: &'a str) -> Self {
        self.hint = Some(hint);
        self
    }

    pub(crate) fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// Gives the switch the focus when its dialog opens.
    pub(crate) fn autofocus(mut self) -> Self {
        self.autofocus = true;
        self
    }

    pub(crate) fn build(self, theme: &UsineTheme) -> El {
        let command = self.command;
        let toggle = move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(command.clone(), tx);
        };
        let mut switch = Switch::new(self.on)
            .label(self.label)
            .hide_label()
            .disabled(self.disabled)
            .on_toggle_tx(toggle.clone())
            .build(&theme.kit);
        if self.autofocus {
            switch = switch.autofocus();
        }
        let row = field_row(self.label, self.hint, switch, theme);
        if self.disabled {
            return row;
        }
        row.cursor(Cursor::Pointer)
            .on_press_tx(toggle)
            // The switch is the one control that the keyboard and assistive technology reach.
            .role("group")
            .focusable(false)
            .a11y_actions(&[])
    }
}

/// Native pill toggle switch (`36×20` track, crisp `16×16` circular thumb, accent when checked,
/// `surface_hover` when off) for boolean settings.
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
        tone_border(theme.colors.accent)
    } else {
        theme.colors.border_input
    };
    let thumb_fill = if checked {
        theme.colors.ink_on_accent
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
        .radius(999.0)
        .fill(track_fill)
        .border(1.0, track_border)
        .child(
            el().absolute(thumb_x, 2.0)
                .size(16.0, 16.0)
                .radius(999.0)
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

    let mut group = surface_card(row(), theme)
        .key(safe_key.clone())
        .role("radiogroup")
        .shrink_by(0.0)
        .padding(2.0)
        .gap(2.0)
        .center_y()
        .flex_wrap();

    for (value, label) in options {
        let active = value == selected;
        let opt_key = format!("{safe_key}-{}", sanitize_key_segment(value));
        let mut pill = row()
            .key(opt_key)
            .role("radio")
            .label(label.clone())
            .checked(active)
            .h(24.0)
            .px(8.0)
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
                    .nowrap(),
            );

        if active {
            pill = pill
                .fill(theme.colors.surface)
                .border(1.0, theme.colors.border_input);
        } else if !disabled {
            pill = pill.hover_fill(theme.colors.hover_subtle);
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

/// Shows option `current` whole when the list of select `key` opens. Call it once the select has
/// mounted in `overlays`: Rune Kit opens a list that scrolls at its top.
pub fn reveal_current_option(overlays: &mut Vec<El>, key: &str, current: &str) {
    let list = content_key(key);
    let option = select_option_key(key, current);
    if let Some(open) = overlays.pop_if(|el| el.key_ref() == Some(list.as_str())) {
        overlays.push(open.on_mount(move |_: &mut AppState, tx| {
            tx.scroll_into_view_in(list.clone(), option.clone());
        }));
    }
}
