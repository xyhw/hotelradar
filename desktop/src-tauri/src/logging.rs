//! 轻量文件日志 + 崩溃记录。
//!
//! 不引入第三方日志库（离线环境依赖受限），只做三件最实用的事：
//! 1. 按天写日志文件到 `<app_local_data_dir>/logs/desktop-YYYY-MM-DD.log`
//! 2. 安装 panic hook：panic 时把位置、消息、线程写进日志，便于排查“软件突然没了”
//! 3. 提供 `log_line!` 风格函数，统一带上时间戳与级别
//!
//! 说明：release 下 `panic = "abort"`，panic hook 仍会在进程 abort 前执行，
//! 因此崩溃信息能被记录下来。

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static LOG_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

fn timestamp() -> String {
    // 避免引入 chrono：用 SystemTime 换算到本地可读，仅用于日志排序，精度到秒即可
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    // 东八区固定偏移（该产品仅面向国内），转为 UTC+8
    let local = secs + 8 * 3600;
    let days = local / 86400;
    let rem = local % 86400;
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, mo, d) = civil_from_days(days as i64);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
}

fn date_part() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let local = now.as_secs() + 8 * 3600;
    let (y, mo, d) = civil_from_days((local / 86400) as i64);
    format!("{y:04}-{mo:02}-{d:02}")
}

// 由 Unix 天数换算公历年月日（Howard Hinnant 算法）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 初始化日志目录并安装 panic hook。应在应用启动最早阶段调用。
pub fn init(dir: PathBuf) {
    let _ = std::fs::create_dir_all(&dir);
    *LOG_DIR.lock().unwrap() = Some(dir);

    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "未知位置".to_string());
        let message = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "未知 panic 内容".to_string()
        };
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        write_line(
            "ERROR",
            &format!("PANIC at {location} | thread={name} | {message}"),
        );
        // 仍调用默认 hook，保留控制台输出（开发时可见）
        default_hook(info);
    }));
}

/// 写一行日志。目录未初始化时静默丢弃，绝不因日志失败影响主流程。
pub fn write_line(level: &str, message: &str) {
    let dir = match LOG_DIR.lock().ok().and_then(|guard| guard.clone()) {
        Some(d) => d,
        None => return,
    };
    let path = dir.join(format!("desktop-{}.log", date_part()));
    let line = format!("{} [{}] {}\n", timestamp(), level, message);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn info(message: &str) {
    write_line("INFO", message);
}

pub fn warn(message: &str) {
    write_line("WARN", message);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_date_is_correct() {
        // 1970-01-01 = day 0
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        // 2024-01-01 = 19723 天
        assert_eq!(civil_from_days(19723), (2024, 1, 1));
    }

    #[test]
    fn writes_and_appends() {
        let dir = std::env::temp_dir().join(format!(
            "hr-log-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        init(dir.clone());
        info("hello 1");
        write_line("ERROR", "boom 2");
        let file = dir.join(format!("desktop-{}.log", date_part()));
        let content = std::fs::read_to_string(&file).unwrap();
        assert!(content.contains("hello 1"));
        assert!(content.contains("boom 2"));
        assert!(content.contains("[INFO]"));
        assert!(content.contains("[ERROR]"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
