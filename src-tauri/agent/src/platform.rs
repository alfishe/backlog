//! The user id, which std does not offer. The one module allowed `unsafe`.
#![allow(unsafe_code)]

#[cfg(unix)]
pub fn uid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { getuid() }
}

#[cfg(not(unix))]
pub fn uid() -> u32 {
    0
}
