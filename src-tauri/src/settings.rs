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
    pub blacklist_processes: Vec<String>,
    pub blacklist_keywords: Vec<String>,
    pub retention_days: u32,
    #[serde(default = "default_idle_timeout_minutes")]
    pub idle_timeout_minutes: u32,
    #[serde(default)]
    pub launch_at_startup: bool,
    #[serde(default)]
    pub cloud_sync_enabled: bool,
    #[serde(default)]
    pub cloud_sync_url: String,
    #[serde(default)]
    pub cloud_sync_since_ms: i64,
    #[serde(skip)]
    pub(crate) cloud_key_id: Option<u64>,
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
            retention_days: 30,
            idle_timeout_minutes: 5,
            launch_at_startup: false,
            cloud_sync_enabled: false,
            cloud_sync_url: String::new(),
            cloud_sync_since_ms: 0,
            cloud_key_id: None,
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
        if let Some(v) = partial.blacklist_processes {
            self.blacklist_processes = v;
        }
        if let Some(v) = partial.blacklist_keywords {
            self.blacklist_keywords = v;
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

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct PrivacySettingsPatch {
    pub cloud_sync_token: Option<String>,
    pub blacklist_processes: Option<Vec<String>>,
    pub blacklist_keywords: Option<Vec<String>>,
    pub retention_days: Option<u32>,
    pub idle_timeout_minutes: Option<u32>,
    pub launch_at_startup: Option<bool>,
    pub cloud_sync_enabled: Option<bool>,
    pub cloud_sync_url: Option<String>,
    pub cloud_device_id: Option<String>,
    pub cloud_device_name: Option<String>,
    pub cloud_include_titles: Option<bool>,
}

/// Persisted subset of settings stored in `settings.json` (never contains API keys or tokens).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedSettings {
    blacklist_processes: Vec<String>,
    blacklist_keywords: Vec<String>,
    retention_days: u32,
    #[serde(default = "default_idle_timeout_minutes")]
    idle_timeout_minutes: u32,
    #[serde(default)]
    launch_at_startup: bool,
    #[serde(default)]
    cloud_sync_enabled: bool,
    #[serde(default)]
    cloud_sync_url: String,
    #[serde(default)]
    cloud_sync_since_ms: i64,
    #[serde(default)]
    cloud_key_id: Option<u64>,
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
            blacklist_processes: dto.blacklist_processes.clone(),
            blacklist_keywords: dto.blacklist_keywords.clone(),
            retention_days: dto.retention_days,
            idle_timeout_minutes: dto.idle_timeout_minutes,
            launch_at_startup: dto.launch_at_startup,
            cloud_sync_enabled: dto.cloud_sync_enabled,
            cloud_sync_url: dto.cloud_sync_url.clone(),
            cloud_sync_since_ms: dto.cloud_sync_since_ms,
            cloud_key_id: dto.cloud_key_id,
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

fn mask_secret(secret: &str) -> String {
    let trimmed = secret.trim();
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

fn refresh_cloud_token_hint(dir: &Path, settings: &mut PrivacySettingsDto) {
    match settings.cloud_token(dir) {
        Ok(Some(key)) => {
            settings.has_cloud_sync_token = true;
            settings.cloud_sync_token_hint = mask_secret(&key);
        }
        _ => {
            settings.has_cloud_sync_token = false;
            settings.cloud_sync_token_hint.clear();
        }
    }
}

impl PrivacySettingsDto {
    fn token_path(&self, dir: &Path) -> Option<PathBuf> {
        if self.cloud_sync_url.is_empty() {
            return None;
        }
        match self.cloud_key_id {
            Some(id) => Some(dir.join(format!("cloud-{id:016x}.dpapi"))),
            None if self.cloud_sync_since_ms == 0 => Some(dir.join("cloud_sync_token.dpapi")),
            None => None,
        }
    }

    pub fn cloud_token(&self, dir: &Path) -> Result<Option<String>, String> {
        let Some(path) = self.token_path(dir) else {
            return Ok(None);
        };
        let cipher = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let bytes = dg_win::dpapi::unprotect_bytes(&cipher).map_err(|e| e.to_string())?;
        if self.cloud_key_id.is_none() {
            return String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| e.to_string());
        }
        let (url, device, token): (String, String, String) =
            serde_json::from_slice(&bytes).map_err(|_| "无法读取同步配置")?;
        if url != self.cloud_sync_url || device != self.cloud_device_id {
            return Err("同步地址或设备已变更，请重新填写密钥".into());
        }
        Ok(Some(token))
    }

    // Stage a fresh DPAPI file before publishing the settings pointer. Readers hold
    // the same settings lock through credential resolution, never across network I/O.
    pub fn commit_patch(
        &self,
        path: &Path,
        mut patch: PrivacySettingsPatch,
    ) -> Result<Self, String> {
        let dir = path.parent().ok_or("无效的设置目录")?;
        let mut next = self.clone();
        let token = patch.cloud_sync_token.take().unwrap_or_default();
        let token = token.trim();
        let configuring = patch.cloud_sync_url.is_some()
            || patch.cloud_device_id.is_some()
            || patch.cloud_sync_enabled.is_some()
            || !token.is_empty();
        next.apply_patch(patch);
        if configuring {
            let normalize = crate::cloud_sync::normalize_base_url;
            if !next.cloud_sync_url.trim().is_empty()
                || next.cloud_sync_enabled
                || !token.is_empty()
            {
                next.cloud_sync_url = normalize(&next.cloud_sync_url)?;
            } else {
                next.cloud_sync_url.clear();
            }
            let changed = normalize(&self.cloud_sync_url)
                .unwrap_or_else(|_| self.cloud_sync_url.clone())
                != next.cloud_sync_url
                || self.cloud_device_id != next.cloud_device_id;
            if changed {
                next.cloud_key_id = None;
                next.cloud_sync_since_ms =
                    if self.cloud_sync_url.is_empty() && self.cloud_sync_since_ms == 0 {
                        crate::time::midnight(chrono::Local::now().date_naive())?.0
                    } else {
                        dg_win::now_utc_and_mono().0 .0
                    };
            }
            if !token.is_empty() {
                let mut id = [0; 8];
                getrandom::fill(&mut id).map_err(|e| e.to_string())?;
                next.cloud_key_id = Some(u64::from_le_bytes(id));
                let payload =
                    serde_json::to_vec(&(&next.cloud_sync_url, &next.cloud_device_id, token))
                        .map_err(|e| e.to_string())?;
                let cipher = dg_win::dpapi::protect_bytes(&payload).map_err(|e| e.to_string())?;
                atomic_write_file(&next.token_path(dir).ok_or("缺少同步地址")?, &cipher)?;
            }
        }
        let old_path = self.token_path(dir);
        let new_path = next.token_path(dir);
        refresh_cloud_token_hint(dir, &mut next);
        let result = if configuring && next.cloud_sync_enabled && !next.has_cloud_sync_token {
            Err("启用同步或切换服务时需要填写对应的上报密钥".to_string())
        } else {
            save_settings_file(path, &next)
        };
        if new_path != old_path {
            if let Some(unused) = if result.is_ok() { old_path } else { new_path } {
                let _ = std::fs::remove_file(unused);
            }
        }
        result.map(|()| next)
    }
}

pub fn load_settings_file(path: &Path) -> PrivacySettingsDto {
    let mut dto = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<PersistedSettings>(&raw).ok())
        .map(|p| PrivacySettingsDto {
            blacklist_processes: p.blacklist_processes,
            blacklist_keywords: p.blacklist_keywords,
            retention_days: p.retention_days,
            idle_timeout_minutes: p.idle_timeout_minutes,
            launch_at_startup: p.launch_at_startup,
            cloud_sync_enabled: p.cloud_sync_enabled,
            cloud_sync_url: p.cloud_sync_url,
            cloud_sync_since_ms: p.cloud_sync_since_ms,
            cloud_key_id: p.cloud_key_id,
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
        refresh_cloud_token_hint(dir, &mut dto);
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
        use std::os::windows::process::CommandExt;
        let mut reg = std::process::Command::new("reg.exe");
        reg.creation_flags(0x08000000); // CREATE_NO_WINDOW
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        if enabled {
            let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
            let quoted = format!("\"{}\" --background", exe.display());
            let status = reg
                .args([
                    "add", RUN_KEY, "/v", "Koma", "/t", "REG_SZ", "/d", &quoted, "/f",
                ])
                .status()
                .map_err(|e| format!("reg add failed: {e}"))?;
            if !status.success() {
                return Err("failed to enable startup registry entry".to_string());
            }
        } else {
            let _ = reg.args(["delete", RUN_KEY, "/v", "Koma", "/f"]).status();
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Ok(())
    }
}
