//! The **New desktop plugin** dialog: a name, and the ID that comes from it.

use std::path::PathBuf;

use rune::{El, TextEdit, Tx};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, TextInput};
use tracing::info;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::{NewPlugin, NotCreated};

use crate::commands::ids;
use crate::slots::Slots;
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
    /// The runtime works on the request with this number.
    Creates(u64),
    /// It wrote nothing for the plugin with this ID.
    Refused(String, NotCreated),
}

/// Opens the dialog in place of what floats over the page.
pub(crate) fn open(state: &mut AppState) {
    shell::make_room_for_dialog(state);
    state.desktop_plugins.new_plugin = Some(Form::default());
}

fn submit(state: &mut AppState) {
    let host = &mut state.desktop_plugins;
    let Some(form) = &mut host.new_plugin else {
        return;
    };
    let Some(plugin) = NewPlugin::named(&form.name.text) else {
        return;
    };
    host.last_creation += 1;
    let request = host.last_creation;
    form.step = Step::Creates(request);
    let hidden = left_out(&state.slots, plugin.id());
    state.send(AppCommand::CreateDesktopPlugin {
        request,
        plugin,
        hidden,
    });
}

/// What to add to the layout of the user, when it would hide the card or the status bar entry of the
/// new plugin `id`.
fn left_out(slots: &Slots, id: &str) -> Option<String> {
    let (card, item) = (format!("{id}.card"), format!("{id}.item"));
    let places = [
        (slots.overview.has_place_for(&card), card, "overview"),
        (slots.status_bar.has_place_for(&item), item, "status_bar"),
    ];
    let missing = places.into_iter().filter(|(has_place, ..)| !has_place);
    let missing = missing.map(|(_, entry, slot)| format!("\"{entry}\" or \"...\" to {slot}"));
    let missing: Vec<String> = missing.collect();
    (!missing.is_empty()).then(|| {
        let missing = missing.join(", and ");
        format!("The layout in config.json would hide the plugin. Add {missing}.")
    })
}

impl AppState {
    /// Shows the new plugin `id` and its folder, or why there is none. A dialog that the user closed
    /// meanwhile shows neither.
    pub(crate) fn finish_new_plugin(
        &mut self,
        request: u64,
        id: String,
        result: Result<PathBuf, NotCreated>,
        tx: &mut Tx,
    ) {
        if result.is_ok() {
            self.turn_on_new_script(&id);
        }
        let form = self.desktop_plugins.new_plugin.as_mut();
        let waits = |form: &&mut Form| matches!(form.step, Step::Creates(of) if of == request);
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
        .read_only(creates)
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
