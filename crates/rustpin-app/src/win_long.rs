//! `SetWindowLongPtrW` / `GetWindowLongPtrW` 的 32 位兼容封装。
//!
//! `windows` crate 只为 `aarch64` / `arm64ec` / `x86_64` 导出 Ptr 版本，x86（i686）目标上
//! 必须退到 `SetWindowLongW` / `GetWindowLongW`（参数与返回值是 `i32`）。调用方统一按
//! `isize` 传值取值，两边语义等价：指针宽度就是 `isize` 宽度。

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::WINDOW_LONG_PTR_INDEX;

#[cfg(target_pointer_width = "64")]
#[inline]
pub unsafe fn set_window_long_ptr(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
    unsafe { windows::Win32::UI::WindowsAndMessaging::SetWindowLongPtrW(hwnd, index, value) }
}

#[cfg(target_pointer_width = "32")]
#[inline]
pub unsafe fn set_window_long_ptr(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
    unsafe {
        windows::Win32::UI::WindowsAndMessaging::SetWindowLongW(hwnd, index, value as i32) as isize
    }
}

#[cfg(target_pointer_width = "64")]
#[inline]
pub unsafe fn get_window_long_ptr(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
    unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowLongPtrW(hwnd, index) }
}

#[cfg(target_pointer_width = "32")]
#[inline]
pub unsafe fn get_window_long_ptr(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
    unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowLongW(hwnd, index) as isize }
}
