use base64::{Engine as _, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::Deserialize;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

const RELEASES_API: &str = "https://api.github.com/repos/xyhw/hotelradar/releases/latest";
// Raw Minisign key, not Tauri's base64-encoded public-key file.
const PUBLIC_KEY: &str = "RWTJxJG0FipK7sAvfriPj0v4eCkECN96atYXgBoAVKMCU5Jhmv6P3ft0";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const EXE_ASSET: &str = "HotelRadar-portable-windows-x64.exe";
const SIGNATURE_ASSET: &str = "HotelRadar-portable-windows-x64.exe.sig";
const MAX_UPDATE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 16 * 1024;
static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    body: Option<String>,
    assets: Vec<GithubAsset>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub version: String,
    pub body: String,
    pub download_size: u64,
    pub message: String,
}

fn parse_version(value: &str) -> Result<Version, String> {
    Version::parse(value.strip_prefix(['v', 'V']).unwrap_or(value))
        .map_err(|_| "Release 版本号格式无效".to_string())
}

fn compare_versions(current: &str, remote: &str) -> bool {
    match (parse_version(current), parse_version(remote)) {
        (Ok(current), Ok(remote)) => remote.cmp_precedence(&current).is_gt(),
        _ => false,
    }
}

fn http_client(timeout: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(timeout))
        .user_agent(format!("HotelRadar/{VERSION}"))
        .build()
        .map_err(|error| error.to_string())
}

fn limited_body(mut reader: impl std::io::Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    (&mut reader)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("下载更新失败: {error}"))?;
    if bytes.is_empty() || bytes.len() as u64 > limit {
        return Err("下载文件为空或超过大小限制".to_string());
    }
    Ok(bytes)
}

fn latest_release() -> Result<Option<GithubRelease>, String> {
    let response = http_client(20)?
        .get(RELEASES_API)
        .send()
        .map_err(|error| format!("检查更新失败: {error}"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let response = response
        .error_for_status()
        .map_err(|error| format!("GitHub Releases 请求失败: {error}"))?;
    serde_json::from_slice(&limited_body(response, 2 * 1024 * 1024)?)
        .map(Some)
        .map_err(|error| format!("Release 清单解析失败: {error}"))
}

fn checked_assets(release: &GithubRelease) -> Result<(&GithubAsset, &GithubAsset), String> {
    let version = parse_version(&release.tag_name)?;
    if release.prerelease || release.draft || !version.pre.is_empty() {
        return Err("暂不自动安装草稿或预发布版本".to_string());
    }
    if !compare_versions(VERSION, &release.tag_name) {
        return Err("没有可用的新版本".to_string());
    }
    let find_asset = |name: &str, limit: u64| -> Result<&GithubAsset, String> {
        let mut matches = release.assets.iter().filter(|asset| asset.name == name);
        let asset = matches
            .next()
            .ok_or_else(|| format!("Release 缺少更新文件 {name}"))?;
        if matches.next().is_some() || asset.size == 0 || asset.size > limit {
            return Err("更新文件重复或大小不符合安全限制".to_string());
        }
        let expected = format!(
            "https://github.com/xyhw/hotelradar/releases/download/{}/{name}",
            release.tag_name
        );
        if asset.browser_download_url != expected {
            return Err("更新地址不是预期的 GitHub Release 地址".to_string());
        }
        Ok(asset)
    };
    Ok((
        find_asset(EXE_ASSET, MAX_UPDATE_BYTES)?,
        find_asset(SIGNATURE_ASSET, MAX_SIGNATURE_BYTES)?,
    ))
}

fn verify_update(bytes: &[u8], encoded_signature: &[u8], version: &str) -> Result<(), String> {
    let public_key =
        PublicKey::from_base64(PUBLIC_KEY).map_err(|error| format!("更新公钥无效: {error}"))?;
    let encoded =
        std::str::from_utf8(encoded_signature).map_err(|_| "更新签名不是 UTF-8".to_string())?;
    let raw = STANDARD
        .decode(encoded.trim())
        .map_err(|_| "更新签名 Base64 格式无效".to_string())?;
    let text = std::str::from_utf8(&raw).map_err(|_| "更新签名格式无效".to_string())?;
    let signature =
        Signature::decode(text).map_err(|error| format!("更新签名格式错误: {error}"))?;
    public_key
        .verify(bytes, &signature, false)
        .map_err(|_| "更新包签名校验失败，已拒绝安装".to_string())?;
    // Bind the signed artifact to the advertised version to prevent replay under a newer tag.
    let expected = format!("version:{version}");
    let trusted = signature.trusted_comment();
    let versions: Vec<_> = trusted
        .split_whitespace()
        .filter(|field| field.starts_with("version:"))
        .collect();
    if versions != [expected.as_str()] {
        return Err("更新签名中的版本与 Release 不一致，已拒绝安装".to_string());
    }
    Ok(())
}

fn check_update() -> Result<UpdateInfo, String> {
    let mut result = UpdateInfo {
        available: false,
        current_version: VERSION.to_string(),
        version: VERSION.to_string(),
        body: String::new(),
        download_size: 0,
        message: String::new(),
    };
    let Some(release) = latest_release()? else {
        result.message = "尚无可访问的正式版本（仓库可能尚未发布或需要公开访问）".to_string();
        return Ok(result);
    };
    let version = parse_version(&release.tag_name)?;
    if release.prerelease || release.draft || !version.pre.is_empty() {
        return Err("暂不自动安装草稿或预发布版本".to_string());
    }
    result.available = compare_versions(VERSION, &release.tag_name);
    if result.available {
        result.download_size = checked_assets(&release)?.0.size;
    }
    result.version = version.to_string();
    result.body = release.body.unwrap_or_default();
    Ok(result)
}

#[tauri::command]
pub async fn check_portable_update() -> Result<UpdateInfo, String> {
    // Blocking HTTP and signature verification must not freeze the Tauri UI thread.
    tauri::async_runtime::spawn_blocking(check_update)
        .await
        .map_err(|error| error.to_string())?
}

fn portable_dir(current: &Path) -> Result<&Path, String> {
    let dir = current
        .parent()
        .ok_or_else(|| "无法定位便携版目录".to_string())?;
    if !dir.join("hotelradar.portable").is_file() {
        return Err("未检测到便携版标记文件；请解压完整便携包后再更新".to_string());
    }
    if !current.is_file()
        || std::fs::metadata(current)
            .map_err(|error| error.to_string())?
            .permissions()
            .readonly()
    {
        return Err("便携主程序不存在或只读，请将完整便携包移至可写目录".to_string());
    }
    if current.with_extension("exe.previous").exists() {
        return Err(
            "上次更新的备份尚未清理，请检查 .previous 备份及 .update.log 日志后再试".to_string(),
        );
    }
    for entry in std::fs::read_dir(dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(".hotelradar-update-")
        {
            return Err("检测到上次中断留下的更新暂存目录；请先确认应用与更新程序均已关闭，再删除该隐藏目录后重试".to_string());
        }
    }
    Ok(dir)
}

fn prepare_update(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let current = std::env::current_exe().map_err(|error| error.to_string())?;
    let dir = portable_dir(&current)?;
    let release = latest_release()?.ok_or_else(|| "尚未发布正式版本".to_string())?;
    let (binary_asset, signature_asset) = checked_assets(&release)?;
    let client = http_client(180)?;
    let download = |asset: &GithubAsset, limit| -> Result<Vec<u8>, String> {
        let response = client
            .get(&asset.browser_download_url)
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .map_err(|error| format!("下载更新失败: {error}"))?;
        let mut response = response;
        let total = response.content_length().unwrap_or(asset.size).min(limit);
        if total != asset.size {
            return Err("下载文件大小与 Release 清单不符".to_string());
        }
        let mut bytes = Vec::with_capacity(total as usize);
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = response
                .read(&mut buffer)
                .map_err(|error| format!("下载更新失败: {error}"))?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..read]);
            if bytes.len() as u64 > limit {
                return Err("下载文件超过大小限制".to_string());
            }
            let received = bytes.len() as u64;
            if limit == MAX_UPDATE_BYTES {
                let _ = app.emit(
                    "hotelradar-update-progress",
                    serde_json::json!({
                        "phase": "downloading", "received": received, "total": total,
                    }),
                );
            }
        }
        if bytes.is_empty() || bytes.len() as u64 != asset.size {
            return Err("下载文件大小与 Release 清单不符".to_string());
        }
        Ok(bytes)
    };
    let bytes = download(binary_asset, MAX_UPDATE_BYTES)?;
    let signature = download(signature_asset, MAX_SIGNATURE_BYTES)?;
    let _ = app.emit(
        "hotelradar-update-progress",
        serde_json::json!({
            "phase": "verifying", "received": binary_asset.size, "total": binary_asset.size,
        }),
    );
    verify_update(
        &bytes,
        &signature,
        &parse_version(&release.tag_name)?.to_string(),
    )?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let work_dir = dir.join(format!(".hotelradar-update-{}-{nonce}", std::process::id()));
    std::fs::create_dir(&work_dir).map_err(|error| format!("便携目录不可写: {error}"))?;
    let staged = work_dir.join("update.exe");
    let script = work_dir.join("swap.ps1");
    let write = |path: &Path, contents: &[u8]| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|error| error.to_string())?;
        file.write_all(contents)
            .and_then(|_| file.sync_all())
            .map_err(|error| error.to_string())
    };
    if let Err(error) = write(&staged, &bytes).and_then(|_| {
        // PowerShell 5.1 needs a BOM for Unicode text.
        write(
            &script,
            format!(
                "\u{feff}{}",
                include_str!("../scripts/portable-update-swap.ps1")
            )
            .as_bytes(),
        )
    }) {
        cleanup_staging(&script, &staged);
        return Err(error);
    }
    Ok((current, staged, script))
}

fn cleanup_staging(script: &Path, staged: &Path) {
    let _ = std::fs::remove_file(script);
    let _ = std::fs::remove_file(staged);
    if let Some(dir) = script.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

#[tauri::command]
pub async fn install_portable_update(
    app: tauri::AppHandle,
    caller: tauri::WebviewWindow,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("仅允许从 HotelRadar 主窗口安装更新".to_string());
    }
    if INSTALLING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("更新已在进行，请勿重复操作".to_string());
    }
    let result = async {
        let app_for_download = app.clone();
        let (current, staged, script) =
            tauri::async_runtime::spawn_blocking(move || prepare_update(&app_for_download))
                .await
                .map_err(|error| error.to_string())??;
        let mut command = Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(&script)
            .arg("-Current")
            .arg(&current)
            .arg("-Staged")
            .arg(&staged)
            .arg("-OldProcessId")
            .arg(std::process::id().to_string());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        if let Err(error) = command.spawn() {
            cleanup_staging(&script, &staged);
            return Err(format!("启动安全替换程序失败: {error}"));
        }
        app.exit(0);
        Ok(())
    }
    .await;
    INSTALLING.store(false, Ordering::SeqCst);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_numerically() {
        assert!(compare_versions("0.1.0-alpha", "v0.2.0"));
        assert!(!compare_versions("0.2.0", "0.1.99"));
        assert!(!compare_versions("0.2.0", "0.2.0"));
        assert!(!compare_versions("0.2.0", "invalid"));
        assert!(!compare_versions("0.2.0", "0.2.0-beta.1"));
        assert!(compare_versions("0.2.0-beta.1", "0.2.0"));
        assert!(compare_versions("0.2.9", "0.2.10"));
        assert!(!compare_versions("0.2.0+build1", "0.2.0+build2"));
    }

    fn release() -> GithubRelease {
        GithubRelease {
            tag_name: "v9.8.7".into(),
            body: None,
            prerelease: false,
            draft: false,
            assets: [EXE_ASSET, SIGNATURE_ASSET]
                .into_iter()
                .map(|name| GithubAsset {
                    name: name.into(),
                    size: 100,
                    browser_download_url: format!(
                        "https://github.com/xyhw/hotelradar/releases/download/v9.8.7/{name}"
                    ),
                })
                .collect(),
        }
    }

    #[test]
    fn rejects_invalid_assets_and_releases() {
        assert!(checked_assets(&release()).is_ok());
        let mut value = release();
        value.draft = true;
        assert!(checked_assets(&value).is_err());
        let mut value = release();
        value.tag_name = "9.8.7-beta".into();
        assert!(checked_assets(&value).is_err());
        let mut value = release();
        value.assets.pop();
        assert!(checked_assets(&value).is_err());
        let mut value = release();
        value.assets[0].size = MAX_UPDATE_BYTES + 1;
        assert!(checked_assets(&value).is_err());
        for url in [
            "http://github.com/a",
            "https://github.com.evil.example/a",
            "https://github.com/other/repo/a",
        ] {
            let mut value = release();
            value.assets[0].browser_download_url = url.into();
            assert!(checked_assets(&value).is_err());
        }
    }

    #[test]
    fn verifies_real_signature_and_rejects_tampering_or_replay() {
        let bytes = include_bytes!("../../tests/portable-signature-fixture.txt");
        let signature = include_bytes!("../../tests/portable-signature-fixture.txt.sig");
        verify_update(bytes, signature, "9.8.7").unwrap();
        assert!(verify_update(b"tampered", signature, "9.8.7").is_err());
        assert!(verify_update(bytes, signature, "9.8.8").is_err());
        assert!(verify_update(bytes, b"invalid", "9.8.7").is_err());

        // Exercise the same Minisign mode against a complete, updater-enabled PE release build.
        // Read the signed version from the fixture metadata so creating a new release does not
        // require replacing this tracked fixture (and a version-bound signature remains tested).
        let executable = include_bytes!("../../tests/portable-binary-fixture.exe");
        let executable_signature = include_bytes!("../../tests/portable-binary-fixture.exe.sig");
        let encoded = std::str::from_utf8(executable_signature).unwrap();
        let raw = STANDARD.decode(encoded.trim()).unwrap();
        let signature_text = std::str::from_utf8(&raw).unwrap();
        let fixture_version = signature_text
            .split_whitespace()
            .find_map(|field| field.strip_prefix("version:"))
            .unwrap();
        verify_update(executable, executable_signature, fixture_version).unwrap();
        assert!(verify_update(b"tampered PE", executable_signature, fixture_version).is_err());
    }

    #[test]
    fn bounds_streamed_downloads_without_trusting_content_length() {
        assert_eq!(limited_body(&b"1234"[..], 4).unwrap(), b"1234");
        assert!(limited_body(&b"12345"[..], 4).is_err());
        assert!(limited_body(&b""[..], 4).is_err());
    }
}
