//! The icon itself, and the thread that the system answers it on.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use rune::{AppHandle, Tray, TrayError, TrayEvent, TrayIcon, TraySpec};
use tracing::error;

use super::model::{MenuLine, tray_items};
use crate::state::AppState;
use crate::ui::components::USINE_MARK_TILES;

/// What the icon shows.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Look {
    pub lines: Vec<MenuLine>,
    /// How many entries need the operator.
    pub count: usize,
}

struct Shared {
    /// `None` in the tests, and while the icon goes away.
    tray: Option<Tray>,
    look: Look,
}

/// The icon and its menu. It goes away when this drops.
pub(super) struct Icon {
    shared: Arc<Mutex<Shared>>,
    /// Stands in for the answer of the system when there is no tray.
    assumed: Option<bool>,
}

fn lock(shared: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now_ms() -> i64 {
    chrono::DateTime::<chrono::Utc>::from(rune::time::system_now()).timestamp_millis()
}

impl Icon {
    /// Makes the icon. macOS needs this, and the drop, on the main thread.
    pub(super) fn new(app: AppHandle<AppState>, look: Look) -> Result<Self, TrayError> {
        let spec = TraySpec::new("dev.usine.desktop", "usine", picture(look.count)?)
            .tooltip(name(look.count))
            .menu(tray_items(&look.lines, now_ms()))
            .menu_on_primary_click(cfg!(target_os = "macos"));
        let icon = Self {
            shared: Arc::new(Mutex::new(Shared { tray: None, look })),
            assumed: None,
        };
        // The tray owns the callback, so a strong reference would keep both alive.
        let shared = Arc::downgrade(&icon.shared);
        let tray = Tray::new(spec, move |event| match event {
            // Rune shows the items set here in the menu that is about to open.
            TrayEvent::MenuOpened => {
                if let Some(shared) = shared.upgrade() {
                    let shared = lock(&shared);
                    if let Some(tray) = &shared.tray {
                        tray.set_menu(tray_items(&shared.look.lines, now_ms()));
                    }
                }
            }
            event => app.update(move |state, tx| state.on_tray_event(event, tx)),
        })?;
        let mut shared = lock(&icon.shared);
        show_count(&tray, shared.look.count);
        shared.tray = Some(tray);
        drop(shared);
        Ok(icon)
    }

    #[cfg(test)]
    pub(super) fn still(shown: Option<bool>) -> Self {
        let look = Look {
            lines: Vec::new(),
            count: 0,
        };
        Self {
            shared: Arc::new(Mutex::new(Shared { tray: None, look })),
            assumed: shown,
        }
    }

    pub(super) fn host_shown(&self) -> Option<bool> {
        let shared = lock(&self.shared);
        shared.tray.as_ref().map_or(self.assumed, Tray::host_shown)
    }

    /// Changes what the icon shows, and leaves the system alone when nothing changed.
    pub(super) fn show(&self, look: Look) {
        let mut shared = lock(&self.shared);
        if shared.look == look {
            return;
        }
        if let Some(tray) = &shared.tray {
            if shared.look.lines != look.lines {
                tray.set_menu(tray_items(&look.lines, now_ms()));
            }
            if shared.look.count != look.count {
                tray.set_tooltip(name(look.count));
                show_count(tray, look.count);
            }
        }
        shared.look = look;
    }

    #[cfg(test)]
    pub(super) fn look(&self) -> Look {
        lock(&self.shared).look.clone()
    }
}

impl Drop for Icon {
    fn drop(&mut self) {
        // Dropping the tray waits for its thread, which can wait for the lock.
        let tray = lock(&self.shared).tray.take();
        drop(tray);
    }
}

/// The tooltip and accessible name of the icon.
pub(super) fn name(count: usize) -> String {
    match count {
        0 => "usine".to_owned(),
        1 => "usine: 1 needs you".to_owned(),
        _ => format!("usine: {count} need you"),
    }
}

/// macOS puts the number beside the icon, where the other systems show no text.
fn show_count(tray: &Tray, count: usize) {
    tray.set_accessibility_label(name(count));
    if cfg!(target_os = "macos") {
        let title = if count == 0 {
            String::new()
        } else {
            count.to_string()
        };
        tray.set_title(title);
        return;
    }
    if let Err(err) = picture(count).and_then(|icon| tray.set_icon(icon)) {
        error!(error = %err, count, "Could not draw the number in the icon");
    }
}

fn picture(count: usize) -> Result<TrayIcon, TrayError> {
    if cfg!(target_os = "macos") {
        return Ok(mark());
    }
    let png = numbered(count);
    let small = TrayIcon::from_png_resized(png, 16)?;
    Ok(TrayIcon::from_png(png)?.with_representation(small))
}

/// The coloured app icon with `count` in its corner. `scripts/generate-icons.sh` draws them.
pub(super) fn numbered(count: usize) -> &'static [u8] {
    const PLAIN: &[u8] = include_bytes!("../../packaging/tray/usine.png");
    const DIGITS: [&[u8]; 9] = [
        include_bytes!("../../packaging/tray/usine-1.png"),
        include_bytes!("../../packaging/tray/usine-2.png"),
        include_bytes!("../../packaging/tray/usine-3.png"),
        include_bytes!("../../packaging/tray/usine-4.png"),
        include_bytes!("../../packaging/tray/usine-5.png"),
        include_bytes!("../../packaging/tray/usine-6.png"),
        include_bytes!("../../packaging/tray/usine-7.png"),
        include_bytes!("../../packaging/tray/usine-8.png"),
        include_bytes!("../../packaging/tray/usine-9.png"),
    ];
    const MORE: &[u8] = include_bytes!("../../packaging/tray/usine-9-plus.png");
    match count.checked_sub(1) {
        None => PLAIN,
        Some(index) => DIGITS.get(index).copied().unwrap_or(MORE),
    }
}

/// The tiles of the brand mark in one colour, which macOS replaces to fit the menu bar.
fn mark() -> TrayIcon {
    const SIDE: u32 = 32;
    /// Pixels of the picture to a unit of the mark's 64×64 grid.
    const SCALE: f32 = 0.5;
    /// Points sampled along each side of a pixel, for smooth corners.
    const SAMPLES: u32 = 4;

    let covers = |x: f32, y: f32| {
        USINE_MARK_TILES.iter().any(|&(left, top, _)| {
            // The distance to the rounded tile of 16×16 units with corners of 4.
            let past = |at: f32, start: f32| ((at - start - 8.0).abs() - 4.0).max(0.0);
            past(x, left).hypot(past(y, top)) <= 4.0
        })
    };
    let mut pixels = Vec::with_capacity((SIDE * SIDE * 4) as usize);
    for y in 0..SIDE {
        for x in 0..SIDE {
            let at = |pixel: u32, sample: u32| {
                (pixel as f32 + (sample as f32 + 0.5) / SAMPLES as f32) / SCALE
            };
            let samples = (0..SAMPLES).flat_map(|j| (0..SAMPLES).map(move |i| (i, j)));
            let hits = samples.filter(|&(i, j)| covers(at(x, i), at(y, j))).count();
            let alpha = hits as u32 * 255 / (SAMPLES * SAMPLES);
            pixels.extend([0, 0, 0, u8::try_from(alpha).unwrap_or(u8::MAX)]);
        }
    }
    TrayIcon::rgba(SIDE, SIDE, pixels)
        .point_size(16.0, 16.0)
        .template(true)
}
