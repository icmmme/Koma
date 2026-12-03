use dg_core::rules::BlacklistSettings;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

const fn default_true() -> bool {
    true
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
            ai_descriptions_enabled: true,
            has_text_api_key: false,
            text_api_key_hint: String::new(),
            has_vision_api_key: false,
            vision_api_key_hint: String::new(),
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
        if let Some(v) = partial.ai_descriptions_enabled {
            self.ai_descriptions_enabled = v;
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
    pub ai_descriptions_enabled: Option<bool>,
}

/// Persisted subset of settings stored in `settings.json` (never contains API keys or hints).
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
    #[serde(default = "default_true")]
    ai_descriptions_enabled: bool,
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
            ai_descriptions_enabled: dto.ai_descriptions_enabled,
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
        .and_then(|n| n.to_str())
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
        _ => Err(format!("unsupported api key kind: {kind}")),
    }
}

pub fn save_dpapi_api_key(
    dir: &Path,
    kind: &str,
    api_key: &str,
) -> Result<(bool, String), String> {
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
            ai_descriptions_enabled: p.ai_descriptions_enabled,
            has_text_api_key: false,
            text_api_key_hint: String::new(),
            has_vision_api_key: false,
            vision_api_key_hint: String::new(),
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
