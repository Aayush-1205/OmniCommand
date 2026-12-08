use crate::models::{
    AppSettings, ChatSession, ChatSessionsFile, CommandItem, ExecutionRecord, Project,
    ProviderType, SecretStatus, SecretVaultEntry, SecretVaultFile, SessionState,
};
use crate::security::{
    decrypt_secret_dpapi, encrypt_secret_dpapi, mask_secret_hint, SecretDecryptOutcome,
};
use chrono::Utc;
use serde::{de::DeserializeOwned, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

const MAX_EXECUTIONS: usize = 500;
const MAX_BACKUPS_PER_FILE: usize = 5;
const MAX_CHAT_SESSIONS: usize = 50;

fn is_local_loopback_url(raw: Option<&str>) -> bool {
    let Some(url) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = url.to_ascii_lowercase();
    let Some(rest) = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.starts_with('[') {
        authority == "[::1]" || authority.starts_with("[::1]:")
    } else {
        let host = authority.split(':').next().unwrap_or("");
        host == "localhost" || host == "127.0.0.1"
    }
}

#[derive(Clone)]
pub struct AtomicJsonStore {
    root_dir: PathBuf,
    write_lock: Arc<Mutex<()>>,
}

impl AtomicJsonStore {
    pub fn new() -> Result<Self, String> {
        let base = dirs::data_local_dir()
            .ok_or_else(|| "Unable to resolve %LocalAppData% directory".to_string())?;
        let root_dir = base.join("OmniCommand");
        fs::create_dir_all(root_dir.join("logs"))
            .map_err(|e| format!("Failed to create logs directory: {e}"))?;
        fs::create_dir_all(root_dir.join("backups"))
            .map_err(|e| format!("Failed to create backups directory: {e}"))?;

        Ok(Self {
            root_dir,
            write_lock: Arc::new(Mutex::new(())),
        })
    }

    pub fn root_dir(&self) -> &PathBuf {
        &self.root_dir
    }

    pub fn log_file_path(&self, exec_id: &str) -> PathBuf {
        self.root_dir.join("logs").join(format!("{exec_id}.log"))
    }

    fn read_json_or_default<T: DeserializeOwned + Default>(&self, filename: &str) -> T {
        let path = self.root_dir.join(filename);
        if !path.exists() {
            return T::default();
        }
        match fs::read_to_string(&path) {
            Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
            Err(_) => T::default(),
        }
    }

    /// Single-mutex write -> temp file -> sync_all -> atomic rename -> rotating `.bak`.
    async fn write_atomic_json<T: Serialize>(
        &self,
        filename: &str,
        value: &T,
        rotate_backup: bool,
    ) -> Result<(), String> {
        let _guard = self.write_lock.lock().await;
        self.write_atomic_json_unlocked(filename, value, rotate_backup)
    }

    fn write_atomic_json_unlocked<T: Serialize>(
        &self,
        filename: &str,
        value: &T,
        rotate_backup: bool,
    ) -> Result<(), String> {
        let target_path = self.root_dir.join(filename);
        let temp_path = self.root_dir.join(format!("{filename}.tmp"));

        if rotate_backup && target_path.exists() {
            self.rotate_backups(filename, &target_path);
        }

        let serialized = serde_json::to_string_pretty(value)
            .map_err(|e| format!("JSON serialization failed for {filename}: {e}"))?;

        {
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&temp_path)
                .map_err(|e| format!("Failed to open temp file for {filename}: {e}"))?;
            file.write_all(serialized.as_bytes())
                .map_err(|e| format!("Failed writing temp file for {filename}: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("Failed fsync on temp file for {filename}: {e}"))?;
        }

        fs::rename(&temp_path, &target_path)
            .map_err(|e| format!("Atomic rename failed for {filename}: {e}"))?;

        Ok(())
    }

    fn rotate_backups(&self, filename: &str, current_path: &PathBuf) {
        let backups_dir = self.root_dir.join("backups");
        for idx in (1..MAX_BACKUPS_PER_FILE).rev() {
            let older = backups_dir.join(format!("{filename}.{idx}.bak"));
            let next = backups_dir.join(format!("{filename}.{}.bak", idx + 1));
            if older.exists() {
                let _ = fs::rename(&older, &next);
            }
        }
        let first_bak = backups_dir.join(format!("{filename}.1.bak"));
        let _ = fs::copy(current_path, first_bak);
    }

    pub fn load_projects(&self) -> Vec<Project> {
        self.read_json_or_default("projects.json")
    }

    pub async fn save_projects(&self, projects: &[Project]) -> Result<(), String> {
        self.write_atomic_json("projects.json", &projects, true)
            .await
    }

    /// Atomic mutex-guarded read-modify-write for projects.json so concurrent calls never overwrite each other.
    pub async fn upsert_projects(&self, incoming: Vec<Project>) -> Result<Vec<Project>, String> {
        let _guard = self.write_lock.lock().await;
        let mut current: Vec<Project> = self.read_json_or_default("projects.json");
        for item in incoming {
            if let Some(pos) = current.iter().position(|p| p.id == item.id) {
                current[pos] = item;
            } else {
                current.push(item);
            }
        }
        self.write_atomic_json_unlocked("projects.json", &current, true)?;
        Ok(current)
    }

    pub fn load_commands(&self) -> Vec<CommandItem> {
        self.read_json_or_default("commands.json")
    }

    pub async fn save_commands(&self, commands: &[CommandItem]) -> Result<(), String> {
        self.write_atomic_json("commands.json", &commands, true)
            .await
    }

    /// Atomic mutex-guarded read-modify-write for commands.json so parallel create_command calls never lose items.
    pub async fn upsert_commands_batch(
        &self,
        incoming: Vec<CommandItem>,
    ) -> Result<Vec<CommandItem>, String> {
        let _guard = self.write_lock.lock().await;
        let mut current: Vec<CommandItem> = self.read_json_or_default("commands.json");
        for item in incoming.into_iter().rev() {
            if let Some(pos) = current.iter().position(|c| c.id == item.id) {
                current[pos] = item;
            } else {
                current.insert(0, item);
            }
        }
        self.write_atomic_json_unlocked("commands.json", &current, true)?;
        Ok(current)
    }

    fn load_vault_unlocked(&self) -> SecretVaultFile {
        self.read_json_or_default("secrets.vault.json")
    }

    /// Loads `settings.json` merged with backend-only `secrets.vault.json` status & masked hints.
    /// Silently migrates legacy `encryptedApiKey` entries from `settings.json` and v1 DPAPI blobs
    /// into `secrets.vault.json` encrypted with v2 app-specific entropy.
    /// Never exposes raw ciphertext blobs or plaintext keys in the returned `AppSettings`.
    pub fn load_settings(&self) -> AppSettings {
        let mut settings: AppSettings = self.read_json_or_default("settings.json");
        let mut vault = self.load_vault_unlocked();
        let mut vault_dirty = false;
        let mut settings_had_legacy_blobs = false;

        for provider in &mut settings.providers {
            let legacy_blob = provider.encrypted_api_key.take();
            if legacy_blob.is_some() {
                settings_had_legacy_blobs = true;
            }

            let vault_entry = vault.entries.get(&provider.id).cloned();
            let candidate_cipher = vault_entry
                .as_ref()
                .map(|e| e.ciphertext.as_str())
                .or(legacy_blob.as_deref());

            match decrypt_secret_dpapi(candidate_cipher) {
                SecretDecryptOutcome::Decrypted {
                    secret,
                    migrated_from_v1,
                } => {
                    let hint = mask_secret_hint(&secret);
                    let needs_vault_write = vault_entry.is_none() || migrated_from_v1;
                    if needs_vault_write {
                        if let Ok(reencrypted) = encrypt_secret_dpapi(&secret) {
                            vault.version = 2;
                            vault.entries.insert(
                                provider.id.clone(),
                                SecretVaultEntry {
                                    ciphertext: reencrypted,
                                    hint: hint.clone(),
                                    updated_at: Utc::now().to_rfc3339(),
                                },
                            );
                            vault_dirty = true;
                        }
                    }
                    provider.secret_status = SecretStatus::Configured;
                    provider.secret_hint = Some(if !hint.is_empty() {
                        hint
                    } else {
                        vault_entry.map(|e| e.hint).unwrap_or_default()
                    });
                    provider.secret_error = None;
                }
                SecretDecryptOutcome::Missing => {
                    let is_keyless_local_configured = provider.secret_status
                        == SecretStatus::Configured
                        && provider.provider_type == ProviderType::Custom
                        && is_local_loopback_url(provider.base_url.as_deref());
                    if is_keyless_local_configured {
                        provider.secret_status = SecretStatus::Configured;
                        provider.secret_hint = None;
                        provider.secret_error = None;
                    } else {
                        provider.secret_status = SecretStatus::Missing;
                        provider.secret_hint = None;
                        provider.secret_error = None;
                    }
                }
                SecretDecryptOutcome::Failed(msg) => {
                    provider.secret_status = SecretStatus::DecryptFailed;
                    provider.secret_hint = vault_entry.map(|e| e.hint);
                    provider.secret_error = Some(msg);
                }
            }
            // Guarantee encrypted_api_key is always scrubbed
            provider.encrypted_api_key = None;
        }

        if vault_dirty {
            let _ = self.write_atomic_json_unlocked("secrets.vault.json", &vault, true);
        }
        if settings_had_legacy_blobs {
            let _ = self.write_atomic_json_unlocked("settings.json", &settings, true);
        }

        settings
    }

    pub async fn save_settings(&self, settings: &AppSettings) -> Result<AppSettings, String> {
        let mut sanitized = settings.clone();
        for p in &mut sanitized.providers {
            p.encrypted_api_key = None;
        }
        self.write_atomic_json("settings.json", &sanitized, true)
            .await?;
        Ok(self.load_settings())
    }

    /// Saves or clears a provider's API key strictly inside backend-only `secrets.vault.json`
    /// encrypted with Windows DPAPI v2 entropy. Also persists keyless local loopback status
    /// when configuring local OpenAI-compatible runtimes (e.g. Ollama / LM Studio).
    pub async fn set_provider_secret(
        &self,
        provider_id: &str,
        api_key: &str,
        allow_keyless_local: bool,
    ) -> Result<AppSettings, String> {
        {
            let _guard = self.write_lock.lock().await;
            let mut vault = self.load_vault_unlocked();
            vault.version = 2;

            let trimmed = api_key.trim();
            if trimmed.is_empty() {
                vault.entries.remove(provider_id);
                let mut settings: AppSettings = self.read_json_or_default("settings.json");
                let mut settings_dirty = false;
                for provider in &mut settings.providers {
                    if provider.id == provider_id {
                        let keep_configured = allow_keyless_local
                            && provider.provider_type == ProviderType::Custom
                            && is_local_loopback_url(provider.base_url.as_deref());
                        provider.secret_status = if keep_configured {
                            SecretStatus::Configured
                        } else {
                            SecretStatus::Missing
                        };
                        provider.secret_hint = None;
                        provider.secret_error = None;
                        provider.encrypted_api_key = None;
                        settings_dirty = true;
                    }
                }
                if settings_dirty {
                    self.write_atomic_json_unlocked("settings.json", &settings, true)?;
                }
            } else {
                let ciphertext = encrypt_secret_dpapi(trimmed)?;
                let hint = mask_secret_hint(trimmed);
                vault.entries.insert(
                    provider_id.to_string(),
                    SecretVaultEntry {
                        ciphertext,
                        hint,
                        updated_at: Utc::now().to_rfc3339(),
                    },
                );
            }
            self.write_atomic_json_unlocked("secrets.vault.json", &vault, true)?;
        }

        Ok(self.load_settings())
    }

    /// Decrypts a provider secret from `secrets.vault.json` into a `Zeroizing<String>`.
    /// Silently upgrades v1 DPAPI blobs to v2 entropy on read.
    pub fn get_provider_secret(
        &self,
        provider_id: &str,
    ) -> Result<Option<Zeroizing<String>>, String> {
        // Trigger migration check if key still lives in legacy settings.json
        let _ = self.load_settings();
        let mut vault = self.load_vault_unlocked();
        let Some(entry) = vault.entries.get(provider_id).cloned() else {
            return Ok(None);
        };

        match decrypt_secret_dpapi(Some(&entry.ciphertext)) {
            SecretDecryptOutcome::Decrypted {
                secret,
                migrated_from_v1,
            } => {
                if migrated_from_v1 {
                    if let Ok(reencrypted) = encrypt_secret_dpapi(&secret) {
                        vault.version = 2;
                        vault.entries.insert(
                            provider_id.to_string(),
                            SecretVaultEntry {
                                ciphertext: reencrypted,
                                hint: mask_secret_hint(&secret),
                                updated_at: Utc::now().to_rfc3339(),
                            },
                        );
                        let _ =
                            self.write_atomic_json_unlocked("secrets.vault.json", &vault, true);
                    }
                }
                Ok(Some(secret))
            }
            SecretDecryptOutcome::Missing => Ok(None),
            SecretDecryptOutcome::Failed(msg) => Err(msg),
        }
    }

    pub fn load_executions(&self) -> Vec<ExecutionRecord> {
        self.read_json_or_default("executions.json")
    }

    pub async fn append_or_update_execution(&self, record: ExecutionRecord) -> Result<(), String> {
        let _guard = self.write_lock.lock().await;
        let mut list: Vec<ExecutionRecord> = self.read_json_or_default("executions.json");
        if let Some(pos) = list.iter().position(|r| r.id == record.id) {
            list[pos] = record;
        } else {
            list.insert(0, record);
        }
        if list.len() > MAX_EXECUTIONS {
            list.truncate(MAX_EXECUTIONS);
        }
        self.write_atomic_json_unlocked("executions.json", &list, false)
    }

    pub fn load_session(&self) -> SessionState {
        self.read_json_or_default("session.json")
    }

    pub async fn save_session(&self, session: &SessionState) -> Result<(), String> {
        self.write_atomic_json("session.json", session, false).await
    }

    /// Loads multi-chat sessions from `sessions.json`. If missing and legacy `session.json`
    /// contains messages, migrates them cleanly into an initial persisted chat session.
    pub fn load_chat_sessions(&self) -> ChatSessionsFile {
        let path = self.root_dir.join("sessions.json");
        if path.exists() {
            return self.read_json_or_default("sessions.json");
        }

        let legacy: SessionState = self.read_json_or_default("session.json");
        if !legacy.chat_messages.is_empty() {
            let first_user_text = legacy
                .chat_messages
                .iter()
                .find(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
                .and_then(|m| m.get("content").and_then(|c| c.as_str()))
                .unwrap_or("Previous Conversation");
            let title: String = first_user_text.trim().chars().take(48).collect();
            let chat_id = "chat_migrated_1".to_string();
            let migrated = ChatSessionsFile {
                active_chat_id: Some(chat_id.clone()),
                chats: vec![ChatSession {
                    id: chat_id,
                    title: if title.is_empty() {
                        "Previous Conversation".to_string()
                    } else {
                        title
                    },
                    updated_at: Utc::now().to_rfc3339(),
                    messages: legacy.chat_messages,
                }],
            };
            let _ = self.write_atomic_json_unlocked("sessions.json", &migrated, false);
            return migrated;
        }

        ChatSessionsFile::default()
    }

    /// Mutex-guarded upsert of a single chat thread by `chatId` into `sessions.json`
    /// so `"main"` and `"launcher"` never overwrite each other's sibling chats.
    pub async fn upsert_chat_session(
        &self,
        incoming: ChatSession,
        set_active: bool,
    ) -> Result<ChatSessionsFile, String> {
        let _guard = self.write_lock.lock().await;
        let mut data = self.load_chat_sessions();
        if let Some(pos) = data.chats.iter().position(|c| c.id == incoming.id) {
            data.chats[pos] = incoming.clone();
        } else {
            data.chats.insert(0, incoming.clone());
        }
        data.chats.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        if data.chats.len() > MAX_CHAT_SESSIONS {
            data.chats.truncate(MAX_CHAT_SESSIONS);
        }
        if set_active {
            data.active_chat_id = Some(incoming.id);
        }
        self.write_atomic_json_unlocked("sessions.json", &data, false)?;
        Ok(data)
    }

    pub async fn delete_chat_session(&self, chat_id: &str) -> Result<ChatSessionsFile, String> {
        let _guard = self.write_lock.lock().await;
        let mut data = self.load_chat_sessions();
        data.chats.retain(|c| c.id != chat_id);
        if data.active_chat_id.as_deref() == Some(chat_id) {
            data.active_chat_id = data.chats.first().map(|c| c.id.clone());
        }
        self.write_atomic_json_unlocked("sessions.json", &data, false)?;
        Ok(data)
    }

    pub async fn set_active_chat_id(
        &self,
        active_chat_id: Option<String>,
    ) -> Result<ChatSessionsFile, String> {
        let _guard = self.write_lock.lock().await;
        let mut data = self.load_chat_sessions();
        data.active_chat_id = active_chat_id;
        self.write_atomic_json_unlocked("sessions.json", &data, false)?;
        Ok(data)
    }

    pub fn read_execution_log(&self, exec_id: &str, max_bytes: usize) -> Result<String, String> {
        if exec_id.is_empty()
            || exec_id.len() > 128
            || !exec_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("Invalid execution ID.".to_string());
        }
        let logs_dir = self.root_dir.join("logs");
        let path = self.log_file_path(exec_id);
        if !path.exists() {
            return Ok(String::new());
        }
        let canonical_logs = dunce::canonicalize(&logs_dir)
            .map_err(|e| format!("Failed resolving logs directory: {e}"))?;
        let canonical_path = dunce::canonicalize(&path)
            .map_err(|e| format!("Failed resolving log file path: {e}"))?;
        if !canonical_path.starts_with(&canonical_logs) || !canonical_path.is_file() {
            return Err("Log path escapes logs directory.".to_string());
        }
        let bytes =
            fs::read(&canonical_path).map_err(|e| format!("Failed reading log file: {e}"))?;
        if bytes.len() <= max_bytes {
            Ok(String::from_utf8_lossy(&bytes).to_string())
        } else {
            let slice = &bytes[bytes.len() - max_bytes..];
            Ok(String::from_utf8_lossy(slice).to_string())
        }
    }

    /// Waits briefly for any in-flight atomic JSON write lock to finish before
    /// exiting from the system tray without risking a Tokio runtime panic.
    pub fn flush_checkpoint_sync(&self) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while std::time::Instant::now() < deadline {
            if let Ok(_guard) = self.write_lock.try_lock() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
}
