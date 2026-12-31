use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyMode {
    /// Do not touch Windows system proxy (only AI gateway / explicit apps use VPN port).
    Direct,
    /// Configure Windows AutoConfigURL pointing to local PAC server (campus domains only).
    Pac,
    /// Configure Windows global HTTP proxy pointing to local VPN port (127.0.0.1:<port>).
    Global,
}

impl Default for ProxyMode {
    fn default() -> Self {
        ProxyMode::Direct
    }
}

impl ProxyMode {
    pub fn from_str_lossy(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "pac" => ProxyMode::Pac,
            "global" => ProxyMode::Global,
            _ => ProxyMode::Direct,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            ProxyMode::Direct => "direct",
            ProxyMode::Pac => "pac",
            ProxyMode::Global => "global",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxySnapshot {
    pub proxy_enable: u32,
    pub proxy_server: Option<String>,
    pub proxy_override: Option<String>,
    pub auto_config_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyStatus {
    pub mode: ProxyMode,
    pub owned_by_core: bool,
    pub current: SystemProxySnapshot,
    pub backup_present: bool,
    pub pac_url: Option<String>,
    pub global_server: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedProxyBackup {
    saved_at: String,
    previous: SystemProxySnapshot,
    applied_mode: ProxyMode,
    applied_pac_url: Option<String>,
    applied_server: Option<String>,
}

const DEFAULT_PROXY_OVERRIDE: &str =
    "localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>";

pub struct SystemProxyManager {
    backup_path: PathBuf,
}

impl SystemProxyManager {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            backup_path: data_dir.join("system-proxy-backup.json"),
        }
    }

    pub fn read_status(&self) -> SystemProxyStatus {
        let current = read_os_proxy().unwrap_or_default();
        let backup = self.load_backup();
        let owned = backup.is_some();
        let mode = if let Some(ref b) = backup {
            // Verify OS still reflects our setting; if user manually changed it externally, reflect actual mode.
            if b.applied_mode == ProxyMode::Pac
                && current.auto_config_url.as_deref() == b.applied_pac_url.as_deref()
            {
                ProxyMode::Pac
            } else if b.applied_mode == ProxyMode::Global
                && current.proxy_enable == 1
                && current.proxy_server.as_deref() == b.applied_server.as_deref()
            {
                ProxyMode::Global
            } else {
                ProxyMode::Direct
            }
        } else {
            ProxyMode::Direct
        };

        SystemProxyStatus {
            mode,
            owned_by_core: owned,
            current,
            backup_present: backup.is_some(),
            pac_url: backup.as_ref().and_then(|b| b.applied_pac_url.clone()),
            global_server: backup.as_ref().and_then(|b| b.applied_server.clone()),
        }
    }

    pub fn apply_mode(
        &self,
        mode: ProxyMode,
        http_port: u16,
        pac_url: &str,
    ) -> Result<SystemProxyStatus, String> {
        match mode {
            ProxyMode::Direct => self.restore_if_owned(),
            ProxyMode::Pac => {
                let current = read_os_proxy()?;
                let existing = self.load_backup();
                let previous = existing
                    .map(|b| b.previous)
                    .unwrap_or_else(|| current.clone());
                let backup = SavedProxyBackup {
                    saved_at: chrono::Utc::now().to_rfc3339(),
                    previous,
                    applied_mode: ProxyMode::Pac,
                    applied_pac_url: Some(pac_url.to_string()),
                    applied_server: None,
                };
                self.save_backup(&backup)?;
                write_os_proxy(&SystemProxySnapshot {
                    proxy_enable: 0,
                    proxy_server: backup.previous.proxy_server.clone(),
                    proxy_override: backup.previous.proxy_override.clone(),
                    auto_config_url: Some(pac_url.to_string()),
                })?;
                Ok(self.read_status())
            }
            ProxyMode::Global => {
                let current = read_os_proxy()?;
                let existing = self.load_backup();
                let previous = existing
                    .map(|b| b.previous)
                    .unwrap_or_else(|| current.clone());
                let server = format!("127.0.0.1:{}", http_port);
                let backup = SavedProxyBackup {
                    saved_at: chrono::Utc::now().to_rfc3339(),
                    previous,
                    applied_mode: ProxyMode::Global,
                    applied_pac_url: None,
                    applied_server: Some(server.clone()),
                };
                self.save_backup(&backup)?;
                write_os_proxy(&SystemProxySnapshot {
                    proxy_enable: 1,
                    proxy_server: Some(server),
                    proxy_override: Some(DEFAULT_PROXY_OVERRIDE.to_string()),
                    auto_config_url: None,
                })?;
                Ok(self.read_status())
            }
        }
    }

    pub fn restore_if_owned(&self) -> Result<SystemProxyStatus, String> {
        if let Some(backup) = self.load_backup() {
            let current = read_os_proxy().unwrap_or_default();
            // Only overwrite Windows proxy if it still matches what we set,
            // so we never clobber another proxy tool the user switched to manually.
            let still_matches = match backup.applied_mode {
                ProxyMode::Pac => {
                    current.auto_config_url.as_deref() == backup.applied_pac_url.as_deref()
                }
                ProxyMode::Global => {
                    current.proxy_enable == 1
                        && current.proxy_server.as_deref() == backup.applied_server.as_deref()
                }
                ProxyMode::Direct => false,
            };
            if still_matches {
                write_os_proxy(&backup.previous)?;
            }
            let _ = fs::remove_file(&self.backup_path);
        }
        Ok(self.read_status())
    }

    fn load_backup(&self) -> Option<SavedProxyBackup> {
        let raw = fs::read_to_string(&self.backup_path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn save_backup(&self, backup: &SavedProxyBackup) -> Result<(), String> {
        if let Some(parent) = self.backup_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create backup dir failed: {}", e))?;
        }
        let body = serde_json::to_string_pretty(backup)
            .map_err(|e| format!("serialize backup failed: {}", e))?;
        fs::write(&self.backup_path, body).map_err(|e| format!("write backup failed: {}", e))
    }
}

#[cfg(windows)]
mod win_impl {
    use super::SystemProxySnapshot;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::Networking::WinInet::{
        InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_DWORD, REG_SZ,
    };

    const SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    fn query_dword(hkey: HKEY, name: &str) -> Option<u32> {
        let wname = to_wide(name);
        let mut val: u32 = 0;
        let mut size: u32 = std::mem::size_of::<u32>() as u32;
        let mut kind: u32 = 0;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                null_mut(),
                &mut kind,
                (&mut val as *mut u32).cast::<u8>(),
                &mut size,
            )
        };
        if status == ERROR_SUCCESS && kind == REG_DWORD {
            Some(val)
        } else {
            None
        }
    }

    fn query_sz(hkey: HKEY, name: &str) -> Option<String> {
        let wname = to_wide(name);
        let mut size: u32 = 0;
        let mut kind: u32 = 0;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                null_mut(),
                &mut kind,
                null_mut(),
                &mut size,
            )
        };
        if status != ERROR_SUCCESS || kind != REG_SZ || size < 2 {
            return None;
        }
        let mut buf = vec![0u16; (size as usize + 1) / 2];
        let status2 = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                null_mut(),
                &mut kind,
                buf.as_mut_ptr().cast::<u8>(),
                &mut size,
            )
        };
        if status2 != ERROR_SUCCESS {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn set_dword(hkey: HKEY, name: &str, val: u32) -> Result<(), String> {
        let wname = to_wide(name);
        let status = unsafe {
            RegSetValueExW(
                hkey,
                wname.as_ptr(),
                0,
                REG_DWORD,
                (&val as *const u32).cast::<u8>(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(format!("RegSetValueExW({}) failed: {}", name, status))
        }
    }

    fn set_or_delete_sz(hkey: HKEY, name: &str, val: Option<&str>) -> Result<(), String> {
        let wname = to_wide(name);
        match val.map(str::trim).filter(|s| !s.is_empty()) {
            Some(text) => {
                let wide = to_wide(text);
                let byte_len = (wide.len() * 2) as u32;
                let status = unsafe {
                    RegSetValueExW(
                        hkey,
                        wname.as_ptr(),
                        0,
                        REG_SZ,
                        wide.as_ptr().cast::<u8>(),
                        byte_len,
                    )
                };
                if status == ERROR_SUCCESS {
                    Ok(())
                } else {
                    Err(format!("RegSetValueExW({}) failed: {}", name, status))
                }
            }
            None => {
                let _ = unsafe { RegDeleteValueW(hkey, wname.as_ptr()) };
                Ok(())
            }
        }
    }

    pub fn read_os_proxy() -> Result<SystemProxySnapshot, String> {
        let subkey = to_wide(SUBKEY);
        let mut hkey: HKEY = null_mut();
        let status =
            unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) };
        if status != ERROR_SUCCESS {
            return Err(format!("RegOpenKeyExW(READ) failed: {}", status));
        }
        let snap = SystemProxySnapshot {
            proxy_enable: query_dword(hkey, "ProxyEnable").unwrap_or(0),
            proxy_server: query_sz(hkey, "ProxyServer"),
            proxy_override: query_sz(hkey, "ProxyOverride"),
            auto_config_url: query_sz(hkey, "AutoConfigURL"),
        };
        unsafe { RegCloseKey(hkey) };
        Ok(snap)
    }

    pub fn write_os_proxy(snap: &SystemProxySnapshot) -> Result<(), String> {
        let subkey = to_wide(SUBKEY);
        let mut hkey: HKEY = null_mut();
        let status =
            unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_WRITE, &mut hkey) };
        if status != ERROR_SUCCESS {
            return Err(format!("RegOpenKeyExW(WRITE) failed: {}", status));
        }
        let result: Result<(), String> = (|| {
            set_dword(hkey, "ProxyEnable", snap.proxy_enable)?;
            set_or_delete_sz(hkey, "ProxyServer", snap.proxy_server.as_deref())?;
            set_or_delete_sz(hkey, "ProxyOverride", snap.proxy_override.as_deref())?;
            set_or_delete_sz(hkey, "AutoConfigURL", snap.auto_config_url.as_deref())?;
            Ok(())
        })();
        unsafe { RegCloseKey(hkey) };
        result?;
        // Notify WinINet / Chromium / Edge immediately without spawning PowerShell
        unsafe {
            InternetSetOptionW(null_mut(), INTERNET_OPTION_SETTINGS_CHANGED, null(), 0);
            InternetSetOptionW(null_mut(), INTERNET_OPTION_REFRESH, null(), 0);
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::SystemProxySnapshot;
    pub fn read_os_proxy() -> Result<SystemProxySnapshot, String> {
        Ok(SystemProxySnapshot::default())
    }
    pub fn write_os_proxy(_snap: &SystemProxySnapshot) -> Result<(), String> {
        Ok(())
    }
}

pub use win_impl::{read_os_proxy, write_os_proxy};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_mode_roundtrip() {
        assert_eq!(ProxyMode::from_str_lossy("PAC"), ProxyMode::Pac);
        assert_eq!(ProxyMode::from_str_lossy("global"), ProxyMode::Global);
        assert_eq!(ProxyMode::from_str_lossy("direct"), ProxyMode::Direct);
        assert_eq!(ProxyMode::from_str_lossy("unknown"), ProxyMode::Direct);
    }
}
