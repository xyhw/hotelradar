//! 本地敏感数据落盘加密。
//!
//! Windows 上用 DPAPI（CryptProtectData/CryptUnprotectData）：密钥由操作系统
//! 按当前 Windows 登录用户托管，程序不持有密钥、用户无感知、不弹窗，
//! 复制数据库到其他机器/其他账户后无法解密。
//!
//! 存储格式：`enc1:` + 十六进制(DPAPI 密文)。没有该前缀的视为历史明文，保持向后兼容。

const PREFIX: &str = "enc1:";

/// 密文前缀，供调用方判断某段文本是否已加密。
pub const ENC_PREFIX: &str = PREFIX;

// 应用级附加熵：让密文只属于本应用，降低同用户下其他程序直接解密的可能。
const ENTROPY: &[u8] = b"HotelRadar.Desktop.LocalStore.v1";

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    // CRYPTPROTECT_UI_FORBIDDEN：禁止弹任何 UI，失败直接返回错误
    const UI_FORBIDDEN: u32 = 0x1;

    fn blob(bytes: &[u8]) -> DataBlob {
        DataBlob {
            cb_data: bytes.len() as u32,
            pb_data: bytes.as_ptr() as *mut u8,
        }
    }

    pub fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(plain);
        let entropy = blob(super::ENTROPY);
        let mut out = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null_mut(),
                ptr::null_mut(),
                UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI 加密失败: {}",
                std::io::Error::last_os_error()
            ));
        }
        let result =
            unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() };
        unsafe { LocalFree(out.pb_data as *mut c_void) };
        Ok(result)
    }

    pub fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(cipher);
        let entropy = blob(super::ENTROPY);
        let mut out = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null_mut(),
                ptr::null_mut(),
                UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI 解密失败（可能换过 Windows 账户或文件被复制）: {}",
                std::io::Error::last_os_error()
            ));
        }
        let result =
            unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() };
        unsafe { LocalFree(out.pb_data as *mut c_void) };
        Ok(result)
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台暂未实现本地加密（macOS 待接入钥匙串）".to_string())
    }
    pub fn unprotect(_cipher: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台暂未实现本地加密（macOS 待接入钥匙串）".to_string())
    }
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn from_hex(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("密文长度非法".to_string());
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let val = |c: u8| -> Result<u8, String> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err("密文含非法字符".to_string()),
        }
    };
    let mut i = 0;
    while i < bytes.len() {
        out.push((val(bytes[i])? << 4) | val(bytes[i + 1])?);
        i += 2;
    }
    Ok(out)
}

/// 加密文本，返回可直接入库的字符串（`enc1:<hex>`）。
pub fn encrypt_text(plain: &str) -> Result<String, String> {
    let cipher = platform::protect(plain.as_bytes())?;
    Ok(format!("{PREFIX}{}", to_hex(&cipher)))
}

/// 解密文本。历史明文（无 `enc1:` 前缀）原样返回，保证老数据可读。
pub fn decrypt_text(stored: &str) -> Result<String, String> {
    match stored.strip_prefix(PREFIX) {
        Some(hex) => {
            let cipher = from_hex(hex)?;
            let plain = platform::unprotect(&cipher)?;
            String::from_utf8(plain).map_err(|_| "解密结果不是合法文本".to_string())
        }
        None => Ok(stored.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_roundtrip() {
        let data = vec![0u8, 1, 15, 16, 255, 128];
        let hex = to_hex(&data);
        assert_eq!(hex, "00010f10ff80");
        assert_eq!(from_hex(&hex).unwrap(), data);
    }

    #[test]
    fn from_hex_rejects_bad_input() {
        assert!(from_hex("abc").is_err());
        assert!(from_hex("zz").is_err());
    }

    #[test]
    fn plaintext_passthrough_for_legacy() {
        // 没有 enc1: 前缀的历史数据应原样返回
        assert_eq!(decrypt_text("{\"a\":1}").unwrap(), "{\"a\":1}");
        assert!(!"{\"a\":1}".starts_with(ENC_PREFIX));
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip() {
        let secret = "{\"token\":\"abc-secret-123\",\"note\":\"携程\"}";
        let enc = encrypt_text(secret).unwrap();
        assert!(enc.starts_with(ENC_PREFIX));
        assert!(!enc.contains("abc-secret-123"));
        assert_eq!(decrypt_text(&enc).unwrap(), secret);
    }

    #[cfg(windows)]
    #[test]
    fn ciphertext_differs_each_time() {
        // DPAPI 每次加密带随机盐，密文不应相同
        let a = encrypt_text("same").unwrap();
        let b = encrypt_text("same").unwrap();
        assert_ne!(a, b);
        assert_eq!(decrypt_text(&a).unwrap(), "same");
        assert_eq!(decrypt_text(&b).unwrap(), "same");
    }
}
