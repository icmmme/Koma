use dg_core::rules::BlacklistSettings;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

const fn default_true() -> bool {
    true
}

const fn default_idle_timeout_minutes() -> u32 {
    5
}

pub fn default_cloud_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Windows 电脑".to_string())
}

pub fn default_cloud_device_id() -> String {
    let raw = std::env::var("COMPUTERNAME").unwrap_or_default();
    let slug: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "win-desktop".to_string()
    } else {
        format!("win-{trimmed}")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacySettingsDto {
    pub outbound_level: String,
    pub blacklist_processes: Vec<String>,
    pub blacklist_keywords: Vec<String>,
    pub text_model_base_url: String,
    pub text_model_name: String,
    pub vision_model_base_url: String,
    pub vision_model_name: String,
    pub retention_days: u32,
    #[serde(default = "default_idle_timeout_minutes")]
    pub idle_timeout_minutes: u32,
    #[serde(default)]
    pub launch_at_startup: bool,
    #[serde(default = "default_true")]
    pub ai_descriptions_enabled: bool,
    #[serde(default)]
    pub has_text_api_key: bool,
    #[serde(default)]
    pub text_api_key_hint: String,
    #[serde(default)]
    pub has_vision_api_key: bool,
    #[serde(default)]
    pub vision_api_key_hint: String,
    #[serde(default)]
    pub cloud_sync_enabled: bool,
    #[serde(default)]
    pub cloud_sync_url: String,
    #[serde(default = "default_cloud_device_id")]
    pub cloud_device_id: String,
    #[serde(default = "default_cloud_device_name")]
    pub cloud_device_name: String,
    #[serde(default = "default_true")]
    pub cloud_include_titles: bool,
    #[serde(default)]
    pub has_cloud_sync_token: bool,
    #[serde(default)]
    pub cloud_sync_token_hint: String,
}

impl Default for PrivacySettingsDto {
    fn default() -> Self {
        Self {
            outbound_level: "local_only".to_string(),
            blacklist_processes: vec![
                "keepassxc.exe".to_string(),
                "1password.exe".to_string(),
                "bitwarden.exe".to_string(),
            ],
            blacklist_keywords: vec![
                "InPrivate".to_string(),
                "无痕".to_string(),
                "隐身".to_string(),
                "网上银行".to_string(),
            ],
            text_model_base_url: String::new(),
            text_model_name: String::new(),
            vision_model_base_url: String::new(),
            vision_model_name: String::new(),
            retention_days: 30,
            idle_timeout_minutes: 5,
            launch_at_startup: false,
            ai_descriptions_enabled: true,
            has_text_api_key: false,
            text_api_key_hint: String::new(),
            has_vision_api_key: false,
            vision_api_key_hint: String::new(),
            cloud_sync_enabled: false,
            cloud_sync_url: String::new(),
            cloud_device_id: default_cloud_device_id(),
            cloud_device_name: default_cloud_device_name(),
            cloud_include_titles: true,
            has_cloud_sync_token: false,
            cloud_sync_token_hint: String::new(),
        }
    }
}

impl PrivacySettingsDto {
    pub fn blacklist(&self) -> BlacklistSettings {
        BlacklistSettings {
            processes: self.blacklist_processes.clone(),
            title_keywords: self.blacklist_keywords.clone(),
            force_all: false,
        }
    }

    pub fn apply_patch(&mut self, partial: PrivacySettingsPatch) {
        if let Some(v) = partial.outbound_level {
            self.outbound_level = v;
        }
        if let Some(v) = partial.blacklist_processes {
            self.blacklist_processes = v;
        }
        if let Some(v) = partial.blacklist_keywords {
            self.blacklist_keywords = v;
        }
        if let Some(v) = partial.text_model_base_url {
            self.text_model_base_url = v;
        }
        if let Some(v) = partial.text_model_name {
            self.text_model_name = v;
        }
        if let Some(v) = partial.vision_model_base_url {
            self.vision_model_base_url = v;
        }
        if let Some(v) = partial.vision_model_name {
            self.vision_model_name = v;
        }
        if let Some(v) = partial.retention_days {
            self.retention_days = v;
        }
        if let Some(v) = partial.idle_timeout_minutes {
            self.idle_timeout_minutes = v;
        }
        if let Some(v) = partial.launch_at_startup {
            self.launch_at_startup = v;
        }
        if let Some(v) = partial.ai_descriptions_enabled {
            self.ai_descriptions_enabled = v;
        }
        if let Some(v) = partial.cloud_sync_enabled {
            self.cloud_sync_enabled = v;
        }
        if let Some(v) = partial.cloud_sync_url {
            self.cloud_sync_url = v;
        }
        if let Some(v) = partial.cloud_device_id {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                self.cloud_device_id = trimmed.to_string();
            }
        }
        if let Some(v) = partial.cloud_device_name {
            self.cloud_device_name = v;
        }
        if let Some(v) = partial.cloud_include_titles {
            self.cloud_include_titles = v;
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct PrivacySettingsPatch {
    pub outbound_level: Option<String>,
    pub blacklist_processes: Option<Vec<String>>,
    pub blacklist_keywords: Option<Vec<String>>,
    pub text_model_base_url: Option<String>,
    pub text_model_name: Option<String>,
    pub vision_model_base_url: Option<String>,
    pub vision_model_name: Option<String>,
    pub retention_days: Option<u32>,
    pub idle_timeout_minutes: Option<u32>,
    pub launch_at_startup: Option<bool>,
    pub ai_descriptions_enabled: Option<bool>,
    pub cloud_sync_enabled: Option<bool>,
    pub cloud_sync_url: Option<String>,
    pub cloud_device_id: Option<String>,
    pub cloud_device_name: Option<String>,
    pub cloud_include_titles: Option<bool>,
}

/// Persisted subset of settings stored in `settings.json` (never contains API keys or tokens).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedSettings {
    outbound_level: String,
    blacklist_processes: Vec<String>,
    blacklist_keywords: Vec<String>,
    text_model_base_url: String,
    text_model_name: String,
    vision_model_base_url: String,
    vision_model_name: String,
    retention_days: u32,
    #[serde(default = "default_idle_timeout_minutes")]
    idle_timeout_minutes: u32,
    #[serde(default)]
    launch_at_startup: bool,
    #[serde(default = "default_true")]
    ai_descriptions_enabled: bool,
    #[serde(default)]
    cloud_sync_enabled: bool,
    #[serde(default)]
    cloud_sync_url: String,
    #[serde(default = "default_cloud_device_id")]
    cloud_device_id: String,
    #[serde(default = "default_cloud_device_name")]
    cloud_device_name: String,
    #[serde(default = "default_true")]
    cloud_include_titles: bool,
}

impl From<&PrivacySettingsDto> for PersistedSettings {
    fn from(dto: &PrivacySettingsDto) -> Self {
        Self {
            outbound_level: dto.outbound_level.clone(),
            blacklist_processes: dto.blacklist_processes.clone(),
            blacklist_keywords: dto.blacklist_keywords.clone(),
            text_model_base_url: dto.text_model_base_url.clone(),
            text_model_name: dto.text_model_name.clone(),
            vision_model_base_url: dto.vision_model_base_url.clone(),
            vision_model_name: dto.vision_model_name.clone(),
            retention_days: dto.retention_days,
            idle_timeout_minutes: dto.idle_timeout_minutes,
            launch_at_startup: dto.launch_at_startup,
            ai_descriptions_enabled: dto.ai_descriptions_enabled,
            cloud_sync_enabled: dto.cloud_sync_enabled,
            cloud_sync_url: dto.cloud_sync_url.clone(),
            cloud_device_id: dto.cloud_device_id.clone(),
            cloud_device_name: dto.cloud_device_name.clone(),
            cloud_include_titles: dto.cloud_include_titles,
        }
    }
}

/// Atomically write `bytes` to `path` via a same-directory temp file and `std::fs::rename`.
pub fn atomic_write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_string_lossy().into_owned().into())
        .ok_or_else(|| "invalid target file path".to_string())?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{file_name}.{}.{seq}.tmp", std::process::id());
    let tmp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    };
    let write_res = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err.to_string());
    }
    Ok(())
}

pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        "****".to_string()
    } else {
        let tail: String = chars[chars.len().saturating_sub(4)..].iter().collect();
        format!("****{tail}")
    }
}

pub fn api_key_file_path(dir: &Path, kind: &str) -> Result<PathBuf, String> {
    match kind {
        "text" => Ok(dir.join("text_api_key.dpapi")),
        "vision" => Ok(dir.join("vision_api_key.dpapi")),
        "cloud_sync" => Ok(dir.join("cloud_sync_token.dpapi")),
        _ => Err(format!("unsupported api key kind: {kind}")),
    }
}

pub fn save_dpapi_api_key(dir: &Path, kind: &str, api_key: &str) -> Result<(bool, String), String> {
    let path = api_key_file_path(dir, kind)?;
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| format!("remove api key file: {e}"))?;
        }
        return Ok((false, String::new()));
    }
    let cipher = dg_win::dpapi::protect_bytes(trimmed.as_bytes())
        .map_err(|e| format!("protect api key failed: {e}"))?;
    atomic_write_file(&path, &cipher)?;
    Ok((true, mask_api_key(trimmed)))
}

pub fn load_dpapi_api_key(dir: &Path, kind: &str) -> Result<Option<String>, String> {
    let path = api_key_file_path(dir, kind)?;
    if !path.exists() {
        return Ok(None);
    }
    let cipher = std::fs::read(&path).map_err(|e| format!("read api key file: {e}"))?;
    if cipher.is_empty() {
        return Ok(None);
    }
    let plain = dg_win::dpapi::unprotect_bytes(&cipher)
        .map_err(|e| format!("unprotect api key failed: {e}"))?;
    let key = String::from_utf8(plain)
        .map_err(|e| format!("api key utf8 decode failed: {e}"))?
        .trim()
        .to_string();
    if key.is_empty() {
        Ok(None)
    } else {
        Ok(Some(key))
    }
}

pub fn refresh_api_key_hints(dir: &Path, settings: &mut PrivacySettingsDto) {
    match load_dpapi_api_key(dir, "text") {
        Ok(Some(key)) => {
            settings.has_text_api_key = true;
            settings.text_api_key_hint = mask_api_key(&key);
        }
        _ => {
            settings.has_text_api_key = false;
            settings.text_api_key_hint.clear();
        }
    }
    match load_dpapi_api_key(dir, "vision") {
        Ok(Some(key)) => {
            settings.has_vision_api_key = true;
            settings.vision_api_key_hint = mask_api_key(&key);
        }
        _ => {
            settings.has_vision_api_key = false;
            settings.vision_api_key_hint.clear();
        }
    }
    match load_dpapi_api_key(dir, "cloud_sync") {
        Ok(Some(key)) => {
            settings.has_cloud_sync_token = true;
            settings.cloud_sync_token_hint = mask_api_key(&key);
        }
        _ => {
            settings.has_cloud_sync_token = false;
            settings.cloud_sync_token_hint.clear();
        }
    }
}

pub fn load_settings_file(path: &Path) -> PrivacySettingsDto {
    let mut dto = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<PersistedSettings>(&raw).ok())
        .map(|p| PrivacySettingsDto {
            outbound_level: p.outbound_level,
            blacklist_processes: p.blacklist_processes,
            blacklist_keywords: p.blacklist_keywords,
            text_model_base_url: p.text_model_base_url,
            text_model_name: p.text_model_name,
            vision_model_base_url: p.vision_model_base_url,
            vision_model_name: p.vision_model_name,
            retention_days: p.retention_days,
            idle_timeout_minutes: p.idle_timeout_minutes,
            launch_at_startup: p.launch_at_startup,
            ai_descriptions_enabled: p.ai_descriptions_enabled,
            has_text_api_key: false,
            text_api_key_hint: String::new(),
            has_vision_api_key: false,
            vision_api_key_hint: String::new(),
            cloud_sync_enabled: p.cloud_sync_enabled,
            cloud_sync_url: p.cloud_sync_url,
            cloud_device_id: if p.cloud_device_id.trim().is_empty() {
                default_cloud_device_id()
            } else {
                p.cloud_device_id
            },
            cloud_device_name: if p.cloud_device_name.trim().is_empty() {
                default_cloud_device_name()
            } else {
                p.cloud_device_name
            },
            cloud_include_titles: p.cloud_include_titles,
            has_cloud_sync_token: false,
            cloud_sync_token_hint: String::new(),
        })
        .unwrap_or_default();

    if let Some(dir) = path.parent() {
        refresh_api_key_hints(dir, &mut dto);
    }
    dto
}

pub fn save_settings_file(path: &Path, settings: &PrivacySettingsDto) -> Result<(), String> {
    let persisted = PersistedSettings::from(settings);
    let json = serde_json::to_vec_pretty(&persisted).map_err(|e| e.to_string())?;
    atomic_write_file(path, &json)
}

#[cfg(not(test))]
pub fn sync_launch_at_startup(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        if enabled {
            let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
            let quoted = format!("\"{}\"", exe.display());
            let status = std::process::Command::new("reg")
                .args([
                    "add", RUN_KEY, "/v", "Koma", "/t", "REG_SZ", "/d", &quoted, "/f",
                ])
                .status()
                .map_err(|e| format!("reg add failed: {e}"))?;
            if !status.success() {
                return Err("failed to enable startup registry entry".to_string());
            }
        } else {
            let _ = std::process::Command::new("reg")
                .args(["delete", RUN_KEY, "/v", "Koma", "/f"])
                .status();
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Ok(())
    }
}
