//! What the functions of the host refuse, and the words of their errors.

use rune::Chord;
use rune_psychoscript::{HostCtx, Val};
use usine_rune_core::config::is_id_like;
use usine_rune_core::plugins::contract::{self, SlotUse};
use usine_rune_core::plugins::{ScriptId, is_script_id};

use super::api::read_call;
use super::snapshots::View;

/// How long the key of a `state` can be, in characters.
const MAX_STATE_KEY: usize = 200;

/// Why `value` can't be a `kind`, for the error that the script gets.
pub(super) fn problem(ctx: &HostCtx<'_>, kind: &str, value: Val) -> Option<String> {
    let given = ctx.as_str(value);
    let shown = || match &given {
        Some(text) => format!("\"{}\"", text.chars().take(60).collect::<String>()),
        None => ctx.format_val(value),
    };
    let name = given.as_deref();
    match kind {
        "id" => match name.filter(|id| is_script_id(id)) {
            None => Some(format!(
                "{} can't be an ID. Use lowercase letters, digits, and hyphens.",
                shown()
            )),
            Some(id) => (!is_id_like(&ScriptId::user().full(id)))
                .then(|| format!("The ID {} is too long. Use at most 31 characters.", shown())),
        },
        "state" => match name {
            None | Some("") => Some("state needs a key".to_owned()),
            Some(key) => (key.chars().count() > MAX_STATE_KEY)
                .then(|| format!("The key of a state has more than {MAX_STATE_KEY} characters")),
        },
        "slot" => match name.and_then(contract::slot_use) {
            Some(SlotUse::Shape(_)) => None,
            Some(SlotUse::Closed(reason)) => {
                Some(format!("Scripts can't add to {}: {reason}", shown()))
            }
            None => Some(format!("There is no slot {}", shown())),
        },
        "position" => {
            let position = value.as_f64();
            let fits =
                position.is_some_and(|at| at.fract() == 0.0 && (0.0..=65535.0).contains(&at));
            (!fits).then(|| {
                format!(
                    "The position {} isn't a whole number from 0 to 65535",
                    shown()
                )
            })
        }
        "chord" => {
            let fits = name.is_some_and(|chord| chord.parse::<Chord>().is_ok());
            (!fits).then(|| format!("There is no key {}. Write it as mod+shift+u.", shown()))
        }
        "command" => {
            let call = match name.map(|id| read_call(id, None)).transpose() {
                Ok(call) => call,
                Err(refusal) => return Some(refusal),
            };
            let fits = call.is_some_and(|call| {
                is_id_like(&call.id.to_string()) && call.target.as_deref() != Some("")
            });
            (!fits).then(|| format!("{} isn't the ID of a command", shown()))
        }
        "icon" | "tone" | "color" | "style" | "role" => {
            let names = match kind {
                "icon" => contract::ICONS,
                "tone" => contract::TONES,
                "color" => contract::COLORS,
                "style" => contract::TEXT_STYLES,
                _ => contract::ROLES,
            };
            let fits = name.is_some_and(|name| names.contains(&name));
            (!fits).then(|| format!("There is no {kind} {}", shown()))
        }
        _ => {
            let view = name.and_then(View::from_name);
            let fits = matches!(view, Some(View::Overview | View::Projects));
            (!fits).then(|| format!("There is no data {}", shown()))
        }
    }
}
