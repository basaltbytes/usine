//! The nodes that show a value of `state`, and with which the user changes it.

use std::rc::Rc;

use rune::{El, RetainedRegion, Tx, row};
use rune_psychoscript::{Data, NodeArgs};

use super::{flag, text};
use crate::plugins::values::States;
use crate::state::AppState;
use crate::ui::components::Switch;

/// The engine and the app keep nodes while the value changes, so the switch is built with each view.
pub(super) fn switch(args: &NodeArgs, states: &Rc<States>) -> Result<El, String> {
    let label = text(args, "label")?.filter(|label| !label.trim().is_empty());
    let label = label.ok_or("it needs a label")?;
    let is_disabled = flag(args, "disabled")?;
    let key = text(args, "state")?.unwrap_or_default();
    let initial = flag(args, "initial")?;
    let change = args.press_later("onChange");
    let states = Rc::clone(states);
    // The closure holds the region, which therefore lives as long as the node.
    let region = Rc::new(RetainedRegion::new());
    let held = Rc::clone(&region);
    Ok(row()
        .center_y()
        .retained(&region, move |state: &AppState, _| {
            let _ = &held;
            let (states, key, change) = (Rc::clone(&states), key.clone(), change.clone());
            let is_on = states.is_on(&key, initial);
            Switch::new(label.clone(), is_on)
                .show_label()
                .disabled(is_disabled)
                .on_toggle_tx(move |state: &mut AppState, tx: &mut Tx| {
                    let on = !states.is_on(&key, initial);
                    states.switch(&key, on);
                    if let Some(change) = &change {
                        change.run(state, tx, vec![("on", Data::Bool(on))]);
                    }
                })
                .build(&state.theme)
        }))
}
