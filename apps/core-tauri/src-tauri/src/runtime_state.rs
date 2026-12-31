use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreRuntimeDiscovery {
    pub schema_version: u32,
    pub product: String,
    pub version: String,
    pub pid: u32,
    pub control_base_url: String,
    pub rust_control_url: String,
    pub primary_port: u16,
    pub pac_url: String,
    pub data_dir: String,
    pub exe_path: Option<String>,
    pub started_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub migrated: bool,
    pub source_path: Option<String>,
    pub target_path: String,
    pub reason: String,
}

/// Canonical data directory for standalone zxh-nuaa-connect core:
/// `%APPDATA%\zxh-nuaa-connect` (fallback to `~/.zxh-nuaa-connect`).
pub fn resolve_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("ZXH_CORE_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(cfg) = dirs::config_dir() {
        return cfg.join("zxh-nuaa-connect");
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".zxh-nuaa-connect")
}

/// Discovery file path shared between Core, PI-Desktop bridge plugin, and CLI tools:
/// `%LOCALAPPDATA%\zxh-nuaa-connect\core-runtime.json`.
pub fn resolve_discovery_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("ZXH_CORE_RUNTIME_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(local) = dirs::data_local_dir() {
        return local.join("zxh-nuaa-connect").join("core-runtime.json");
    }
    resolve_data_dir().join("core-runtime.json")
}

/// Parse a version directory name like "1.11.4" or "1.9.2_ds1214" into a numeric sort key.
fn parse_semver_key(name: &str) -> (u32, u32, u32, String) {
    let clean = name.trim().trim_start_matches('v');
    let mut nums = [0u32; 3];
    for (i, part) in clean.split('.').take(3).enumerate() {
        let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
        nums[i] = digits.parse::<u32>().unwrap_or(0);
    }
    (nums[0], nums[1], nums[2], name.to_string())
}

/// Collect candidate legacy config.json paths in priority order:
/// 1. `~/.pi-desktop/plugins/data/local.zhixiaohang-guard/config.json` (1.2.0+ plugin data dir)
/// 2. `~/.pi-desktop/plugins/cache/backup/local.zhixiaohang-guard/<ver>/config.json` (highest semver first)
pub fn collect_legacy_config_candidates_from_home(home: &Path) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let plugins_root = home.join(".pi-desktop").join("plugins");
    candidates.push(
        plugins_root
            .join("data")
            .join("local.zhixiaohang-guard")
            .join("config.json"),
    );

    let backup_root = plugins_root
        .join("cache")
        .join("backup")
        .join("local.zhixiaohang-guard");
    if let Ok(entries) = fs::read_dir(&backup_root) {
        let mut versioned: Vec<((u32, u32, u32, String), PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let cfg = path.join("config.json");
            if cfg.is_file() {
                let name = entry.file_name().to_string_lossy().to_string();
                versioned.push((parse_semver_key(&name), cfg));
            }
        }
        versioned.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, cfg) in versioned {
            candidates.push(cfg);
        }
    }
    candidates
}

/// Non-destructive first-run migration from legacy PI-Desktop 1.x plugin data dir
/// (`~/.pi-desktop/plugins/data/local.zhixiaohang-guard/config.json`, falling back to
/// `~/.pi-desktop/plugins/cache/backup/local.zhixiaohang-guard/<latest>/config.json`)
/// into the standalone core data dir (`%APPDATA%\zxh-nuaa-connect\config.json`).
pub fn migrate_legacy_plugin_config_if_needed(data_dir: &Path) -> MigrationReport {
    let _ = fs::create_dir_all(data_dir);
    let target = data_dir.join("config.json");
    if target.exists() {
        return MigrationReport {
            migrated: false,
            source_path: None,
            target_path: target.to_string_lossy().to_string(),
            reason: "target_exists".to_string(),
        };
    }

    let candidates = dirs::home_dir()
        .map(|h| collect_legacy_config_candidates_from_home(&h))
        .unwrap_or_default();

    for src in candidates {
        if src.exists() {
            if let Ok(bytes) = fs::read(&src) {
                if serde_json::from_slice::<serde_json::Value>(&bytes).is_ok() {
                    if fs::write(&target, &bytes).is_ok() {
                        // Also copy waf-learned.json and runtime/zju-connect.exe if present
                        if let Some(src_dir) = src.parent() {
                            let waf_src = src_dir.join("waf-learned.json");
                            let waf_dst = data_dir.join("waf-learned.json");
                            if waf_src.exists() && !waf_dst.exists() {
                                let _ = fs::copy(&waf_src, &waf_dst);
                            }
                            let bin_src = src_dir.join("runtime").join("zju-connect.exe");
                            let bin_dst = data_dir.join("runtime").join("zju-connect.exe");
                            if bin_src.exists() && !bin_dst.exists() {
                                let _ = fs::create_dir_all(data_dir.join("runtime"));
                                let _ = fs::copy(&bin_src, &bin_dst);
                            }
                        }
                        return MigrationReport {
                            migrated: true,
                            source_path: Some(src.to_string_lossy().to_string()),
                            target_path: target.to_string_lossy().to_string(),
                            reason: "migrated_from_v1_plugin".to_string(),
                        };
                    }
                }
            }
        }
    }

    MigrationReport {
        migrated: false,
        source_path: None,
        target_path: target.to_string_lossy().to_string(),
        reason: "no_legacy_config_found".to_string(),
    }
}

pub fn write_runtime_discovery(info: &CoreRuntimeDiscovery) -> Result<PathBuf, String> {
    let path = resolve_discovery_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create discovery dir failed: {}", e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(info)
        .map_err(|e| format!("serialize discovery failed: {}", e))?;
    fs::write(&tmp, body).map_err(|e| format!("write tmp discovery failed: {}", e))?;
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    fs::rename(&tmp, &path).map_err(|e| format!("rename discovery failed: {}", e))?;
    Ok(path)
}

pub fn read_runtime_discovery() -> Option<CoreRuntimeDiscovery> {
    let path = resolve_discovery_path();
    let raw = fs::read_to_string(&path).ok()?;
    serde_json::from_str::<CoreRuntimeDiscovery>(raw.trim_start_matches('\u{feff}')).ok()
}

pub fn clear_runtime_discovery_if_owned(expected_pid: u32) {
    let path = resolve_discovery_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<CoreRuntimeDiscovery>(&raw) {
            if parsed.pid == expected_pid {
                let _ = fs::remove_file(&path);
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_skips_when_target_already_exists() {
        let dir = std::env::temp_dir().join(format!(
            "zxh-nuaa-connect-test-{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        let cfg = dir.join("config.json");
        fs::write(&cfg, "{}").unwrap();
        let report = migrate_legacy_plugin_config_if_needed(&dir);
        assert!(!report.migrated);
        assert_eq!(report.reason, "target_exists");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_candidates_include_backup_versions_descending() {
        let root = std::env::temp_dir().join(format!(
            "zxh-nuaa-connect-legacy-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let bk = root
            .join(".pi-desktop")
            .join("plugins")
            .join("cache")
            .join("backup")
            .join("local.zhixiaohang-guard");
        fs::create_dir_all(bk.join("1.0.0")).unwrap();
        fs::create_dir_all(bk.join("1.1.4")).unwrap();
        fs::create_dir_all(bk.join("1.11.4")).unwrap();
        fs::write(bk.join("1.0.0").join("config.json"), "{}").unwrap();
        fs::write(bk.join("1.1.4").join("config.json"), "{}").unwrap();

        let list = collect_legacy_config_candidates_from_home(&root);
        assert_eq!(list.len(), 3);
        assert!(list[0].ends_with(Path::new("data").join("local.zhixiaohang-guard").join("config.json")));
        assert!(list[1].ends_with(Path::new("1.1.4").join("config.json")));
        assert!(list[2].ends_with(Path::new("1.0.0").join("config.json")));
        let _ = fs::remove_dir_all(&root);
    }
}
