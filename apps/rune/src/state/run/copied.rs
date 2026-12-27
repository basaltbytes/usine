//! Copying the ID of a run, and the short time in which the control that did says so.

use rune::{Tx, WakeKey};

use crate::state::AppState;

const COPIED_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_4350);
const COPIED_FOR: f64 = 1.5;

/// The control that copied an ID, and when it stops saying so.
#[derive(Clone, Copy, Debug)]
pub struct Copied {
    control: &'static str,
    until: f64,
}

impl AppState {
    /// Copies the whole ID of a run. `control` then says so, unless the system refused.
    pub fn copy_run_id(&mut self, run_id: &str, control: &'static str, tx: &mut Tx) {
        tx.copy_then(run_id, move |state: &mut AppState, result, tx: &mut Tx| {
            if let Err(error) = result {
                tracing::warn!(%error, "The clipboard refused the ID of a run");
                return;
            }
            let until = tx.clock() + COPIED_FOR;
            state.run_id_copied = Some(Copied { control, until });
            tx.wake_at_key(COPIED_WAKE, until);
        });
    }

    /// Whether `control` copied an ID just now.
    pub fn just_copied(&self, control: &str) -> bool {
        self.run_id_copied
            .is_some_and(|copied| copied.control == control)
    }

    pub(crate) fn poll_copied(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(copied) = self.run_id_copied else {
            return false;
        };
        if now < copied.until {
            tx.wake_at_key(COPIED_WAKE, copied.until);
            return false;
        }
        self.run_id_copied = None;
        true
    }
}
