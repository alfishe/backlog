//! Windows: Alt alone does nothing.
//!
//! Alt normally selects the menu bar, and until the next key or click the system then runs a
//! loop of its own, in which the app does not answer the page. This window has no menu bar, so
//! nobody would see why the app hangs. It can even happen without the user: `tao` simulates
//! Alt when the system does not let a new window come to the front.

use std::ffi::c_void;

use tauri::WebviewWindow;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{SC_KEYMENU, WM_SYSCOMMAND};

/// Call it on the main thread, which owns the window.
pub fn ignore(window: &WebviewWindow) -> tauri::Result<()> {
    let handle: *mut c_void = window.hwnd()?.0;
    // SAFETY: the window belongs to this thread, and `filter` is a function that always exists.
    // Without the filter the app still works, so a failure is not an error.
    unsafe { SetWindowSubclass(handle, Some(filter), 1, 0) };
    Ok(())
}

unsafe extern "system" fn filter(window: HWND, message: u32, w: WPARAM, l: LPARAM, _: usize, _: usize) -> LRESULT {
    if is_alt_alone(message, w, l) {
        return 0;
    }
    // SAFETY: passes on what the system called this function with.
    unsafe { DefSubclassProc(window, message, w, l) }
}

/// With another key, such as Alt+Space for the window menu, `l` is that key.
fn is_alt_alone(message: u32, w: WPARAM, l: LPARAM) -> bool {
    // The system uses the lowest four bits itself.
    message == WM_SYSCOMMAND && w & 0xfff0 == SC_KEYMENU as usize && l == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SC_CLOSE, WM_KEYDOWN};

    #[test]
    fn e11_only_alt_alone_is_ignored() {
        let menu = SC_KEYMENU as usize;
        assert!(is_alt_alone(WM_SYSCOMMAND, menu, 0));
        assert!(is_alt_alone(WM_SYSCOMMAND, menu | 2, 0));
        assert!(!is_alt_alone(WM_SYSCOMMAND, menu, ' ' as isize), "Alt+Space opens the window menu");
        assert!(!is_alt_alone(WM_SYSCOMMAND, SC_CLOSE as usize, 0));
        assert!(!is_alt_alone(WM_KEYDOWN, menu, 0));
    }
}
