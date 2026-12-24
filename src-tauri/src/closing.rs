//! Closing the window: hold it until the page has saved.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::{Emitter, Manager, Window, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// How long the page may take before the user is asked.
const PATIENCE: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Closing(Mutex<State>);

#[derive(Default)]
struct State {
    waiting: bool,
    attempt: u32,
}

impl Closing {
    /// Start waiting for the page. Returns nothing if that is already going on.
    fn begin(&self) -> Option<u32> {
        let mut state = self.lock();
        if state.waiting {
            return None;
        }
        state.waiting = true;
        state.attempt += 1;
        Some(state.attempt)
    }

    /// The page has answered.
    pub fn end(&self) {
        self.lock().waiting = false;
    }

    fn is_waiting(&self, attempt: u32) -> bool {
        let state = self.lock();
        state.waiting && state.attempt == attempt
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else { return };
    api.prevent_close();
    let Some(attempt) = window.state::<Closing>().begin() else { return };
    // The page saves and then calls `finish_close`. If the event cannot be delivered,
    // the question below is the way out.
    let _ = window.emit("closing", ());

    let window = window.clone();
    thread::spawn(move || {
        thread::sleep(PATIENCE);
        let closing = window.state::<Closing>();
        if !closing.is_waiting(attempt) {
            return;
        }
        let close = window
            .dialog()
            .message("Your last changes may not be saved yet.")
            .title("Close Personal Backlog?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Close anyway".into(), "Keep open".into()))
            .blocking_show();
        // The page may have answered while the question was open.
        if closing.is_waiting(attempt) {
            closing.end();
            if close {
                let _ = window.destroy();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e2_only_the_current_attempt_counts() {
        let closing = Closing::default();
        let first = closing.begin().unwrap();
        assert!(closing.begin().is_none(), "a second click does not start over");
        assert!(closing.is_waiting(first));
        closing.end();
        assert!(!closing.is_waiting(first));
        let second = closing.begin().unwrap();
        assert!(!closing.is_waiting(first), "the timer of an old attempt does nothing");
        assert!(closing.is_waiting(second));
    }
}
