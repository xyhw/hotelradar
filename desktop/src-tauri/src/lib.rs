use rusqlite::{Connection, OptionalExtension, params};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

mod crypto;
mod logging;
mod portable_update;
mod single_instance;

// 桌面客户端固定的云端 API 地址（与前端 vite.config.ts 的 __HR_CLOUD_API__ 保持一致）。
// 目标：软件是“云端 H5 的本地集成客户端”，地址不可由用户随意更改。
// 允许通过环境变量在构建/运行期覆盖（测试/内网场景）。
fn cloud_api_base() -> String {
    std::env::var("HR_CLOUD_API")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://113.44.133.77:3000".to_string())
}

// 读取可选的时间间隔（秒）：支持 HR_*_SECS 环境变量，便于测试缩短等待；缺省用默认值。
fn env_secs(name: &str, default_secs: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_secs)
}

struct CollectorState {
    last_url: Mutex<String>,
    // 云端调度下发的“待完成”任务（jobId, providerHotelId, leaseToken）：本地采集成功时回写 complete。
    pending_job: Mutex<Option<(String, String, String)>>,
    // 携程页面最近上报的状态（登录态/是否详情页/是否有采集按钮），供调度器决策。
    ctrip_state: Mutex<Option<serde_json::Value>>,
    // 当前这一轮采集是否为“后台自动采集”（调度器驱动）：自动采集完成后静默收尾，
    // 最近一次已知登录态（true=已登录 / false=未登录 / None=未知）：用于“刚失效”时只提醒一次并落盘。
    last_logged_in: Mutex<Option<(String, bool)>>,
    // (userId, collectRunId, consecutive need_login count)
    login_probe: Mutex<Option<(String, String, u32)>>,
    login_paused_until: Mutex<Option<i64>>,
    ctrip_task: Mutex<Option<CtripTask>>,
    page_login: Mutex<Option<bool>>,
    // 不弹主窗口、不打扰用户可见的携程窗口。
    auto_collect: Mutex<bool>,
    // ctrip-browser 窗口当前绑定的是哪个 userId 的 profile（None=还没有窗口/未知）。
    // 用于防止“切账号后复用上一个账号的携程窗口/profile”导致登录态串号。
    ctrip_window_user: Mutex<Option<String>>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtripTask {
    mode: String,
    #[serde(default)]
    main_hotel_id: String,
    #[serde(default)]
    main_hotel_name: String,
    #[serde(default)]
    return_route: String,
}

fn default_ctrip_task() -> CtripTask {
    CtripTask {
        mode: "collect".to_string(),
        main_hotel_id: String::new(),
        main_hotel_name: String::new(),
        return_route: "/ctrip-local".to_string(),
    }
}

fn normalize_ctrip_task(task: Option<CtripTask>) -> CtripTask {
    let mut task = task.unwrap_or_else(default_ctrip_task);
    if !matches!(
        task.mode.as_str(),
        "bind" | "add_own" | "add_competitor" | "collect"
    ) {
        task.mode = "collect".to_string();
    }
    task
}

// 本地轻量数据库（SQLite）路径
struct LocalDb {
    path: std::path::PathBuf,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn build_upload_rooms(rooms: &Option<serde_json::Value>) -> serde_json::Value {
    let mut out = Vec::new();
    if let Some(list) = rooms.as_ref().and_then(|value| value.as_array()) {
        for room in list {
            let room_type = room
                .get("roomType")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if room_type.chars().count() < 2 || room_type.chars().count() > 80 {
                continue;
            }
            let prices: Vec<i64> = room
                .get("rates")
                .and_then(|v| v.as_array())
                .map(|rates| {
                    rates
                        .iter()
                        .filter_map(|r| r.get("price").and_then(|p| p.as_i64()))
                        .filter(|p| *p > 0 && *p <= 1_000_000)
                        .collect()
                })
                .unwrap_or_default();
            if prices.is_empty() {
                continue;
            }
            let price = *prices.iter().min().unwrap();
            out.push(serde_json::json!({
                "roomType": room_type,
                "area": room.get("area").and_then(|v| v.as_str()).unwrap_or("").chars().take(100).collect::<String>(),
                "bedType": room.get("bedType").and_then(|v| v.as_str()).unwrap_or("").chars().take(100).collect::<String>(),
                "window": "",
                "floor": "",
                "maxRoom": serde_json::Value::Null,
                "rates": [{ "name": "页面当前价", "price": price, "quota": serde_json::Value::Null }],
            }));
        }
    }
    if out.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::Value::Array(out)
    }
}

fn new_outbox_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{}-{}", now_millis(), nanos)
}

// 云端 API 地址校验：仅允许 https://，或与内置固定云端地址同源（过渡期 http+IP）。
// 这样即便前端传错，也不会把 token/采集数据发到任意第三方地址。
fn is_allowed_api_base(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.len() > 300 || trimmed.contains(char::is_whitespace) {
        return false;
    }
    if trimmed.starts_with("https://") {
        return true;
    }
    // http 仅允许与固定云端地址“同源前缀”（含 base 后的 /api/... 路径），其余 http 一律拒绝。
    if trimmed.starts_with("http://") {
        let fixed = cloud_api_base();
        let fixed = fixed.trim_end_matches('/');
        let check = format!("{fixed}/");
        return trimmed == fixed || trimmed.starts_with(&check);
    }
    false
}

fn open_conn(path: &std::path::Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|error| error.to_string())?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    Ok(conn)
}

fn init_local_db(path: &std::path::Path) -> Result<(), String> {
    let conn = open_conn(path)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS outbox (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            last_attempt_at INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
        CREATE TABLE IF NOT EXISTS http_cache (
            cache_key TEXT PRIMARY KEY,
            body TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );",
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn save_upload_settings(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    settings: UploadSettings,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let base = settings.api_base.trim_end_matches('/');
    // [临时放行] 测试期允许 http://<固定公网IP>:端口；正式上线后应改回仅 HTTPS
    if !is_allowed_api_base(base) {
        return Err("云端地址必须以 http:// 或 https:// 开头".to_string());
    }
    if settings.token.is_empty() {
        return Err("请先登录 HotelRadar".to_string());
    }
    let user_id = sanitize_user_id(settings.user_id.as_deref().unwrap_or(""))
        .ok_or_else(|| "缺少有效的用户标识，请重新登录 HotelRadar".to_string())?;
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    let mut normalized = settings.clone();
    normalized.user_id = Some(user_id.clone());
    // 账号切换/变更：销毁旧的携程窗口，避免下次打开复用上一个账号的 profile（登录态串号）。
    let prev_user = read_upload_settings(&app)
        .and_then(|s| s.user_id)
        .and_then(|u| sanitize_user_id(&u));
    if prev_user.as_deref() != Some(user_id.as_str()) {
        logging::info(&format!(
            "[ctrip] 账号变化 {:?} -> {}，销毁旧携程窗口",
            prev_user, user_id
        ));
        destroy_ctrip_window(&app);
    }
    // 云端登录 token 属敏感凭证，落盘前加密
    normalized.token = crypto::encrypt_text(&settings.token)?;
    // 首次把旧版全局携程目录交给当前用户，避免历史登录态丢失
    migrate_profile_dir(
        &path.join("ctrip-browser-profile"),
        &path.join("ctrip-profile").join(&user_id),
    )?;
    std::fs::write(
        path.join("upload-settings.json"),
        serde_json::to_vec(&normalized).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
}

#[derive(serde::Deserialize, serde::Serialize, Clone)]
struct UploadSettings {
    #[serde(rename = "apiBase")]
    api_base: String,
    token: String,
    // 归属的 HotelRadar 用户；老配置没有该字段时为 None
    #[serde(rename = "userId", default, skip_serializing_if = "Option::is_none")]
    user_id: Option<String>,
}

fn read_upload_settings(app: &tauri::AppHandle) -> Option<UploadSettings> {
    let path = app.path().app_local_data_dir().ok()?;
    let raw = std::fs::read_to_string(path.join("upload-settings.json")).ok()?;
    let mut settings: UploadSettings = serde_json::from_str(&raw).ok()?;
    // token 存的是密文（历史数据可能是明文，decrypt_text 会自动兼容）
    settings.token = crypto::decrypt_text(&settings.token).ok()?;
    // 历史配置是明文 token 时，顺手升级为密文（失败不影响本次使用）
    if !raw.contains(crypto::ENC_PREFIX) && !settings.token.is_empty() {
        if let Ok(encrypted) = crypto::encrypt_text(&settings.token) {
            let mut upgraded = settings.clone();
            upgraded.token = encrypted;
            if let Ok(json) = serde_json::to_vec(&upgraded) {
                let _ = std::fs::write(path.join("upload-settings.json"), json);
            }
        }
    }
    Some(settings)
}

// 退出登录：清空 Rust 侧 token（保留 apiBase/userId），避免后台仍用旧 token 同步。
#[tauri::command]
fn clear_upload_settings_token(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let file = path.join("upload-settings.json");
    if let Ok(raw) = std::fs::read_to_string(&file) {
        if let Ok(mut settings) = serde_json::from_str::<UploadSettings>(&raw) {
            settings.token = String::new();
            if let Ok(json) = serde_json::to_vec(&settings) {
                let _ = std::fs::write(&file, json);
            }
        }
    }
    Ok(())
}

// 携程登录态按用户隔离：每个 userId 一个 WebView2 数据目录，互不共用。
// 目录永不删除，用户换回自己的账号时携程登录态原样还在。
fn ctrip_profile_root(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("ctrip-profile");
    std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    Ok(root)
}

// userId 会直接作为目录名，必须挡掉路径穿越和非预期字符
fn sanitize_user_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn ctrip_profile_dir(app: &tauri::AppHandle, user_id: &str) -> Result<std::path::PathBuf, String> {
    let dir = ctrip_profile_root(app)?.join(user_id);
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

fn current_user_id(app: &tauri::AppHandle) -> Option<String> {
    read_upload_settings(app)
        .and_then(|settings| settings.user_id)
        .and_then(|value| sanitize_user_id(&value))
}

fn set_ctrip_task(app: &tauri::AppHandle, task: CtripTask) {
    if let Some(st) = app.try_state::<CollectorState>() {
        if let Ok(mut current) = st.ctrip_task.lock() {
            *current = Some(task.clone());
        }
    }
    if let Some(window) = app.get_webview_window("ctrip-browser") {
        if let Ok(json) = serde_json::to_string(&task) {
            let _ = window.eval(&format!(
                "window.__hrTask={json};window.dispatchEvent(new Event('hr-task-changed'));"
            ));
        }
    }
}

fn report_ctrip_session_status(app: &tauri::AppHandle, status: &str) {
    let Some(settings) = read_upload_settings(app) else {
        return;
    };
    if settings.token.trim().is_empty() {
        return;
    }
    let base = cloud_api_base();
    let token = settings.token;
    let status = status.to_string();
    std::thread::spawn(move || {
        let Ok(client) = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
        else {
            return;
        };
        let body = serde_json::json!({
            "status": status,
            "checkedAt": now_millis(),
        });
        let _ = client
            .post(format!("{base}/api/desktop/ctrip/session/status"))
            .bearer_auth(token)
            .json(&body)
            .send();
    });
}

fn webkit_micros_to_millis(value: i64) -> i64 {
    if value <= 0 {
        return 0;
    }
    (value / 1_000_000 - 11_644_473_600) * 1000
}

// Read a copy of the WebView2 cookie database so diagnostics never block the browser.
fn ctrip_cookie_status(profile_dir: &std::path::Path) -> serde_json::Value {
    let db = profile_dir
        .join("EBWebView")
        .join("Default")
        .join("Network")
        .join("Cookies");
    if !db.is_file() {
        return serde_json::json!({ "hasCticket": false, "reason": "no_cookie_db" });
    }
    let tmp_dir = std::env::temp_dir().join(format!(
        "hr-ctrip-cookies-{}-{}",
        std::process::id(),
        now_millis()
    ));
    if std::fs::create_dir_all(&tmp_dir).is_err() {
        return serde_json::json!({ "hasCticket": false, "reason": "temp_dir_failed" });
    }
    let mut copied = false;
    for suffix in ["", "-wal", "-shm"] {
        let source = std::path::PathBuf::from(format!("{}{suffix}", db.display()));
        if source.is_file() {
            let target = tmp_dir.join(format!("Cookies{suffix}"));
            copied |= std::fs::copy(&source, target).is_ok();
        }
    }
    if !copied {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return serde_json::json!({ "hasCticket": false, "reason": "copy_failed" });
    }
    let tmp_db = tmp_dir.join("Cookies");
    let result = (|| -> Result<serde_json::Value, rusqlite::Error> {
        let conn = Connection::open(&tmp_db)?;
        let cookie_expiry = |name: &str| -> Result<Option<i64>, rusqlite::Error> {
            conn.query_row(
                "select cast(expires_utc as integer) from cookies \
                 where host_key like '%ctrip.com' and name = ?1 \
                 order by expires_utc desc limit 1",
                params![name],
                |row| row.get(0),
            )
            .optional()
        };
        let cticket = cookie_expiry("cticket")?;
        let login_uid = cookie_expiry("login_uid")?;
        let now = now_millis();
        let valid = |expiry: Option<i64>| {
            expiry
                .map(|value| value == 0 || webkit_micros_to_millis(value) > now)
                .unwrap_or(false)
        };
        Ok(serde_json::json!({
            "hasCticket": valid(cticket),
            "hasLoginUid": valid(login_uid),
            "cticketExpiresAt": cticket.map(webkit_micros_to_millis).unwrap_or(0),
        }))
    })();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    result.unwrap_or_else(|_| serde_json::json!({ "hasCticket": false, "reason": "query_failed" }))
}

// 销毁携程窗口并清空其 userId 绑定（切账号 / profile 变更时用）。
fn destroy_ctrip_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("ctrip-browser") {
        let _ = win.close();
    }
    if let Some(st) = app.try_state::<CollectorState>() {
        if let Ok(mut u) = st.ctrip_window_user.lock() {
            *u = None;
        }
        if let Ok(mut state) = st.ctrip_state.lock() {
            *state = None;
        }
        if let Ok(mut previous) = st.last_logged_in.lock() {
            *previous = None;
        }
        if let Ok(mut probe) = st.login_probe.lock() {
            *probe = None;
        }
        if let Ok(mut paused) = st.login_paused_until.lock() {
            *paused = None;
        }
        if let Ok(mut task) = st.ctrip_task.lock() {
            *task = None;
        }
        if let Ok(mut page_login) = st.page_login.lock() {
            *page_login = None;
        }
    }
}

// 确保“当前携程窗口”属于指定 userId 的 profile；若窗口绑定的是别的账号（切号）或
// 绑定未知但磁盘 profile 目录是别的账号的，则销毁旧窗口，返回 true 表示已销毁、需要重建。
fn ensure_ctrip_window_owner(app: &tauri::AppHandle, user_id: &str) -> bool {
    let win_exists = app.get_webview_window("ctrip-browser").is_some();
    if !win_exists {
        if let Some(st) = app.try_state::<CollectorState>() {
            if let Ok(mut u) = st.ctrip_window_user.lock() {
                *u = None;
            }
        }
        return false;
    }
    let bound = app
        .try_state::<CollectorState>()
        .and_then(|s| s.ctrip_window_user.lock().ok().map(|v| v.clone()))
        .unwrap_or(None);
    let mismatch = match bound {
        Some(ref b) => b != user_id,
        // 绑定未知（例如老版本/热重启）：无条件重建，保证一定用当前账号的正确 profile
        None => true,
    };
    if mismatch {
        logging::warn(&format!(
            "[ctrip] 携程窗口绑定的账号({:?})与当前账号({})不一致，销毁重建以使用正确的 profile",
            bound, user_id
        ));
        destroy_ctrip_window(app);
        true
    } else {
        false
    }
}

// 一次性迁移的实际逻辑（与 Tauri 解耦，便于测试）：
// 把旧版全局目录归给指定用户，让既有携程登录态不因改成按用户隔离而丢失。
fn migrate_profile_dir(legacy: &std::path::Path, target: &std::path::Path) -> Result<(), String> {
    if !legacy.is_dir() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    // 目标已有内容说明迁移过了或该用户已在用，不再动
    if std::fs::read_dir(target)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
    {
        return Ok(());
    }
    // 目标可能是空目录（ctrip_profile_dir 建出来的），rename 需要它不存在
    if target.is_dir() {
        let _ = std::fs::remove_dir(target);
    }
    std::fs::rename(legacy, target).map_err(|error| error.to_string())
}

#[tauri::command]
async fn desktop_api_request(
    caller: tauri::WebviewWindow,
    url: String,
    method: String,
    token: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    // [临时放行] 测试期允许 http://<固定公网IP>:端口；正式上线后应改回仅 HTTPS
    if !is_allowed_api_base(&url) {
        return Err("API 地址必须以 http:// 或 https:// 开头".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| error.to_string())?;
    let request = client
        .request(
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| "请求方法无效")?,
            url,
        )
        .bearer_auth(token);
    let request = if let Some(body) = body {
        request.json(&body)
    } else {
        request
    };
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    let data: serde_json::Value = response.json().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        let message = data
            .get("error")
            .and_then(|value| value.as_str())
            .unwrap_or("请求失败")
            .to_string();
        // 带上 HTTP 状态码，前端据此识别 401 并自动跳登录
        return Err(format!("HTTPSTATUS:{}:{}", status.as_u16(), message));
    }
    Ok(data)
}

#[derive(serde::Deserialize)]
struct CollectionPayload {
    #[serde(rename = "hotelId")]
    hotel_id: String,
    #[serde(rename = "hotelName")]
    hotel_name: String,
    #[serde(rename = "detailUrl")]
    detail_url: String,
    #[serde(rename = "checkIn")]
    check_in: String,
    #[serde(rename = "checkOut")]
    check_out: String,
    #[serde(rename = "scrapedAt")]
    scraped_at: String,
    #[serde(rename = "roomList")]
    room_list: serde_json::Value,
    rooms: Option<serde_json::Value>,
}

#[tauri::command]
async fn open_ctrip_browser(app: tauri::AppHandle, task: Option<CtripTask>) -> Result<(), String> {
    set_ctrip_task(&app, normalize_ctrip_task(task));
    // 先取当前账号；若已有窗口但属于别的账号/绑定未知，则销毁，强制用当前账号 profile 重建。
    let cur_uid = current_user_id(&app);
    let destroyed = match cur_uid.as_deref() {
        Some(uid) => ensure_ctrip_window_owner(&app, uid),
        None => false,
    };
    if destroyed {
        let app2 = app.clone();
        let gone = tauri::async_runtime::spawn_blocking(move || {
            let start = std::time::Instant::now();
            while app2.get_webview_window("ctrip-browser").is_some() {
                if start.elapsed() > Duration::from_secs(3) {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            true
        })
        .await
        .unwrap_or(false);
        if !gone {
            return Err("携程窗口正在切换账号，请稍后重试".to_string());
        }
    }
    if cur_uid.is_none() {
        return Err("请先登录 HotelRadar 后再打开携程浏览器".to_string());
    }
    if let Some(st) = app.try_state::<CollectorState>() {
        if let Ok(mut paused) = st.login_paused_until.lock() {
            *paused = None;
        }
    }
    if let Some(window) = app.get_webview_window("ctrip-browser") {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.eval("try{window.dispatchEvent(new Event('hr-reset-panel'));}catch(e){}");
        // 复用窗口时同样做一次首页“假未登录”校正（防止首次打开那一下 header 渲染成未登录）
        let _ = window.eval(
            "(function(){try{if(location.pathname!=='/')return;var t=(document.body&&document.body.innerText)||'';var head=t.slice(0,400);var looksGuest=/登录/.test(head)&&/注册/.test(head)&&!/尊敬的会员/.test(head);var isLogin=window.__NEXT_DATA__&&window.__NEXT_DATA__.props&&window.__NEXT_DATA__.props.pageProps&&window.__NEXT_DATA__.props.pageProps.isLogin;if(looksGuest&&isLogin===true&&sessionStorage.getItem('hr-hdr-fix')!=='1'){sessionStorage.setItem('hr-hdr-fix','1');location.reload();}else if(!looksGuest){sessionStorage.removeItem('hr-hdr-fix');}}catch(e){}})()",
        );
        return Ok(());
    }
    // 在同步命令里创建 WebView 会让 Windows 的 WebView2 死锁（wry#583），
    // 必须让出到后台线程再建窗口。
    tauri::async_runtime::spawn_blocking(move || {
        open_ctrip_window(&app).map_err(|error| {
            eprintln!("open ctrip error: {error}");
            error.to_string()
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

// 打开/复用携程窗口并导航到指定详情页（用于“手动添加携程酒店”后立即打开该店）。
// 仅允许 hotels.ctrip.com 的酒店详情页 URL。
#[tauri::command]
async fn open_ctrip_detail(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    url: String,
    task: Option<CtripTask>,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let parsed: tauri::Url = url.parse().map_err(|_| "酒店地址无效")?;
    let ok_host = parsed.host_str() == Some("hotels.ctrip.com");
    let ok_path = regex_is_hotel_path(parsed.path())
        || (ctrip_detail_query_path(parsed.path()) && ctrip_query_hotel_id(&parsed).is_some());
    if !ok_host || !ok_path {
        return Err(
            "仅支持携程酒店详情页地址（https://hotels.ctrip.com/hotels/<ID>.html 或 /hotels/detail?hotelId=<ID>）"
                .to_string(),
        );
    }
    set_ctrip_task(&app, normalize_ctrip_task(task));
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || ensure_ctrip_window_on(&app2, &url).map(|_| ()))
        .await
        .map_err(|e| e.to_string())?
}

// 简易路径判断：/hotels/<数字>.html 或 /hotel/<数字>.html
fn regex_is_hotel_path(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    let rest = if let Some(r) = p.strip_prefix("/hotels/") {
        r
    } else if let Some(r) = p.strip_prefix("/hotel/") {
        r
    } else {
        return false;
    };
    let id = rest.strip_suffix(".html").unwrap_or(rest);
    (!id.is_empty() && id.chars().all(|c| c.is_ascii_digit())) || ctrip_seo_hotel_id(path).is_some()
}

// 注意：设置 additional_browser_args 会“覆盖” wry 默认参数（wry 默认仅
//   --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection）。
// 历史版本曾追加 --disable-quic/Http3/DnsOverHttps 等激进项以“加速首屏”，
// 但在新版 WebView2 上会导致携程详情页白屏（同一 URL 在独立 Edge 正常）。
// 这里只保留 wry 默认项，保证页面正常渲染；如后续确有加速需求，应逐项回归验证。
const CTRIP_WEBVIEW_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

fn enqueue_outbox(
    path: &std::path::Path,
    kind: &str,
    body: &serde_json::Value,
) -> Result<String, String> {
    let conn = open_conn(path)?;
    let id = new_outbox_id();
    // 采集结果含酒店价格等业务数据，落盘前加密（DPAPI，绑定当前 Windows 账户）
    let payload = crypto::encrypt_text(&body.to_string())?;
    conn.execute(
        "INSERT INTO outbox (id, kind, payload, status, attempts, created_at) VALUES (?1, ?2, ?3, 'pending', 0, ?4)",
        params![id, kind, payload, now_millis()],
    ).map_err(|error| error.to_string())?;
    Ok(id)
}

enum PostOutcome {
    Synced,
    Permanent(String),
    Retryable(String),
}

// 读取 outbox payload：新数据是密文，老数据可能是明文，统一经 decrypt_text 处理
fn read_outbox_payload(stored: &str) -> Result<serde_json::Value, String> {
    let plain = crypto::decrypt_text(stored)?;
    serde_json::from_str(&plain).map_err(|error| format!("payload 解析失败: {error}"))
}

fn post_collect_item(base: &str, token: &str, body: &serde_json::Value) -> PostOutcome {
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(40))
        .build()
    {
        Ok(client) => client,
        Err(error) => return PostOutcome::Retryable(format!("客户端初始化失败: {error}")),
    };
    match client
        .post(format!("{base}/api/desktop/ctrip/collect"))
        .bearer_auth(token)
        .json(body)
        .send()
    {
        Ok(response) => {
            let status = response.status();
            let value: serde_json::Value =
                response.json().unwrap_or_else(|_| serde_json::json!({}));
            if status.is_success() {
                PostOutcome::Synced
            } else {
                let message = value
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("上传失败")
                    .to_string();
                let code = status.as_u16();
                // 409 = 业务性拒绝（HOTEL_NOT_MONITORED / CTRIP_LOGIN_WALL）：重试不会自愈，按永久失败处理，
                // 让用户看到明确原因（如“需登录携程”），而不是无限重试。
                if code == 400 || code == 404 || code == 422 || code == 409 {
                    PostOutcome::Permanent(message)
                } else {
                    PostOutcome::Retryable(message)
                }
            }
        }
        Err(error) => PostOutcome::Retryable(format!("网络错误: {error}")),
    }
}

#[derive(serde::Serialize, Default)]
struct SyncSummary {
    synced: usize,
    failed: usize,
    pending: usize,
    errors: Vec<String>,
}

const MAX_OUTBOX_ATTEMPTS: i64 = 15;

fn sync_outbox_core(
    db_path: &std::path::Path,
    settings: &UploadSettings,
) -> Result<SyncSummary, String> {
    let base = settings.api_base.trim_end_matches('/').to_string();
    let conn = open_conn(db_path)?;
    let items: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT id, payload FROM outbox WHERE status = 'pending' AND attempts < ?1 ORDER BY created_at ASC LIMIT 30").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![MAX_OUTBOX_ATTEMPTS], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok()).collect()
    };
    let mut summary = SyncSummary::default();
    for (id, payload) in items {
        let body: serde_json::Value = match read_outbox_payload(&payload) {
            Ok(value) => value,
            Err(error) => {
                conn.execute("UPDATE outbox SET status='failed', last_error=?1, last_attempt_at=?2 WHERE id=?3", params![error, now_millis(), id]).ok();
                summary.failed += 1;
                continue;
            }
        };
        match post_collect_item(&base, &settings.token, &body) {
            PostOutcome::Synced => {
                logging::info(&format!("采集同步成功 id={id}"));
                conn.execute("UPDATE outbox SET status='synced', last_error=NULL, attempts=attempts+1, last_attempt_at=?1 WHERE id=?2", params![now_millis(), id]).ok();
                summary.synced += 1;
            }
            PostOutcome::Permanent(message) => {
                logging::warn(&format!("采集上传被永久拒绝 id={id}: {message}"));
                conn.execute("UPDATE outbox SET status='failed', last_error=?1, attempts=attempts+1, last_attempt_at=?2 WHERE id=?3", params![message, now_millis(), id]).ok();
                summary.failed += 1;
                summary.errors.push(message);
            }
            PostOutcome::Retryable(message) => {
                logging::warn(&format!("采集上传暂时失败(将重试) id={id}: {message}"));
                conn.execute("UPDATE outbox SET status='pending', last_error=?1, attempts=attempts+1, last_attempt_at=?2 WHERE id=?3", params![message, now_millis(), id]).ok();
                summary.pending += 1;
                summary.errors.push(message);
            }
        }
    }
    Ok(summary)
}

fn outbox_item_status(db_path: &std::path::Path, id: &str) -> (String, Option<String>) {
    if let Ok(conn) = open_conn(db_path) {
        if let Ok(mut stmt) = conn.prepare("SELECT status, last_error FROM outbox WHERE id = ?1") {
            if let Ok(mut rows) = stmt.query_map(params![id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                if let Some(Ok((status, error))) = rows.next() {
                    return (status, error);
                }
            }
        }
    }
    ("pending".to_string(), None)
}

#[tauri::command]
async fn collect_ctrip_current_hotel(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    payload: CollectionPayload,
) -> Result<serde_json::Value, String> {
    if caller.label() != "ctrip-browser" {
        return Err("请在携程浏览器中采集".to_string());
    }
    let window = app
        .get_webview_window("ctrip-browser")
        .ok_or_else(|| "请先打开携程酒店详情页".to_string())?;
    let current_url = window.url().map_err(|error| error.to_string())?;
    if current_url.as_str() != payload.detail_url {
        return Err("酒店页面已变化，请重新打开后采集".to_string());
    }
    if payload.hotel_id.is_empty() || payload.hotel_name.is_empty() {
        return Err("无法识别当前酒店".to_string());
    }
    // 详情页校验同时支持旧版 /hotels/{id}.html 与新版 /hotels/detail?hotelId={id}，
    // 并要求从 URL 解析出的酒店 ID 与本次采集载荷一致，防止串店。
    if !ctrip_url_matches_hotel(&current_url, &payload.hotel_id) {
        return Err("请先打开携程酒店详情页".to_string());
    }
    let payload_detail: tauri::Url = payload.detail_url.parse().map_err(|_| "酒店地址无效")?;
    if current_url.scheme() != payload_detail.scheme()
        || current_url.host_str() != payload_detail.host_str()
        || current_url.path() != payload_detail.path()
        || current_url.query() != payload_detail.query()
    {
        return Err("酒店页面已变化，请重新打开后采集".to_string());
    }
    if payload.room_list.is_null()
        && payload
            .rooms
            .as_ref()
            .and_then(|value| value.as_array())
            .is_none_or(|rooms| rooms.is_empty())
    {
        logging::warn(&format!(
            "采集中止: 未取得房价数据 hotelId={}",
            payload.hotel_id
        ));
        return Err("当前页面未取得可验证的房价数据".to_string());
    }
    logging::info(&format!(
        "开始采集 hotelId={} hotelName={}",
        payload.hotel_id, payload.hotel_name
    ));
    if let Some(state) = app.try_state::<CollectorState>() {
        *state.last_url.lock().map_err(|_| "采集状态不可用")? = current_url.to_string();
    }
    let settings = read_upload_settings(&app)
        .ok_or_else(|| "请先在本地采集中心保存云端地址并登录 HotelRadar".to_string())?;
    let db = app.state::<LocalDb>();
    let db_path = db.path.clone();
    let nonce = now_millis();
    // 后端仅接受 {roomType, area, bedType, window, floor, maxRoom:null, rates:[{name:'页面当前价', price>0, quota:null}]}；
    // 这里按此规范精简本地归一化房型；无有效价格时不发 rooms，改由后端从 roomList 解析（登录态下价格可得）。
    let upload_rooms = build_upload_rooms(&payload.rooms);
    let upload_detail_url = format!("https://hotels.ctrip.com/hotels/{}.html", payload.hotel_id);
    let body = serde_json::json!({
        "idempotencyKey": format!("{}-{}", payload.hotel_id, nonce),
        "clientInstanceId": "windows-local",
        "clientVersion": env!("CARGO_PKG_VERSION"),
        "parserVersion": "ctrip-room-list-v1",
        "hotelId": payload.hotel_id,
        "hotelName": payload.hotel_name,
        "detailUrl": upload_detail_url,
        "checkIn": payload.check_in,
        "checkOut": payload.check_out,
        "scrapedAt": payload.scraped_at,
        "roomList": payload.room_list,
        "rooms": upload_rooms,
    });
    // 先落本地 SQLite（即使离线也不丢），再尝试同步一次
    let outbox_id = enqueue_outbox(&db_path, "collect", &body)?;
    // 同步上传是阻塞 HTTP（最长 40 秒），必须离开 UI 线程，否则主窗口会卡死一分钟
    let sync_path = db_path.clone();
    let sync_settings = settings.clone();
    let _ =
        tauri::async_runtime::spawn_blocking(move || sync_outbox_core(&sync_path, &sync_settings))
            .await
            .map_err(|error| error.to_string())?;
    let (status, last_error) = outbox_item_status(&db_path, &outbox_id);
    let last_error_text = last_error.clone().unwrap_or_default();
    let (status, message) = match status.as_str() {
        "synced" => ("synced", "采集成功，已同步至 HotelRadar".to_string()),
        "failed" => (
            "failed",
            format!("采集已保存到本地，但云端未接收：{}", last_error_text),
        ),
        _ => (
            "pending",
            "已保存到本地，正在与云端同步，稍后自动重试".to_string(),
        ),
    };

    // 若本次采集对应“云端下发的调度任务”，回写 job 状态（complete/fail），并清除 pending 标记。
    // 仅当 pending 的 hotelId 与本次采集 hotelId 一致时处理，避免串任务。
    let matched_job = app
        .try_state::<CollectorState>()
        .and_then(|s| s.pending_job.lock().ok().map(|p| p.as_ref().cloned()))
        .flatten()
        .filter(|(_, hid, _)| hid == &payload.hotel_id);
    if let Some((job_id, _hid, lease_token)) = matched_job {
        let base = cloud_api_base();
        let enc_body = serde_json::json!({
            "idempotencyKey": format!("{}-{}", payload.hotel_id, nonce),
            "clientInstanceId": "windows-local",
            "clientVersion": env!("CARGO_PKG_VERSION"),
            "parserVersion": "ctrip-room-list-v1",
            "hotelId": payload.hotel_id,
            "hotelName": payload.hotel_name,
            "detailUrl": payload.detail_url,
            "checkIn": payload.check_in,
            "checkOut": payload.check_out,
            "scrapedAt": payload.scraped_at,
            "roomList": payload.room_list,
            "rooms": upload_rooms,
            "leaseToken": lease_token,
        });
        let job_token = settings.token.clone();
        // 注意：此处处于 async 命令的线程（tokio worker）；sched_http 用 reqwest::blocking，
        // 必须放到 spawn_blocking，否则会 panic（Cannot drop a runtime in a context where blocking is not allowed）。
        let job_id_c = job_id.clone();
        let lease_token_c = lease_token.clone();
        let status_c = status;
        let message_c = message.clone();
        let last_err = last_error_text.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if status_c == "synced" {
                let _ = sched_http(
                    "POST",
                    &format!("{base}/api/desktop/ctrip/jobs/{job_id_c}/complete"),
                    &job_token,
                    Some(enc_body),
                );
            } else {
                let code = if status_c == "failed" {
                    if last_err.contains("需要登录") || last_err.contains("登录墙") {
                        "CTRIP_LOGIN_WALL"
                    } else {
                        "SYNC_FAILED"
                    }
                } else {
                    "PENDING_SYNC"
                };
                let _ = sched_http(
                    "POST",
                    &format!("{base}/api/desktop/ctrip/jobs/{job_id_c}/fail"),
                    &job_token,
                    Some(serde_json::json!({
                        "errorCode": code,
                        "errorLayer": "DESKTOP",
                        "leaseToken": lease_token_c,
                        "errorMessage": message_c,
                    })),
                );
            }
        })
        .await;
        if let Some(state) = app.try_state::<CollectorState>() {
            if let Ok(mut p) = state.pending_job.lock() {
                *p = None;
            }
        }
    }

    Ok(serde_json::json!({ "status": status, "message": message, "outboxId": outbox_id }))
}

// 采集面板检测到“该店还没加入我的酒店”时，一键加入：由 ctrip-browser 窗口发起，
// 读取当前酒店 ID/名称，调用云端 POST /api/hotels/monitor（providerId=ctrip），
// 成功返回后用户可立即再点采集（此时采集就会同步成功）。幂等：已存在则视为成功。
#[tauri::command]
async fn add_ctrip_hotel_to_monitor(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    hotel_id: String,
    hotel_name: String,
    detail_url: String,
) -> Result<serde_json::Value, String> {
    if caller.label() != "ctrip-browser" {
        return Err("请在携程浏览器中操作".to_string());
    }
    let hid = hotel_id.trim();
    if hid.is_empty() || !hid.chars().all(|c| c.is_ascii_digit()) {
        return Err("无法识别当前酒店 ID".to_string());
    }
    let settings = read_upload_settings(&app)
        .ok_or_else(|| "请先在本地采集中心登录 HotelRadar".to_string())?;
    let base = settings.api_base.trim_end_matches('/').to_string();
    let url = format!("{base}/api/hotels/monitor");
    if !is_allowed_api_base(&url) {
        return Err("云端地址无效".to_string());
    }
    let name = if hotel_name.trim().is_empty() {
        format!("携程酒店 {hid}")
    } else {
        hotel_name.trim().to_string()
    };
    let body = serde_json::json!({
        "providerId": "ctrip",
        "providerHotelId": hid,
        "name": name,
        "detailUrl": detail_url,
    });
    // 注意：本函数是 async 命令，运行在 tokio worker 上，必须用异步 reqwest::Client，
    // 不能用 blocking 客户端（sched_http），否则会 panic/卡死。
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(&url)
        .bearer_auth(&settings.token)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let value: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if !status.is_success() {
        let msg = value
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("加入失败")
            .to_string();
        logging::warn(&format!(
            "一键加入我的酒店失败 hotelId={hid}: HTTP{} {msg}",
            status.as_u16()
        ));
        return Err(msg);
    }
    logging::info(&format!("一键加入我的酒店成功 hotelId={hid}"));
    Ok(
        serde_json::json!({ "ok": true, "item": value.get("item").cloned().unwrap_or(serde_json::Value::Null) }),
    )
}

#[tauri::command]
async fn add_ctrip_hotel_to_competitor(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    hotel_id: String,
    hotel_name: String,
    detail_url: String,
    main_hotel_id: String,
    city: Option<String>,
    address: Option<String>,
    lat: Option<f64>,
    lng: Option<f64>,
) -> Result<serde_json::Value, String> {
    if caller.label() != "ctrip-browser" {
        return Err("请在携程浏览器中操作".to_string());
    }
    let hid = hotel_id.trim();
    let main_id = main_hotel_id.trim();
    if hid.is_empty() || !hid.chars().all(|c| c.is_ascii_digit()) {
        return Err("无法识别当前酒店 ID".to_string());
    }
    if main_id.is_empty() || main_id.contains('/') {
        return Err("缺少竞争圈主酒店信息，请从竞争圈页重新打开".to_string());
    }
    let main_id = if main_id.starts_with("ctrip:") {
        main_id.to_string()
    } else {
        format!("ctrip:{main_id}")
    };
    let settings =
        read_upload_settings(&app).ok_or_else(|| "请先在本店登录 HotelRadar".to_string())?;
    let base = settings.api_base.trim_end_matches('/').to_string();
    let url = format!("{base}/api/hotels/monitor/{main_id}/competitors/from-ctrip");
    if !is_allowed_api_base(&url) {
        return Err("云端地址无效".to_string());
    }
    let name = if hotel_name.trim().is_empty() {
        format!("携程酒店 {hid}")
    } else {
        hotel_name.trim().to_string()
    };
    let body = serde_json::json!({
        "providerId": "ctrip",
        "providerHotelId": hid,
        "name": name,
        "detailUrl": detail_url,
        "city": city.unwrap_or_default(),
        "address": address.unwrap_or_default(),
        "lat": lat,
        "lng": lng,
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(&url)
        .bearer_auth(&settings.token)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let value: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if !status.is_success() {
        let server_message = value
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("加入竞争圈失败")
            .to_string();
        let code = status.as_u16();
        let msg = if code == 404 {
            format!(
                "云端未找到携程竞对添加接口或主酒店（HTTP 404）：{server_message}。请确认云端后端已部署新版"
            )
        } else {
            format!("{server_message}（HTTP {code}）")
        };
        logging::warn(&format!(
            "加入竞争圈失败 main={main_id} hotelId={hid}: HTTP{code} {server_message}"
        ));
        return Err(msg);
    }
    logging::info(&format!(
        "加入竞争圈成功 main={main_id} hotelId={hid} name={name}"
    ));
    Ok(serde_json::json!({
        "ok": true,
        "competitorHotels": value.get("competitorHotels").cloned().unwrap_or(serde_json::Value::Null),
        "already": value.get("already").cloned().unwrap_or(serde_json::Value::Bool(false)),
    }))
}

fn next_login_probe(
    previous: Option<(String, String, u32)>,
    user_id: &str,
    run_id: &str,
) -> (Option<(String, String, u32)>, bool) {
    match previous {
        Some((uid, last_run, streak)) if uid == user_id => {
            if last_run == run_id {
                (Some((uid, last_run, streak)), false)
            } else {
                let next = streak.saturating_add(1);
                (Some((uid, run_id.to_string(), next)), next >= 2)
            }
        }
        _ => (Some((user_id.to_string(), run_id.to_string(), 1)), false),
    }
}

#[tauri::command]
fn ctrip_report_state(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    state: serde_json::Value,
) -> Result<(), String> {
    if caller.label() != "ctrip-browser" {
        return Ok(());
    }
    if let Some(render) = state.get("render").and_then(|value| value.as_object()) {
        let flag = |key: &str| {
            render
                .get(key)
                .and_then(|value| value.as_bool())
                .unwrap_or(false)
        };
        let errors = render
            .get("scriptErrors")
            .and_then(|value| value.as_u64())
            .unwrap_or(0);
        logging::info(&format!(
            "[ctrip] render detail={} blank={} retry={} script_errors={errors} chunk_error={}",
            state["onDetail"] == true,
            flag("blank"),
            flag("retry"),
            flag("chunkError")
        ));
    }
    let Some(user_id) = current_user_id(&app) else {
        return Ok(());
    };
    if let Some(st) = app.try_state::<CollectorState>() {
        if let Ok(mut s) = st.ctrip_state.lock() {
            *s = Some(state.clone());
        }
        let logged_in = state
            .get("loggedIn")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let login_known = state
            .get("loginKnown")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let on_ctrip = state
            .get("onCtrip")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let collect_status = state
            .get("collectStatus")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let run_id = state
            .get("runId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if on_ctrip && login_known {
            if let Ok(mut page_login) = st.page_login.lock() {
                *page_login = Some(logged_in);
            }
            logging::info(&format!(
                "[ctrip] page login state={logged_in} url={}",
                state
                    .get("url")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
            ));
        }
        if collect_status != "idle" && collect_status != "collecting" {
            logging::info(&format!(
                "[ctrip] collect status={collect_status} run={run_id} login={logged_in}/{login_known} stats={} url={}",
                state
                    .get("priceStats")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
                state
                    .get("url")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
            ));
        }
        let prev = st
            .last_logged_in
            .lock()
            .ok()
            .and_then(|v| v.clone())
            .filter(|(uid, _)| uid == &user_id)
            .map(|(_, logged)| logged);

        if on_ctrip && collect_status == "need_login" {
            if login_known && logged_in {
                logging::warn(&format!(
                    "[ctrip] need_login ignored: page reports logged-in user={user_id}"
                ));
                if let Ok(mut paused) = st.login_paused_until.lock() {
                    *paused = None;
                }
            } else if !run_id.is_empty() {
                let previous = st.login_probe.lock().ok().and_then(|v| v.clone());
                let (next, confirmed) = next_login_probe(previous, &user_id, &run_id);
                if let Ok(mut probe) = st.login_probe.lock() {
                    *probe = next;
                }
                logging::warn(&format!(
                    "[ctrip] need_login run={run_id} user={user_id} confirmed={confirmed}"
                ));
                if confirmed {
                    if let Ok(mut p) = st.last_logged_in.lock() {
                        *p = Some((user_id.clone(), false));
                    }
                    persist_ctrip_login_state(&app, &user_id, false, "collect_need_login");
                    if let Ok(mut paused) = st.login_paused_until.lock() {
                        *paused = Some(now_millis() + 10 * 60 * 1000);
                    }
                    let cookie = ctrip_profile_dir(&app, &user_id)
                        .map(|dir| ctrip_cookie_status(&dir))
                        .unwrap_or_else(|_| serde_json::json!({}));
                    let has_cookie = cookie
                        .get("hasCticket")
                        .and_then(|value| value.as_bool())
                        .unwrap_or(false);
                    let cookie_reason = cookie
                        .get("reason")
                        .and_then(|value| value.as_str())
                        .unwrap_or("");
                    let message = if has_cookie {
                        "携程价格被登录门禁隐藏，但本机登录凭据仍在；请打开携程确认登录状态后重试"
                    } else if !cookie_reason.is_empty() && cookie_reason != "no_cookie_db" {
                        "暂时无法读取本机携程登录凭据；请打开携程确认登录状态后重试"
                    } else {
                        "携程登录态已失效，请重新登录携程后再采集"
                    };
                    let _ = app.emit_to(
                        "main",
                        "hotelradar-ctrip-login-expired",
                        serde_json::json!({ "message": message }),
                    );
                }
            }
        } else if on_ctrip && collect_status == "done_ok" {
            if let Ok(mut p) = st.last_logged_in.lock() {
                *p = Some((user_id.clone(), true));
            }
            if let Ok(mut probe) = st.login_probe.lock() {
                *probe = None;
            }
            if let Ok(mut paused) = st.login_paused_until.lock() {
                *paused = None;
            }
            persist_ctrip_login_state(&app, &user_id, true, "collect_done");
            if prev != Some(true) {
                let _ = app.emit_to(
                    "main",
                    "hotelradar-ctrip-login-ok",
                    serde_json::json!({ "message": "携程登录态有效" }),
                );
            }
        } else if collect_status != "collecting" && collect_status != "idle" {
            if let Ok(mut probe) = st.login_probe.lock() {
                *probe = None;
            }
        }
    }
    Ok(())
}

// 把携程登录态写入本机 login-state.json（按用户隔离；失败不影响主流程）
fn persist_ctrip_login_state(app: &tauri::AppHandle, user_id: &str, logged_in: bool, source: &str) {
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    let path = dir.join(format!("login-state-{user_id}.json"));
    let profile = ctrip_profile_dir(app, user_id)
        .ok()
        .map(|dir| dir.display().to_string());
    let body = serde_json::json!({
        "userId": user_id,
        "loggedIn": logged_in,
        "status": if logged_in { "logged_in" } else { "expired" },
        "source": source,
        "checkedAt": now_millis(),
        "profile": profile,
    });
    if let Ok(text) = serde_json::to_string_pretty(&body) {
        let _ = std::fs::write(path, text);
    }
    report_ctrip_session_status(app, if logged_in { "active" } else { "expired" });
}

// 用户已在携程窗口确认登录，但尚未用真实采集验证：只记录为 bound_unverified。
fn persist_ctrip_login_pending(app: &tauri::AppHandle, user_id: &str) {
    if user_id.is_empty() {
        return;
    }
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    let path = dir.join(format!("login-state-{user_id}.json"));
    let profile = ctrip_profile_dir(app, user_id)
        .ok()
        .map(|dir| dir.display().to_string());
    let body = serde_json::json!({
        "userId": user_id,
        "loggedIn": false,
        "status": "bound_unverified",
        "source": "manual_bind_confirm",
        "checkedAt": now_millis(),
        "profile": profile,
    });
    if let Ok(text) = serde_json::to_string_pretty(&body) {
        let _ = std::fs::write(path, text);
    }
    report_ctrip_session_status(app, "bound_unverified");
}

// 登录态判定（纯函数，便于单测）：
// - cookie 未知（携程窗口独占 Cookie 库读不到）时沿用最近验证结果，绝不降级
// - 有 cticket 且 7 天内采集成功 → active
// - 明确无 cticket → unbound
// - 曾标记失效 → expired
fn compute_login_status(
    cookie_unknown: bool,
    has_cticket: bool,
    logged_in: bool,
    fresh: bool,
    state_status: &str,
) -> &'static str {
    if cookie_unknown {
        return if logged_in && fresh {
            "active"
        } else if state_status == "expired" {
            "expired"
        } else {
            "bound_unverified"
        };
    }
    if logged_in && fresh && has_cticket {
        return "active";
    }
    if state_status == "expired" {
        return "expired";
    }
    if !has_cticket {
        return if state_status == "bound_unverified" {
            "bound_unverified"
        } else {
            "unbound"
        };
    }
    "bound_unverified"
}

#[tauri::command]
fn ctrip_login_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let user_id = current_user_id(&app).ok_or_else(|| "请先登录 HotelRadar".to_string())?;
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let state = std::fs::read_to_string(dir.join(format!("login-state-{user_id}.json")))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(serde_json::Value::Null);
    let profile = ctrip_profile_dir(&app, &user_id)?;
    let cookie = ctrip_cookie_status(&profile);
    let has_cticket = cookie
        .get("hasCticket")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let cookie_reason = cookie
        .get("reason")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let cookie_unknown = !cookie_reason.is_empty() && cookie_reason != "no_cookie_db";
    let logged_in = state
        .get("loggedIn")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let checked_at = state
        .get("checkedAt")
        .and_then(|value| value.as_i64())
        .unwrap_or(0);
    let state_status = state
        .get("status")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let fresh = checked_at > 0 && now_millis() - checked_at < 7 * 86400000;
    // 携程窗口打开时 Cookie 库被 WebView2 独占，读取会失败；此时沿用最近一次
    // 已验证的登录态，绝不因为“读不到”而降级成未绑定/失效。
    let status = compute_login_status(cookie_unknown, has_cticket, logged_in, fresh, state_status);
    if !cookie_unknown {
        report_ctrip_session_status(&app, status);
    }
    logging::info(&format!(
        "[ctrip] login-status user={user_id} status={status} state={state} cookie={cookie}"
    ));
    Ok(serde_json::json!({
        "userId": user_id,
        "status": status,
        "state": state,
        "cookie": cookie,
    }))
}

#[tauri::command]
fn finish_ctrip_task(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    message: String,
) -> Result<(), String> {
    if caller.label() != "ctrip-browser" {
        return Err("请在携程浏览器中操作".to_string());
    }
    let task = app
        .try_state::<CollectorState>()
        .and_then(|state| state.ctrip_task.lock().ok().and_then(|value| value.clone()))
        .unwrap_or_else(default_ctrip_task);
    let text = if message.trim().is_empty() {
        "携程任务已完成".to_string()
    } else {
        message
    };
    logging::info(&format!(
        "[ctrip] task done mode={} main={} message={text}",
        task.mode, task.main_hotel_id
    ));
    // bind 是用户在携程窗口完成登录后的明确确认。页面 SSR 在部分新版路由中不提供
    // isLogin，因此不能要求页面必须能读到该字段；后续实际采集仍会校验真实价格门禁。
    if task.mode == "bind" {
        if let Some(user_id) = current_user_id(&app) {
            persist_ctrip_login_pending(&app, &user_id);
        }
    }
    let _ = app.emit_to(
        "main",
        "hotelradar-ctrip-task-done",
        serde_json::json!({
            "mode": task.mode,
            "mainHotelId": task.main_hotel_id,
            "mainHotelName": task.main_hotel_name,
            "returnRoute": task.return_route,
            "message": text,
        }),
    );
    if let Some(window) = app.get_webview_window("ctrip-browser") {
        let _ = window.close();
    }
    Ok(())
}

#[tauri::command]
fn finish_ctrip_collection(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    message: String,
) -> Result<(), String> {
    if caller.label() != "ctrip-browser" {
        return Err("请在携程浏览器中操作".to_string());
    }
    let msg = if message.trim().is_empty() {
        "采集成功，已同步至 HotelRadar".to_string()
    } else {
        message
    };
    // 是否是后台自动采集（调度器驱动）：是则静默收尾——只通知数据已到、关闭隐藏窗口，
    // 绝不弹出/聚焦主窗口去打扰用户。
    let is_auto = app
        .try_state::<CollectorState>()
        .and_then(|s| s.auto_collect.lock().ok().map(|v| *v))
        .unwrap_or(false);
    if is_auto {
        let _ = app.emit_to(
            "main",
            "hotelradar-collected",
            serde_json::json!({ "status": "synced", "message": msg, "auto": true }),
        );
        if let Some(state) = app.try_state::<CollectorState>() {
            if let Ok(mut a) = state.auto_collect.lock() {
                *a = false;
            }
        }
        if let Some(win) = app.get_webview_window("ctrip-browser") {
            let _ = win.close();
        }
        return Ok(());
    }
    let _ = app.emit_to(
        "main",
        "hotelradar-collected",
        serde_json::json!({ "status": "synced", "message": msg }),
    );
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    // 采集结束后真正关闭携程窗口，避免半死窗口被复用导致白屏
    if let Some(win) = app.get_webview_window("ctrip-browser") {
        let _ = win.close();
    }
    Ok(())
}

#[tauri::command]
fn outbox_sync(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let settings =
        read_upload_settings(&app).ok_or_else(|| "请先登录并保存云端地址".to_string())?;
    let db = app.state::<LocalDb>();
    let summary = sync_outbox_core(&db.path, &settings)?;
    Ok(serde_json::to_value(summary).map_err(|error| error.to_string())?)
}

#[tauri::command]
fn outbox_stats(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    let count = |sql: &str| -> i64 {
        conn.query_row(sql, [], |row| row.get::<_, i64>(0))
            .unwrap_or(0)
    };
    let pending = count("SELECT COUNT(*) FROM outbox WHERE status = 'pending'");
    let failed = count("SELECT COUNT(*) FROM outbox WHERE status = 'failed'");
    let synced = count("SELECT COUNT(*) FROM outbox WHERE status = 'synced'");
    Ok(serde_json::json!({ "pending": pending, "failed": failed, "synced": synced }))
}

#[tauri::command]
fn local_store_set(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    key: String,
    body: serde_json::Value,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    if key.len() > 200 {
        return Err("缓存键过长".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    conn.execute(
        "INSERT INTO http_cache (cache_key, body, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(cache_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
        params![key, body.to_string(), now_millis()],
    ).map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn local_store_get(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    key: String,
) -> Result<Option<serde_json::Value>, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    let mut stmt = conn
        .prepare("SELECT body FROM http_cache WHERE cache_key = ?1")
        .map_err(|error| error.to_string())?;
    let mut rows = stmt
        .query(params![key])
        .map_err(|error| error.to_string())?;
    if let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let body: String = row.get(0).map_err(|error| error.to_string())?;
        let value: serde_json::Value =
            serde_json::from_str(&body).map_err(|error| error.to_string())?;
        return Ok(Some(value));
    }
    Ok(None)
}

fn summarize_payload(payload: &serde_json::Value) -> (usize, Option<i64>) {
    let mut room_count = 0usize;
    let mut min_price: Option<i64> = None;
    if let Some(rooms) = payload.get("rooms").and_then(|value| value.as_array()) {
        room_count = rooms.len();
        for room in rooms {
            if let Some(rates) = room.get("rates").and_then(|value| value.as_array()) {
                for rate in rates {
                    if let Some(price) = rate.get("price").and_then(|p| p.as_i64()) {
                        if price > 0 {
                            min_price = Some(min_price.map_or(price, |m| m.min(price)));
                        }
                    }
                }
            }
        }
    }
    if room_count == 0 {
        let room_list = payload.get("roomList");
        let data = room_list.and_then(|v| v.get("data")).or(room_list);
        if let Some(data) = data {
            if let Some(sale) = data.get("saleRoomMap").and_then(|v| v.as_object()) {
                room_count = sale.len();
                for sale_item in sale.values() {
                    if let Some(price) = sale_item
                        .get("priceInfo")
                        .and_then(|p| p.get("price"))
                        .and_then(|p| p.as_i64())
                    {
                        if price > 0 {
                            min_price = Some(min_price.map_or(price, |m| m.min(price)));
                        }
                    }
                }
            }
        }
    }
    (room_count, min_price)
}

fn rooms_summary(payload: &serde_json::Value) -> serde_json::Value {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let push_room = |out: &mut Vec<serde_json::Value>,
                     room_type: String,
                     area: String,
                     bed: String,
                     rates: &serde_json::Value| {
        let mut min: Option<i64> = None;
        let mut count = 0i64;
        if let Some(list) = rates.as_array() {
            for rate in list {
                count += 1;
                if let Some(price) = rate.get("price").and_then(|p| p.as_i64()) {
                    if price > 0 {
                        min = Some(min.map_or(price, |m| m.min(price)));
                    }
                }
            }
        }
        out.push(serde_json::json!({ "roomType": room_type, "area": area, "bedType": bed, "minPrice": min, "rateCount": count }));
    };
    if let Some(rooms) = payload.get("rooms").and_then(|v| v.as_array()) {
        for room in rooms {
            let room_type = room
                .get("roomType")
                .and_then(|v| v.as_str())
                .unwrap_or("未知房型")
                .to_string();
            let area = room
                .get("area")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let bed = room
                .get("bedType")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            push_room(
                &mut out,
                room_type,
                area,
                bed,
                room.get("rates").unwrap_or(&serde_json::Value::Null),
            );
        }
        return serde_json::Value::Array(out);
    }
    let room_list = payload.get("roomList");
    let data = room_list.and_then(|v| v.get("data")).or(room_list);
    if let Some(data) = data {
        let phys_raw = data.get("physicRoomMap");
        let phys_list: Vec<&serde_json::Value> = match phys_raw {
            Some(serde_json::Value::Object(map)) => map.values().collect(),
            Some(serde_json::Value::Array(arr)) => arr.iter().collect(),
            _ => Vec::new(),
        };
        let phys_by_id: std::collections::HashMap<String, &serde_json::Value> = phys_list
            .iter()
            .map(|p| {
                (
                    p.get("id")
                        .map(|v| v.to_string().trim_matches('"').to_string())
                        .unwrap_or_default(),
                    *p,
                )
            })
            .collect();
        if let Some(serde_json::Value::Object(sales)) = data.get("saleRoomMap") {
            for sale in sales.values() {
                let phys_id = sale
                    .get("physicalRoomId")
                    .map(|v| v.to_string().trim_matches('"').to_string())
                    .unwrap_or_default();
                let phys = phys_by_id.get(&phys_id).copied();
                let room_type = phys
                    .and_then(|p| p.get("name"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        sale.get("name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| "未知房型".to_string());
                let area = phys
                    .and_then(|p| p.get("areaInfo"))
                    .and_then(|a| a.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let bed = phys
                    .and_then(|p| p.get("bedInfo"))
                    .and_then(|b| b.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let price = sale
                    .get("priceInfo")
                    .and_then(|p| p.get("price"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let hidden = sale
                    .get("bookingStatusInfo")
                    .and_then(|b| b.get("isHidePrice"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let rates = serde_json::json!([{ "price": if hidden { 0 } else { price } }]);
                push_room(&mut out, room_type, area, bed, &rates);
            }
        }
    }
    serde_json::Value::Array(out)
}

#[tauri::command]
fn local_collections_list(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    limit: Option<i64>,
) -> Result<serde_json::Value, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    let lim = limit.unwrap_or(100).clamp(1, 500);
    let mut stmt = conn.prepare("SELECT id, status, created_at, payload FROM outbox WHERE kind = 'collect' ORDER BY created_at DESC LIMIT ?1").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![lim], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut list = Vec::new();
    for row in rows.filter_map(|r| r.ok()) {
        let (id, status, created_at, payload_raw) = row;
        let payload: serde_json::Value =
            read_outbox_payload(&payload_raw).unwrap_or(serde_json::json!({}));
        let (room_count, min_price) = summarize_payload(&payload);
        list.push(serde_json::json!({
            "id": id,
            "status": status,
            "createdAt": created_at,
            "hotelId": payload.get("hotelId").cloned().unwrap_or(serde_json::Value::Null),
            "hotelName": payload.get("hotelName").cloned().unwrap_or(serde_json::Value::Null),
            "checkIn": payload.get("checkIn").cloned().unwrap_or(serde_json::Value::Null),
            "checkOut": payload.get("checkOut").cloned().unwrap_or(serde_json::Value::Null),
            "roomCount": room_count,
            "minPrice": min_price,
        }));
    }
    Ok(serde_json::Value::Array(list))
}

#[tauri::command]
fn local_collections_get(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
    id: String,
) -> Result<serde_json::Value, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    let mut stmt = conn
        .prepare("SELECT id, status, created_at, payload FROM outbox WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        let status: String = row.get(1).map_err(|e| e.to_string())?;
        let created_at: i64 = row.get(2).map_err(|e| e.to_string())?;
        let payload_raw: String = row.get(3).map_err(|e| e.to_string())?;
        let payload: serde_json::Value = read_outbox_payload(&payload_raw)?;
        let rooms = rooms_summary(&payload);
        return Ok(
            serde_json::json!({ "id": id, "status": status, "createdAt": created_at, "rooms": rooms, "payload": payload }),
        );
    }
    Err("未找到该采集记录".to_string())
}

#[tauri::command]
fn outbox_clear_synced(app: tauri::AppHandle, caller: tauri::WebviewWindow) -> Result<i64, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    conn.execute("DELETE FROM outbox WHERE status = 'synced'", [])
        .map_err(|e| e.to_string())?;
    Ok(conn.changes() as i64)
}

#[tauri::command]
fn outbox_retry_failed(app: tauri::AppHandle, caller: tauri::WebviewWindow) -> Result<i64, String> {
    if caller.label() != "main" {
        return Err("此操作仅允许在 HotelRadar 主窗口执行".to_string());
    }
    let db = app.state::<LocalDb>();
    let conn = open_conn(&db.path)?;
    conn.execute(
        "UPDATE outbox SET status='pending', attempts=0, last_error=NULL WHERE status='failed'",
        [],
    )
    .map_err(|e| e.to_string())?;
    let changed = conn.changes() as i64;
    if let Some(settings) = read_upload_settings(&app) {
        let _ = sync_outbox_core(&db.path, &settings);
    }
    Ok(changed)
}

// 新版携程详情页路径：/hotels/detail 或 /hotel/detail（允许尾部斜杠），酒店 ID 在查询参数 hotelId 中。
fn ctrip_detail_query_path(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    p.eq_ignore_ascii_case("/hotels/detail") || p.eq_ignore_ascii_case("/hotel/detail")
}

// 从查询参数读取纯数字酒店 ID（兼容 hotelId / hotelid 大小写）。
fn ctrip_query_hotel_id(url: &tauri::Url) -> Option<String> {
    url.query_pairs()
        .find(|(key, _)| key.eq_ignore_ascii_case("hotelid"))
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty() && value.chars().all(|c| c.is_ascii_digit()))
}

// 从 URL 提取酒店详情页 ID，兼容旧版 /hotels/<ID>.html 与新版 /hotels/detail?hotelId=<ID>。
fn ctrip_detail_id(url: &tauri::Url) -> Option<String> {
    let path = url.path();
    let name = path.rsplit('/').next().unwrap_or("");
    if let Some(id) = name.strip_suffix(".html") {
        let is_detail = path.contains("/hotels/") || path.contains("/hotel/");
        if is_detail && !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
            return Some(id.to_string());
        }
    }
    if let Some(id) = ctrip_seo_hotel_id(path) {
        return Some(id);
    }
    if ctrip_detail_query_path(path) {
        return ctrip_query_hotel_id(url);
    }
    None
}

fn ctrip_seo_hotel_id(path: &str) -> Option<String> {
    let lower = path.to_ascii_lowercase();
    if !lower.starts_with("/hotels/") && !lower.starts_with("/hotel/") {
        return None;
    }
    let marker = "hotel-detail-";
    let start = lower.find(marker)? + marker.len();
    let digits: String = path[start..]
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

// 采集落库只接受 hotels.ctrip.com 的酒店详情页，且 URL 中的酒店 ID 必须与采集载荷一致。
fn ctrip_url_matches_hotel(url: &tauri::Url, hotel_id: &str) -> bool {
    url.host_str() == Some("hotels.ctrip.com") && ctrip_detail_id(url).as_deref() == Some(hotel_id)
}

// 只接管酒店详情页的新窗口请求：旧版 /hotels/{id}.html、/hotel/{id}.html，
// 以及新版 /hotels/detail?hotelId={id}（携程首页“看过的酒店”/推荐卡片走这种地址，含 m. 站点与 trip.com 国际站）。
// 支付、地图、客服等弹窗不在白名单内，直接丢弃。
fn ctrip_detail_target(url: &tauri::Url) -> Option<tauri::Url> {
    let host = url.host_str()?.to_ascii_lowercase();
    let is_ctrip = host == "ctrip.com" || host.ends_with(".ctrip.com");
    let is_trip = host == "trip.com" || host.ends_with(".trip.com");
    if !is_ctrip && !is_trip {
        return None;
    }
    ctrip_detail_id(url)?;
    Some(url.clone())
}

fn spawn_outbox_sync_loop(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let interval = env_secs("HR_OUTBOX_SYNC_SECS", 20);
        loop {
            if let Some(settings) = read_upload_settings(&app) {
                if let Some(db) = app.try_state::<LocalDb>() {
                    let _ = sync_outbox_core(&db.path, &settings);
                }
            }
            std::thread::sleep(Duration::from_secs(interval));
        }
    });
}

// ---------------------------------------------------------------------------
// 本地携程采集调度器（ctrip 作为“第四采集源”：云端入队 → 本地认领 → 采集 → 回写）
// ---------------------------------------------------------------------------

// 阻塞式 POST/GET：调度器线程专用（无 WebviewWindow caller），带 Bearer token。
fn sched_http(
    method: &str,
    url: &str,
    token: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(40))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = match method {
        "POST" => client.post(url),
        _ => client.get(url),
    };
    if !token.is_empty() {
        req = req.bearer_auth(token);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().map_err(|e| e.to_string())?;
    let status = resp.status();
    let value: serde_json::Value = resp.json().unwrap_or_else(|_| serde_json::json!({}));
    if !status.is_success() {
        return Err(format!(
            "HTTP{}: {}",
            status.as_u16(),
            value
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("request failed")
        ));
    }
    Ok(value)
}

// 确保携程窗口存在并“真正”导航到目标详情页；返回窗口句柄。
// 关键：导航是异步的，刚建窗时可能还是 about:blank；这里轮询确认 URL 到达目标，
// 未到达则重试 navigate，避免后续“窗口是空白、采集按钮不存在”白等。
fn ensure_ctrip_window_on(
    app: &tauri::AppHandle,
    detail_url: &str,
) -> Result<tauri::WebviewWindow, String> {
    let target: tauri::Url = detail_url.parse().map_err(|_| "酒店地址无效")?;
    let desired_path = target.path().to_string();
    let desired_id = ctrip_detail_id(&target);
    // 校验窗口归属：切换账号后若旧窗口属于别的账号，先销毁，确保用当前账号 profile 重建。
    if let Some(uid) = current_user_id(app) {
        if ensure_ctrip_window_owner(app, &uid) {
            let start = std::time::Instant::now();
            while app.get_webview_window("ctrip-browser").is_some() {
                if start.elapsed() > Duration::from_secs(3) {
                    return Err("携程窗口正在切换账号，请稍后重试".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    let win = if let Some(win) = app.get_webview_window("ctrip-browser") {
        win
    } else {
        open_ctrip_window(app).map_err(|e| e.to_string())?;
        app.get_webview_window("ctrip-browser")
            .ok_or("携程窗口创建失败")?
    };
    let start = SystemTime::now();
    loop {
        let cur = win.url().ok();
        let cur_path = cur
            .as_ref()
            .map(|u| u.path().to_string())
            .unwrap_or_default();
        let cur_id = cur.as_ref().and_then(ctrip_detail_id);
        // 详情页优先比较酒店 ID：同一路径切换不同 hotelId、或携程重定向到旧版地址时不误判、不重复导航。
        let at_target = match desired_id.as_deref() {
            Some(desired) => cur_id.as_deref() == Some(desired),
            None => cur_path == desired_path,
        };
        if at_target {
            return Ok(win);
        }
        // 未到达目标：重试导航
        if win.navigate(target.clone()).is_err() {
            // 忽略瞬时错误，下一轮再试
        }
        if start.elapsed().map(|d| d.as_millis() as u64).unwrap_or(0) > 25_000 {
            let cur_str = cur.as_ref().map(|u| u.to_string()).unwrap_or_default();
            return Err(format!("导航到酒店详情页超时（当前: {cur_str}）"));
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

fn trigger_ctrip_collect(win: &tauri::WebviewWindow, attempt: i64) {
    let _ = win.eval(&format!("window.__hrCtripAuto?.startAttempt?.({attempt})"));
}

fn attempt_status(state: &serde_json::Value, attempt: i64) -> Option<&str> {
    if state.get("attempt")?.as_i64()? != attempt {
        return None;
    }
    state.get("collectStatus")?.as_str()
}

// 判断携程窗口是否正被用户使用：窗口存在且可见（用户打开在浏览/登录）。
// 可见 = 正在被用户交互，自动采集必须让路，绝不导航/抢占。
fn ctrip_window_in_use(app: &tauri::AppHandle) -> bool {
    match app.get_webview_window("ctrip-browser") {
        Some(win) => win.is_visible().unwrap_or(false),
        None => false,
    }
}

fn ctrip_schedule_tick(app: &tauri::AppHandle) {
    if let Some(st) = app.try_state::<CollectorState>() {
        let paused = st
            .login_paused_until
            .lock()
            .ok()
            .and_then(|value| *value)
            .unwrap_or(0);
        if now_millis() < paused {
            logging::info("[sched] ctrip login paused; skipping claim");
            return;
        }
    }
    // 核心防抢占：用户打开的携程窗口是“可见”的（在浏览/登录）。此时后台自动采集
    // 绝不去认领/导航该窗口，避免把用户踢到登录墙或打断操作。直接跳过本轮，
    // 等用户关闭携程窗口（变为非可见/销毁）后，下一轮再用隐藏窗口后台采集。
    if ctrip_window_in_use(app) {
        logging::info("[sched] 用户正在使用携程窗口（可见），跳过本轮自动采集，避免抢占");
        return;
    }
    let Some(settings) = read_upload_settings(app) else {
        return;
    };
    if settings.token.trim().is_empty() {
        return;
    }
    let base = cloud_api_base();
    // 1) 认领一条任务
    let claimed = match sched_http(
        "POST",
        &format!("{base}/api/desktop/ctrip/jobs/claim"),
        &settings.token,
        Some(serde_json::json!({})),
    ) {
        Ok(v) => v,
        Err(e) => {
            logging::warn(&format!("[sched] claim 失败: {e}"));
            return;
        }
    };
    let job = claimed
        .get("job")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if job.is_null() {
        return; // 无到期任务
    }
    let job_id = job
        .get("jobId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let lease_token = job
        .get("leaseToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let hotel_id = job
        .get("providerHotelId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let hotel_name = job
        .get("hotelName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let detail_url = format!("https://hotels.ctrip.com/hotels/detail?hotelId={hotel_id}");
    if job_id.is_empty() || hotel_id.is_empty() || lease_token.is_empty() {
        logging::warn("[sched] 认领任务字段缺失，跳过");
        return;
    }
    logging::info(&format!(
        "[sched] 认领 ctrip 任务 job={job_id} hotelId={hotel_id}"
    ));
    set_ctrip_task(
        app,
        CtripTask {
            mode: "collect".to_string(),
            main_hotel_id: hotel_id.clone(),
            main_hotel_name: hotel_name,
            return_route: "/ctrip-local".to_string(),
        },
    );

    // 2) 自动采集始终使用“隐藏”携程窗口：绝不弹给用户、绝不抢占用户可见窗口。
    //（走到这里说明用户当前没有可见携程窗口在用）
    if app.get_webview_window("ctrip-browser").is_none() {
        if let Err(e) = open_ctrip_window_impl(app, false) {
            logging::warn(&format!("[sched] 打开携程窗口失败 job={job_id}: {e}"));
            let _ = sched_http(
                "POST",
                &format!("{base}/api/desktop/ctrip/jobs/{job_id}/fail"),
                &settings.token,
                Some(
                    serde_json::json!({ "errorCode": "OPEN_FAILED", "errorLayer": "DESKTOP", "errorMessage": e.to_string(), "leaseToken": lease_token }),
                ),
            );
            return;
        }
    }

    // 说明：不再用“页面文本”预判登录态（不可靠）。直接去详情页尝试采集：
    //   已登录 → 采到价格 → complete 成功；
    //   未登录 → 价格隐藏，采集脚本/后端判定登录墙 → 上报 CTRIP_LOGIN_WALL（并让用户去首页登录）。
    // 3) 登记 pending（由采集命令 collect_ctrip_current_hotel 成功后负责回写 complete）
    if let Some(state) = app.try_state::<CollectorState>() {
        if let Ok(mut p) = state.pending_job.lock() {
            *p = Some((job_id.clone(), hotel_id.clone(), lease_token.clone()));
        }
        // 标记本轮为后台自动采集：采集完成后静默收尾（不弹主窗口、不打扰用户）
        if let Ok(mut a) = state.auto_collect.lock() {
            *a = true;
        }
    }

    // 4) 导航到详情页并触发采集
    let nav = ensure_ctrip_window_on(app, &detail_url);
    if let Err(e) = nav {
        logging::warn(&format!("[sched] 打开/导航携程失败 job={job_id}: {e}"));
        if let Some(state) = app.try_state::<CollectorState>() {
            if let Ok(mut p) = state.pending_job.lock() {
                *p = None;
            }
            if let Ok(mut a) = state.auto_collect.lock() {
                *a = false;
            }
        }
        let _ = sched_http(
            "POST",
            &format!("{base}/api/desktop/ctrip/jobs/{job_id}/fail"),
            &settings.token,
            Some(
                serde_json::json!({ "errorCode": "OPEN_FAILED", "errorLayer": "DESKTOP", "errorMessage": e, "leaseToken": lease_token }),
            ),
        );
        return;
    }
    let win = nav.unwrap();

    // 诊断：记录携程窗口当前 URL（确认导航是否落到目标详情页）
    if let Ok(u) = win.url() {
        logging::info(&format!("[sched] 携程窗口当前 URL: {u}"));
    }

    let attempt = now_millis();
    // 轮询触发采集 + 等 pending 被消费（采集命令回写成功后会清空 pending），最多 90s。
    // 同时读取页面采集状态：need_login/failed 时立即失败（不再空等），done_ok 时等 complete 回写。
    let start = SystemTime::now();
    loop {
        let elapsed = start.elapsed().map(|d| d.as_millis() as u64).unwrap_or(0);
        if elapsed > 90_000 {
            if let Some(state) = app.try_state::<CollectorState>() {
                if let Ok(mut p) = state.pending_job.lock() {
                    *p = None;
                }
                if let Ok(mut a) = state.auto_collect.lock() {
                    *a = false;
                }
            }
            logging::warn(&format!("[sched] 采集超时 job={job_id}"));
            let _ = sched_http(
                "POST",
                &format!("{base}/api/desktop/ctrip/jobs/{job_id}/fail"),
                &settings.token,
                Some(
                    serde_json::json!({ "errorCode": "TIMEOUT", "errorLayer": "DESKTOP", "errorMessage": "本地采集超时（页面未就绪）", "leaseToken": lease_token }),
                ),
            );
            return;
        }
        // pending 被消费（清空）说明采集命令已处理（成功则已 complete，失败则自行 fail）
        let still_pending = app
            .try_state::<CollectorState>()
            .and_then(|s| s.pending_job.lock().ok().map(|p| p.is_some()))
            .unwrap_or(false);
        if !still_pending {
            logging::info(&format!("[sched] 任务已处理 job={job_id}"));
            return;
        }
        // 读取页面采集状态：need_login/failed 立即失败（早失败早提示，不空等）
        let collect_status = app
            .try_state::<CollectorState>()
            .and_then(|s| s.ctrip_state.lock().ok().map(|v| v.clone()))
            .flatten()
            .and_then(|value| attempt_status(&value, attempt).map(str::to_owned))
            .unwrap_or_default();
        // 诊断：每轮记录页面采集状态（排查“未登录不早失败”时非常有用）
        logging::info(&format!(
            "[sched] 轮询 job={job_id} collectStatus={collect_status}"
        ));
        if collect_status == "need_login" || collect_status == "failed" {
            if let Some(state) = app.try_state::<CollectorState>() {
                if let Ok(mut p) = state.pending_job.lock() {
                    *p = None;
                }
                if let Ok(mut a) = state.auto_collect.lock() {
                    *a = false;
                }
            }
            let msg = if collect_status == "need_login" {
                "携程价格需要登录：请在携程浏览器登录后重试"
            } else {
                "本地采集失败"
            };
            logging::warn(&format!(
                "[sched] 采集提前失败 job={job_id} status={collect_status}"
            ));
            let _ = sched_http(
                "POST",
                &format!("{base}/api/desktop/ctrip/jobs/{job_id}/fail"),
                &settings.token,
                Some(
                    serde_json::json!({ "errorCode": if collect_status == "need_login" { "CTRIP_LOGIN_WALL" } else { "SCRAPE_FAILED" }, "errorLayer": "DESKTOP", "errorMessage": msg, "leaseToken": lease_token }),
                ),
            );
            return;
        }
        trigger_ctrip_collect(&win, attempt);
        std::thread::sleep(Duration::from_secs(env_secs(
            "HR_CTRIP_COLLECT_WAIT_SECS",
            6,
        )));
    }
}

fn spawn_ctrip_scheduler_loop(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        // 首次延迟，避免与启动期抢资源（测试可用 HR_CTRIP_SCHED_FIRST_SECS 缩短）
        std::thread::sleep(Duration::from_secs(env_secs(
            "HR_CTRIP_SCHED_FIRST_SECS",
            15,
        )));
        // 轮询认领频率（实际采集间隔由云端套餐决定；测试可用 HR_CTRIP_SCHED_TICK_SECS 缩短）
        let tick = env_secs("HR_CTRIP_SCHED_TICK_SECS", 60);
        loop {
            // 调度暂停开关
            let paused = std::env::var("HR_CTRIP_SCHED_PAUSED").ok().as_deref() == Some("1");
            if !paused {
                ctrip_schedule_tick(&app);
            }
            std::thread::sleep(Duration::from_secs(tick));
        }
    });
}

// 用户主动打开：可见窗口，聚焦
fn open_ctrip_window(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    open_ctrip_window_impl(app, true)?;
    if let Some(win) = app.get_webview_window("ctrip-browser") {
        let _ = win.set_focus();
    }
    Ok(())
}

fn open_ctrip_window_impl(
    app: &tauri::AppHandle,
    visible: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    // 打开携程首页而不是 /user/login：登录页无论是否已登录都会显示登录表单，
    // 会让用户误以为掉登录态。首页能正确反映真实登录状态（显示“尊敬的会员”）。
    let url = "https://hotels.ctrip.com/".parse()?;
    // 携程登录态跟随软件用户：没有 userId 就不给开，避免串用别人的携程身份
    let settings = read_upload_settings(app).ok_or("请先在本地携程采集中登录 HotelRadar")?;
    let user_id = settings
        .user_id
        .as_deref()
        .and_then(sanitize_user_id)
        .ok_or("登录信息缺少用户标识，请重新登录 HotelRadar")?;
    let profile_dir = ctrip_profile_dir(app, &user_id)?;
    let app_handle = app.clone();
    logging::info(&format!(
        "打开携程窗口, userId={user_id}, profile={}",
        profile_dir.display()
    ));
    logging::info(&format!(
        "[ctrip] profile cookie status: {}",
        ctrip_cookie_status(&profile_dir)
    ));
    let task = app
        .try_state::<CollectorState>()
        .and_then(|state| state.ctrip_task.lock().ok().and_then(|value| value.clone()))
        .unwrap_or_else(default_ctrip_task);
    logging::info(&format!(
        "[ctrip] task mode={} main={}",
        task.mode, task.main_hotel_id
    ));
    let task_json = serde_json::to_string(&task).unwrap_or_else(|_| "null".to_string());
    let init_script = format!(
        "window.__hrTask={task_json};\n{}",
        include_str!("../ctrip-collector.js")
    );

    let _window =
        tauri::WebviewWindowBuilder::new(app, "ctrip-browser", tauri::WebviewUrl::External(url))
            .title("携程浏览器")
            .inner_size(1180.0, 820.0)
            .data_directory(profile_dir)
            .visible(visible)
            .additional_browser_args(CTRIP_WEBVIEW_ARGS)
            .initialization_script(&init_script)
            .on_page_load(|window, payload| {
                let page = match (payload.url().host_str(), payload.url().path()) {
                    (Some("hotels.ctrip.com"), "/") => "home",
                    (Some("passport.ctrip.com"), _) => "passport",
                    _ if ctrip_detail_target(payload.url()).is_some() => "detail",
                    _ => "other",
                };
                logging::info(&format!(
                    "[ctrip] navigation {:?} page={page} url={}",
                    payload.event(),
                    payload.url()
                ));
                let is_login = payload.url().host_str() == Some("passport.ctrip.com")
                    && payload.url().path() == "/user/login";
                let title = match payload.event() {
                    // 注意：携程常有统计/CDN 资源长时间挂起，load Finished 可能永不触发。
                    // 因此标题不依赖 load 完成：只要导航开始，非登录页就直接显示“携程浏览器”，
                    // 避免窗口长期停在“正在打开…”，让用户误以为没打开。
                    tauri::webview::PageLoadEvent::Started => {
                        if is_login {
                            "携程登录"
                        } else {
                            "携程浏览器"
                        }
                    }
                    tauri::webview::PageLoadEvent::Finished => {
                        if is_login {
                            "携程登录"
                        } else {
                            "携程浏览器"
                        }
                    }
                };
                let _ = window.set_title(title);
                // 首页头部“假未登录”校正：携程首页在 WebView2 首次加载时偶发把 header 渲染成
                // “登录/注册”（即使 cookie 有效、isLogin=true），之后不会自动纠正，用户会误以为掉登录。
                // 这里在页面加载完成后检测：首页 + 头部出现“登录/注册” + isLogin 为真 → 自动 reload 一次
                //（sessionStorage 标记防死循环，登录成功后清除）。
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    let _ = window.eval(
                        "(function(){try{\
                          if(!/^\\/?(#\\/?)?$/.test(location.hash) && location.pathname!=='/') return;\
                          var t=(document.body&&document.body.innerText)||'';\
                          var head=t.slice(0,400);\
                          var looksGuest=/登录/.test(head)&&/注册/.test(head)&&!/尊敬的会员/.test(head);\
                          var isLogin=window.__NEXT_DATA__&&window.__NEXT_DATA__.props&&window.__NEXT_DATA__.props.pageProps&&window.__NEXT_DATA__.props.pageProps.isLogin;\
                          if(looksGuest && isLogin===true && sessionStorage.getItem('hr-hdr-fix')!=='1'){\
                            sessionStorage.setItem('hr-hdr-fix','1');\
                            location.reload();\
                          } else if(!looksGuest){\
                            sessionStorage.removeItem('hr-hdr-fix');\
                          }\
                        }catch(e){}})()",
                    );
                }
            })
            .on_new_window(move |url, _features| {
                // 这个回调在导航过程中同步触发，在里面直接 navigate() 属于重入，
                // Windows 上会让 WebView2 挂住（表现为搜索要等接近一分钟），所以延后到下一轮再导航。
                // 只接管酒店详情页（携程搜索/“看过的酒店”都是通过 window.open 打开详情页），其余新窗口一律丢弃。
                let target = ctrip_detail_target(&url);
                let host = url.host_str().unwrap_or("");
                let path = url.path();
                if target.is_some() {
                    logging::info(&format!("[ctrip] new-window allow host={host} path={path}"));
                } else {
                    logging::info(&format!("[ctrip] new-window deny host={host} path={path}"));
                }
                if let Some(target) = target {
                    let app_handle = app_handle.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        std::thread::sleep(Duration::from_millis(50));
                        if let Some(window) = app_handle.get_webview_window("ctrip-browser") {
                            let _ = window.navigate(target);
                        }
                    });
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .build()?;
    // 记录本窗口绑定的账号，供后续切号/复用校验
    if let Some(st) = app.try_state::<CollectorState>() {
        if let Ok(mut u) = st.ctrip_window_user.lock() {
            *u = Some(user_id.clone());
        }
        if let Ok(mut probe) = st.login_probe.lock() {
            *probe = None;
        }
    }
    if visible {
        let _ = _window.set_focus();
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 单实例：多开会导致 SQLite 与携程 WebView2 profile 并发冲突，必须先拦住
    if !single_instance::acquire() {
        return;
    }
    tauri::Builder::default()
        .manage(CollectorState {
            last_url: Mutex::new(String::new()),
            pending_job: Mutex::new(None),
            ctrip_state: Mutex::new(None),
            auto_collect: Mutex::new(false),
            last_logged_in: Mutex::new(None),
            login_probe: Mutex::new(None),
            login_paused_until: Mutex::new(None),
            ctrip_task: Mutex::new(None),
            page_login: Mutex::new(None),
            ctrip_window_user: Mutex::new(None),
        })
        .setup(|app| {
            // 日志尽早初始化，保证 panic hook 在后续所有逻辑之前就位
            let data_dir = app.path().app_local_data_dir()?;
            logging::init(data_dir.join("logs"));
            let db_path = app.path().app_local_data_dir()?.join("hotelradar-local.db");
            init_local_db(&db_path)?;
            app.manage(LocalDb { path: db_path });
            logging::info(&format!(
                "HotelRadar 启动, version={}",
                env!("CARGO_PKG_VERSION")
            ));
            spawn_outbox_sync_loop(app.handle().clone());
            spawn_ctrip_scheduler_loop(app.handle().clone());
            Ok(())
        })
        // 携程窗口点 ✕ 不再拦截：真正关闭并销毁 WebView2。
        // 之前改成“只隐藏”是为了秒开，但窗口一旦在半死状态下被复用就会白屏，
        // 且关闭请求被吞掉会让人以为“关不掉”。重建成本只有几秒，可靠性优先。
        .invoke_handler(tauri::generate_handler![
            open_ctrip_browser,
            collect_ctrip_current_hotel,
            add_ctrip_hotel_to_monitor,
            add_ctrip_hotel_to_competitor,
            finish_ctrip_task,
            save_upload_settings,
            desktop_api_request,
            outbox_sync,
            outbox_stats,
            local_store_set,
            local_store_get,
            local_collections_list,
            local_collections_get,
            outbox_clear_synced,
            outbox_retry_failed,
            finish_ctrip_collection,
            clear_upload_settings_token,
            ctrip_report_state,
            ctrip_login_status,
            open_ctrip_detail,
            portable_update::check_portable_update,
            portable_update::install_portable_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{
        cloud_api_base, compute_login_status, ctrip_cookie_status, ctrip_detail_target,
        ctrip_url_matches_hotel, enqueue_outbox, init_local_db, is_allowed_api_base,
        migrate_profile_dir, next_login_probe, open_conn, read_outbox_payload, sanitize_user_id,
        webkit_micros_to_millis,
    };
    use rusqlite::{Connection, params};
    use std::path::{Path, PathBuf};

    #[test]
    fn scheduler_only_uses_the_current_attempt() {
        let previous = serde_json::json!({"attempt": 123, "collectStatus": "need_login"});
        let manual = serde_json::json!({"collectStatus": "failed"});
        assert_eq!(super::attempt_status(&previous, 124), None);
        assert_eq!(super::attempt_status(&manual, 124), None);
        assert_eq!(super::attempt_status(&previous, 123), Some("need_login"));
    }

    #[test]
    fn login_expiry_requires_two_distinct_collection_runs() {
        let first = next_login_probe(None, "u1", "run-1");
        assert_eq!(first.1, false);
        let duplicate = next_login_probe(first.0.clone(), "u1", "run-1");
        assert_eq!(duplicate.1, false);
        let second = next_login_probe(duplicate.0.clone(), "u1", "run-2");
        assert_eq!(second.1, true);
        let other_user = next_login_probe(second.0.clone(), "u2", "run-3");
        assert_eq!(other_user.1, false);
    }

    #[test]
    fn login_status_never_downgrades_when_cookie_unreadable() {
        // 携程窗口占用 Cookie 库：沿用已验证登录态，不降级
        assert_eq!(
            compute_login_status(true, false, true, true, "logged_in"),
            "active"
        );
        assert_eq!(
            compute_login_status(true, false, true, false, "logged_in"),
            "bound_unverified"
        );
        assert_eq!(
            compute_login_status(true, false, false, false, "expired"),
            "expired"
        );
        // Cookie 可读时按真实结果判定
        assert_eq!(
            compute_login_status(false, false, true, true, "logged_in"),
            "unbound"
        );
        assert_eq!(
            compute_login_status(false, false, false, true, "bound_unverified"),
            "bound_unverified"
        );
        assert_eq!(
            compute_login_status(false, true, true, true, "logged_in"),
            "active"
        );
        assert_eq!(
            compute_login_status(false, true, true, false, "logged_in"),
            "bound_unverified"
        );
        assert_eq!(
            compute_login_status(false, true, false, false, "expired"),
            "expired"
        );
    }

    #[test]
    fn webkit_cookie_expiry_converts_to_unix_millis() {
        let millis = webkit_micros_to_millis(13_477_253_194_237_802);
        assert_eq!(millis, 1_832_779_594_000);
        assert_eq!(webkit_micros_to_millis(0), 0);
    }

    #[test]
    fn ctrip_cookie_status_detects_persisted_cticket() {
        let root = temp_root("cookie-status");
        let network = root.join("EBWebView").join("Default").join("Network");
        std::fs::create_dir_all(&network).unwrap();
        let conn = Connection::open(network.join("Cookies")).unwrap();
        conn.execute_batch("create table cookies (host_key text, name text, expires_utc integer);")
            .unwrap();
        conn.execute(
            "insert into cookies values ('.ctrip.com', 'cticket', ?1)",
            params![13_477_253_194_237_802i64],
        )
        .unwrap();
        let status = ctrip_cookie_status(&root);
        assert_eq!(status["hasCticket"], true);
        assert_eq!(status["cticketExpiresAt"], 1_832_779_594_000i64);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hr-test-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn accepts_normal_user_ids() {
        assert_eq!(
            sanitize_user_id("local-test-user"),
            Some("local-test-user".to_string())
        );
        assert_eq!(sanitize_user_id("abc_123"), Some("abc_123".to_string()));
        assert_eq!(
            sanitize_user_id("  507f1f77bcf86cd799439011  "),
            Some("507f1f77bcf86cd799439011".to_string())
        );
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_ids() {
        for bad in [
            "", "   ", "../etc", "..", "a/b", "a\\b", "a.b", "a b", "用户", "a-b;rm",
        ] {
            assert_eq!(sanitize_user_id(bad), None, "should reject {bad:?}");
        }
    }

    #[test]
    fn rejects_overlong_ids() {
        let long = "a".repeat(65);
        assert_eq!(sanitize_user_id(&long), None);
        let ok = "a".repeat(64);
        assert_eq!(sanitize_user_id(&ok), Some(ok));
    }

    #[test]
    fn migrates_legacy_profile_into_user_dir() {
        let root = temp_root("mig");
        let legacy = root.join("ctrip-browser-profile");
        std::fs::create_dir_all(legacy.join("EBWebView")).unwrap();
        std::fs::write(legacy.join("EBWebView").join("marker"), b"cookies").unwrap();
        let target = root.join("ctrip-profile").join("local-test-user");

        migrate_profile_dir(&legacy, &target).unwrap();

        assert!(target.join("EBWebView").join("marker").exists());
        assert!(!legacy.exists(), "legacy dir should be moved away");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn migration_skips_when_target_already_has_data() {
        let root = temp_root("keep");
        let legacy = root.join("ctrip-browser-profile");
        std::fs::create_dir_all(legacy.join("EBWebView")).unwrap();
        std::fs::write(legacy.join("EBWebView").join("old"), b"old").unwrap();
        let target = root.join("ctrip-profile").join("u1");
        std::fs::create_dir_all(target.join("EBWebView")).unwrap();
        std::fs::write(target.join("EBWebView").join("new"), b"new").unwrap();

        migrate_profile_dir(&legacy, &target).unwrap();

        // 目标已有数据时不能覆盖，旧目录也应原样保留
        assert!(target.join("EBWebView").join("new").exists());
        assert!(!target.join("EBWebView").join("old").exists());
        assert!(legacy.join("EBWebView").join("old").exists());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn migration_is_noop_without_legacy_dir() {
        let root = temp_root("none");
        let legacy = root.join("ctrip-browser-profile");
        let target = root.join("ctrip-profile").join("u1");
        migrate_profile_dir(&legacy, &target).unwrap();
        assert!(
            !target.exists(),
            "should not create target when nothing to migrate"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn separate_users_get_separate_profile_dirs() {
        let root = temp_root("users");
        let a = root.join("ctrip-profile").join("user-a");
        let b = root.join("ctrip-profile").join("user-b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("cookies"), b"user-a").unwrap();

        // 另一用户目录读不到别人的数据
        assert!(Path::new(&a.join("cookies")).exists());
        assert!(!Path::new(&b.join("cookies")).exists());
        std::fs::remove_dir_all(&root).ok();
    }

    // 模拟完整的保存设置流程：校验 userId -> 迁移旧目录 -> 写配置
    fn save_flow(data_dir: &Path, raw_user_id: &str) -> Result<(), String> {
        let user_id = sanitize_user_id(raw_user_id).ok_or("bad user id")?;
        std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        migrate_profile_dir(
            &data_dir.join("ctrip-browser-profile"),
            &data_dir.join("ctrip-profile").join(&user_id),
        )?;
        let settings = serde_json::json!({
            "apiBase": "http://127.0.0.1:3000",
            "token": "t",
            "userId": user_id,
        });
        std::fs::write(data_dir.join("upload-settings.json"), settings.to_string())
            .map_err(|e| e.to_string())
    }

    #[test]
    fn save_flow_migrates_and_binds_user() {
        let root = temp_root("flow");
        let legacy = root.join("ctrip-browser-profile");
        std::fs::create_dir_all(legacy.join("EBWebView")).unwrap();
        std::fs::write(legacy.join("EBWebView").join("Cookies"), b"cticket=old").unwrap();

        save_flow(&root, "local-test-user").unwrap();

        // 配置里带上了 userId
        let saved = std::fs::read_to_string(root.join("upload-settings.json")).unwrap();
        assert!(
            saved.contains("\"userId\":\"local-test-user\""),
            "got {saved}"
        );
        // 旧携程登录态迁到了该用户名下
        assert!(
            root.join("ctrip-profile")
                .join("local-test-user")
                .join("EBWebView")
                .join("Cookies")
                .exists()
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn save_flow_rejects_unsafe_user_id() {
        let root = temp_root("bad");
        assert!(save_flow(&root, "../escape").is_err());
        assert!(save_flow(&root, "").is_err());
        assert!(
            !root.join("upload-settings.json").exists(),
            "must not write on rejection"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn switching_users_keeps_previous_profile() {
        let root = temp_root("switch");
        std::fs::create_dir_all(root.join("ctrip-browser-profile").join("EBWebView")).unwrap();
        std::fs::write(
            root.join("ctrip-browser-profile")
                .join("EBWebView")
                .join("Cookies"),
            b"a",
        )
        .unwrap();

        // 第一个用户：接收旧目录
        save_flow(&root, "user-a").unwrap();
        assert!(
            root.join("ctrip-profile")
                .join("user-a")
                .join("EBWebView")
                .join("Cookies")
                .exists()
        );

        // 切换到另一个用户：不能拿到 a 的携程态
        save_flow(&root, "user-b").unwrap();
        assert!(
            !root
                .join("ctrip-profile")
                .join("user-b")
                .join("EBWebView")
                .exists()
        );
        // 但 a 的数据必须原样保留（登出不清理）
        assert!(
            root.join("ctrip-profile")
                .join("user-a")
                .join("EBWebView")
                .join("Cookies")
                .exists()
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn outbox_payload_is_encrypted_at_rest() {
        let root = temp_root("outbox-enc");
        let db_path = root.join("test.db");
        init_local_db(&db_path).unwrap();
        let body = serde_json::json!({
            "hotelId": "88524337",
            "hotelName": "维也纳国际酒店",
            "rooms": [{ "roomType": "大床房", "rates": [{ "price": 199 }] }]
        });

        let id = enqueue_outbox(&db_path, "collect", &body).unwrap();

        // 直接读磁盘原始字符串，必须是密文，且不包含明文业务字段
        let conn = open_conn(&db_path).unwrap();
        let stored: String = conn
            .query_row(
                "SELECT payload FROM outbox WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            stored.starts_with("enc1:"),
            "落盘应为密文, 实际: {}",
            &stored[..stored.len().min(20)]
        );
        assert!(
            !stored.contains("维也纳国际酒店"),
            "明文酒店名不应出现在磁盘"
        );
        assert!(!stored.contains("88524337"), "明文酒店ID不应出现在磁盘");

        // 经读取函数应能还原出原始结构
        let back = read_outbox_payload(&stored).unwrap();
        assert_eq!(
            back.get("hotelId").and_then(|v| v.as_str()),
            Some("88524337")
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn legacy_plaintext_payload_still_readable() {
        // 升级前写入的明文 payload 必须仍能解析（向后兼容）
        let legacy = r#"{"hotelId":"123","hotelName":"老数据","rooms":[]}"#;
        let parsed = read_outbox_payload(legacy).unwrap();
        assert_eq!(parsed.get("hotelId").and_then(|v| v.as_str()), Some("123"));
    }

    #[test]
    fn api_base_https_and_fixed_cloud_allowed_others_http_rejected() {
        // https 一律放行
        assert!(is_allowed_api_base("https://api.example.com"));
        // 与内置固定云端地址同源（http+IP:端口，含后续路径）放行
        assert!(is_allowed_api_base(&cloud_api_base()));
        assert!(is_allowed_api_base(&format!(
            "{}/api/auth/register",
            cloud_api_base().trim_end_matches('/')
        )));
        // 其它 http（任意 IP/域名）一律拒绝：防止把 token/采集数据发到第三方
        assert!(!is_allowed_api_base("http://203.0.113.10:3000"));
        assert!(!is_allowed_api_base("http://127.0.0.1:3000"));
        // 非法输入应拒绝
        assert!(!is_allowed_api_base("ftp://x"));
        assert!(!is_allowed_api_base("203.0.113.10:3000"));
        assert!(!is_allowed_api_base("http://a b.com"));
        assert!(!is_allowed_api_base(""));
    }

    #[test]
    fn ctrip_new_window_allows_only_detail_pages() {
        for ok in [
            "https://hotels.ctrip.com/hotels/88524337.html?checkIn=2026-12-26&checkOut=2026-12-27",
            "https://hotels.ctrip.com/hotels/detail?hotelId=88524337&checkIn=2026-12-26&checkOut=2026-12-27&adult=2",
            "https://hotels.ctrip.com/hotels/detail/?hotelId=88524337",
            "https://hotels.ctrip.com/hotels/detail?hotelid=88524337",
            "https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel",
            "https://m.ctrip.com/hotel/88524337.html",
            "https://www.trip.com/hotels/detail?hotelId=123",
        ] {
            let url: tauri::Url = ok.parse().unwrap();
            assert!(ctrip_detail_target(&url).is_some(), "should allow {ok}");
        }
        for bad in [
            "https://hotels.ctrip.com/",
            "https://hotels.ctrip.com/hotels/list?city=21194",
            "https://hotels.ctrip.com/hotels/list?hotelId=88524337",
            "https://hotels.ctrip.com/hotels/detail",
            "https://hotels.ctrip.com/hotels/detail?hotelId=abc",
            "https://hotels.ctrip.com/hotels/detail?hotelId=",
            "https://hotels.ctrip.com/search/hotel-detail-48562599/Vienna-Hotel",
            "https://hotels.ctrip.com.evil.example/hotels/detail?hotelId=123",
            "https://example.com/hotels/detail?hotelId=123",
        ] {
            let url: tauri::Url = bad.parse().unwrap();
            assert!(ctrip_detail_target(&url).is_none(), "should deny {bad}");
        }
    }

    #[test]
    fn ctrip_detail_id_matches_old_and_new_detail_urls() {
        let old: tauri::Url = "https://hotels.ctrip.com/hotels/88524337.html"
            .parse()
            .unwrap();
        let new: tauri::Url = "https://hotels.ctrip.com/hotels/detail?hotelId=88524337"
            .parse()
            .unwrap();
        let other: tauri::Url = "https://hotels.ctrip.com/hotels/detail?hotelId=12345678"
            .parse()
            .unwrap();
        let seo: tauri::Url =
            "https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel"
                .parse()
                .unwrap();
        assert_eq!(super::ctrip_detail_id(&old).as_deref(), Some("88524337"));
        assert_eq!(super::ctrip_detail_id(&new).as_deref(), Some("88524337"));
        assert_eq!(super::ctrip_detail_id(&other).as_deref(), Some("12345678"));
        assert_eq!(super::ctrip_detail_id(&seo).as_deref(), Some("48562599"));
    }

    #[test]
    fn ctrip_collect_url_matches_hotel_id_for_old_and_new_detail_pages() {
        let old: tauri::Url = "https://hotels.ctrip.com/hotels/88524337.html?checkIn=2026-12-26"
            .parse()
            .unwrap();
        let new: tauri::Url =
            "https://hotels.ctrip.com/hotels/detail?hotelId=88524337&checkIn=2026-12-26"
                .parse()
                .unwrap();
        let other: tauri::Url = "https://hotels.ctrip.com/hotels/detail?hotelId=12345678"
            .parse()
            .unwrap();
        let mobile: tauri::Url = "https://m.ctrip.com/hotel/88524337.html".parse().unwrap();
        let list: tauri::Url = "https://hotels.ctrip.com/hotels/list?hotelId=88524337"
            .parse()
            .unwrap();
        let seo: tauri::Url =
            "https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel"
                .parse()
                .unwrap();
        assert!(ctrip_url_matches_hotel(&old, "88524337"));
        assert!(ctrip_url_matches_hotel(&new, "88524337"));
        assert!(ctrip_url_matches_hotel(&seo, "48562599"));
        assert!(!ctrip_url_matches_hotel(&seo, "88524337"));
        assert!(!ctrip_url_matches_hotel(&new, "12345678"));
        assert!(!ctrip_url_matches_hotel(&other, "88524337"));
        assert!(!ctrip_url_matches_hotel(&mobile, "88524337"));
        assert!(!ctrip_url_matches_hotel(&list, "88524337"));
    }
}
