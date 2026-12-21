//! 单实例保护：同一时间只允许一个 HotelRadar 在跑。
//!
//! 为什么必须有：多个实例会同时打开同一个 SQLite（写冲突/锁库）和同一个携程
//! WebView2 profile（目录锁冲突，正是之前“白屏/关不掉/卡死”的诱因之一）。
//!
//! Windows 用命名互斥体（CreateMutexW）实现，内核对象随进程退出自动释放，
//! 不存在“残留锁”问题。未获取到锁时弹一个提示并直接退出。

#[cfg(windows)]
pub fn acquire() -> bool {
    use std::ffi::c_void;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateMutexW(attrs: *const c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16, utype: u32)
        -> i32;
    }

    const ERROR_ALREADY_EXISTS: u32 = 183;
    const MB_OK: u32 = 0x0;
    const MB_ICONINFORMATION: u32 = 0x40;

    // 含 Local\ 前缀：限定在当前登录会话内，多用户/远程桌面下互不影响
    let name: Vec<u16> = "Local\\HotelRadar.Desktop.SingleInstance\0"
        .encode_utf16()
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle.is_null() {
        // 创建失败时不阻塞启动（宁可多开，也不要开不了）
        return true;
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        let text: Vec<u16> = "HotelRadar 已经在运行。\n\n请在任务栏切换到已打开的窗口；若界面未显示，请先在任务管理器结束旧的 HotelRadar 进程。\0"
            .encode_utf16()
            .collect();
        let caption: Vec<u16> = "HotelRadar\0".encode_utf16().collect();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                MB_OK | MB_ICONINFORMATION,
            )
        };
        return false;
    }
    // 句柄故意泄漏到进程结束，由内核回收；这样锁在整个进程生命周期内都有效
    true
}

#[cfg(not(windows))]
pub fn acquire() -> bool {
    true
}

#[cfg(all(test, windows))]
mod tests {
    // 注意：这里不直接测 acquire()，因为同一进程内重复调用会让第二次命中 AlreadyExists，
    // 影响其他测试。改为验证互斥体名称编码符合预期（非空、以 NUL 结尾）。
    #[test]
    fn mutex_name_is_well_formed() {
        let name: Vec<u16> = "Local\\HotelRadar.Desktop.SingleInstance\0"
            .encode_utf16()
            .collect();
        assert_eq!(*name.last().unwrap(), 0u16);
        assert!(name.len() > 10);
    }
}
