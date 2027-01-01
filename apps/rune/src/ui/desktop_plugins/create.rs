//! The **New desktop plugin** dialog: a name, and the ID that comes from it.

use std::path::PathBuf;

use rune::{El, TextEdit, Tx};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, TextInput};
use tracing::info;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::{NewPlugin, NotCreated};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::{dialog_footer, field_block};
use crate::ui::shell;

/// What the dialog holds while it is open.
#[derive(Default)]
pub(crate) struct Form {
    pub(crate) name: TextEdit,
    pub(crate) step: Step,
}

#[derive(Default)]
pub(crate) enum Step {
    #[default]
    Asks,
    /// The runtime writes the folder of the plugin with this ID.
    Creates(String),
    /// It wrote nothing for the plugin with this ID.
    Refused(String, NotCreated),
}

/// Opens the dialog in place of what floats over the page.
pub(crate) fn open(state: &mut AppState) {
    shell::make_room_for_dialog(state);
    state.desktop_plugins.new_plugin = Some(Form::default());
}

fn submit(state: &mut AppState) {
    let Some(form) = &mut state.desktop_plugins.new_plugin else {
        return;
    };
    let plugin = NewPlugin::named(&form.name.text);
    let Some(plugin) = plugin.filter(|_| !matches!(form.step, Step::Creates(_))) else {
        return;
    };
    form.step = Step::Creates(plugin.id().to_owned());
    state.send(AppCommand::CreateDesktopPlugin(plugin));
}

impl AppState {
    /// Shows the new plugin `id` and its folder, or why there is none. A dialog that the user closed
    /// meanwhile shows neither.
    pub(crate) fn finish_new_plugin(
        &mut self,
        id: String,
        result: Result<PathBuf, NotCreated>,
        tx: &mut Tx,
    ) {
        if result.is_ok() {
            self.turn_on_new_script(&id);
        }
        let form = self.desktop_plugins.new_plugin.as_mut();
        let waits = |form: &&mut Form| matches!(&form.step, Step::Creates(of) if *of == id);
        let Some(form) = form.filter(waits) else {
            info!(plugin = %id, "New plugin not shown: its dialog is closed");
            return;
        };
        match result {
            Ok(folder) => {
                super::close(self);
                self.reveal_path(&folder, tx);
                self.run_command(ids::NAV_OVERVIEW, tx);
            }
            Err(reason) => form.step = Step::Refused(id, reason),
        }
    }
}

pub(super) fn mount(form: &Form, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let error = match &form.step {
        Step::Refused(id, NotCreated::Exists) => Some(format!("A plugin named {id} exists")),
        Step::Refused(_, NotCreated::Failed(problem)) => Some(problem.clone()),
        Step::Asks | Step::Creates(_) => None,
    };
    let creates = matches!(form.step, Step::Creates(_));
    let input = TextInput::new(&form.name)
        .label("Name")
        .width(None)
        .autofocus()
        .invalid(error.is_some())
        .on_edit_opt(|s: &mut AppState| Some(&mut s.desktop_plugins.new_plugin.as_mut()?.name))
        .on_change(|s: &mut AppState, _| {
            if let Some(form) = &mut s.desktop_plugins.new_plugin
                && matches!(form.step, Step::Refused(..))
            {
                form.step = Step::Asks;
            }
        })
        .on_submit(|s: &mut AppState, _| submit(s))
        .build(&theme.kit)
        .key("new-desktop-plugin-name");
    let id = NewPlugin::id_from(&form.name.text);
    // The error names the ID.
    let hint = error.is_none().then_some(id.as_str());
    let field = field_block("Name", hint, error.as_deref(), input, theme);
    let footer = dialog_footer(vec![
        Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(super::close)
            .build(&theme.kit)
            .key("new-desktop-plugin-cancel"),
        Button::new("Create")
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .disabled(creates || NewPlugin::named(&form.name.text).is_none())
            .on_press(submit)
            .build(&theme.kit)
            .key("new-desktop-plugin-create"),
    ]);
    Dialog::new("new-desktop-plugin-modal", "New desktop plugin")
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(super::close)
        .child(field)
        .footer(footer)
        .mount(theme, overlays);
}
