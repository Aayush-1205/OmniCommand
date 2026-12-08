use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EngineType {
    Cmd,
    Powershell,
    Python,
    Linux,
    Git,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunPolicy {
    Inherit,
    Auto,
    Ask,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum LaunchMode {
    #[default]
    Captured,
    Detached,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentPermissionMode {
    Ask,
    Selected,
    Auto,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum UpdateMode {
    #[default]
    Ask,
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderType {
    Gemini,
    Claude,
    Openai,
    Grok,
    Openrouter,
    Perplexity,
    Zai,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SecretStatus {
    Configured,
    Missing,
    DecryptFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub provider_type: ProviderType,
    pub model_id: String,
    pub base_url: Option<String>,
    pub custom_headers: Option<HashMap<String, String>>,
    /// Legacy field kept ONLY for silent one-way migration from old `settings.json` into `secrets.vault.json`.
    /// Never serialized to `settings.json` or returned to the frontend.
    #[serde(default, skip_serializing)]
    pub encrypted_api_key: Option<String>,
    /// Derived at runtime during vault DPAPI validation; never contains plaintext key.
    #[serde(default = "default_secret_status")]
    pub secret_status: SecretStatus,
    /// Masked hint (e.g. `••••a1b2`) returned to UI instead of encrypted blobs or raw keys.
    #[serde(default)]
    pub secret_hint: Option<String>,
    pub secret_error: Option<String>,
}

fn default_secret_status() -> SecretStatus {
    SecretStatus::Missing
}

/// Backend-only encrypted secret entry persisted exclusively in `%LocalAppData%\OmniCommand\secrets.vault.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretVaultEntry {
    pub ciphertext: String,
    pub hint: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretVaultFile {
    #[serde(default = "default_vault_version")]
    pub version: u32,
    #[serde(default)]
    pub entries: HashMap<String, SecretVaultEntry>,
}

fn default_vault_version() -> u32 {
    2
}

impl Default for SecretVaultFile {
    fn default() -> Self {
        Self {
            version: 2,
            entries: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub base_path: String,
    pub default_engine: EngineType,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandItem {
    pub id: String,
    /// `None` means Global Root (universal command with no fixed basePath)
    pub project_id: Option<String>,
    pub name: String,
    pub alias: String,
    pub command: String,
    pub engine: EngineType,
    pub risk_level: RiskLevel,
    pub run_policy: RunPolicy,
    #[serde(default)]
    pub launch_mode: LaunchMode,
    pub ai_allowed: bool,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionStatus {
    Running,
    Completed,
    Failed,
    Killed,
    Blocked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRecord {
    pub id: String,
    pub command_id: Option<String>,
    pub project_id: Option<String>,
    pub engine: EngineType,
    pub command_text: String,
    pub base_path: String,
    #[serde(default)]
    pub launch_mode: LaunchMode,
    pub status: ExecutionStatus,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub triggered_by: String,
    pub log_file_path: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String,
    pub launcher_shortcut: String,
    pub close_to_tray: bool,
    pub unload_webview_on_close: bool,
    #[serde(default)]
    pub update_mode: UpdateMode,
    pub agent_permission_mode: AgentPermissionMode,
    pub active_provider_id: String,
    pub providers: Vec<ProviderConfig>,
    pub command_timeout_sec: u64,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "dark".to_string(),
            launcher_shortcut: "Shift+Space".to_string(),
            close_to_tray: true,
            unload_webview_on_close: false,
            update_mode: UpdateMode::Ask,
            agent_permission_mode: AgentPermissionMode::Ask,
            active_provider_id: "gemini-default".to_string(),
            providers: vec![
                ProviderConfig {
                    id: "gemini-default".to_string(),
                    name: "Google Gemini".to_string(),
                    provider_type: ProviderType::Gemini,
                    model_id: "gemini-2.5-flash".to_string(),
                    base_url: None,
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "claude-default".to_string(),
                    name: "Anthropic Claude".to_string(),
                    provider_type: ProviderType::Claude,
                    model_id: "claude-sonnet-4-20250514".to_string(),
                    base_url: None,
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "openai-default".to_string(),
                    name: "OpenAI".to_string(),
                    provider_type: ProviderType::Openai,
                    model_id: "gpt-4.1-mini".to_string(),
                    base_url: None,
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "grok-default".to_string(),
                    name: "xAI Grok".to_string(),
                    provider_type: ProviderType::Grok,
                    model_id: "grok-3-mini".to_string(),
                    base_url: None,
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "openrouter-default".to_string(),
                    name: "OpenRouter".to_string(),
                    provider_type: ProviderType::Openrouter,
                    model_id: "anthropic/claude-3.7-sonnet".to_string(),
                    base_url: Some("https://openrouter.ai/api/v1".to_string()),
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "perplexity-default".to_string(),
                    name: "Perplexity".to_string(),
                    provider_type: ProviderType::Perplexity,
                    model_id: "sonar-pro".to_string(),
                    base_url: Some("https://api.perplexity.ai".to_string()),
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "zai-default".to_string(),
                    name: "Z.ai".to_string(),
                    provider_type: ProviderType::Zai,
                    model_id: "glm-4.5".to_string(),
                    base_url: Some("https://api.z.ai/api/paas/v4".to_string()),
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
                ProviderConfig {
                    id: "custom-local".to_string(),
                    name: "Direct / Custom API".to_string(),
                    provider_type: ProviderType::Custom,
                    model_id: "qwen2.5-coder:14b".to_string(),
                    base_url: Some("http://127.0.0.1:11434/v1".to_string()),
                    custom_headers: None,
                    encrypted_api_key: None,
                    secret_status: SecretStatus::Missing,
                    secret_hint: None,
                    secret_error: None,
                },
            ],
            command_timeout_sec: 120,
        }
    }
}

/// Persisted UI workspace session state.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub selected_project_id: Option<String>,
    pub ai_drawer_open: bool,
    pub console_height: u32,
    pub last_used_global_base_path: Option<String>,
    #[serde(default)]
    pub active_chat_id: Option<String>,
    /// Legacy single-thread chat history retained for automatic migration into `sessions.json`.
    #[serde(default)]
    pub chat_messages: Vec<serde_json::Value>,
}

/// Persistent named AI chat thread stored in `sessions.json` and merged by `id` inside Rust's write Mutex.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSession {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    #[serde(default)]
    pub messages: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionsFile {
    pub active_chat_id: Option<String>,
    #[serde(default)]
    pub chats: Vec<ChatSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateChangedEvent {
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusStudioEvent {
    pub chat_id: Option<String>,
    pub execution_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub engine: EngineType,
    pub label: String,
    pub available: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathValidationResult {
    pub valid: bool,
    pub exists: bool,
    pub canonical_path: Option<String>,
    pub blocked_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardrailCheckResult {
    pub allowed: bool,
    pub blocked: bool,
    pub requires_confirmation: bool,
    pub matched_rule: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputChunkItem {
    pub stream: String,
    pub text: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputBatchEvent {
    pub execution_id: String,
    pub chunks: Vec<OutputChunkItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionFinishedEvent {
    pub execution_id: String,
    pub status: ExecutionStatus,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub name: String,
    pub kind: String,
    pub readable_manifest: bool,
    pub blocked_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceManifestFile {
    pub filename: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInspectionResult {
    pub base_path: String,
    pub entries: Vec<WorkspaceFileEntry>,
    pub manifest: Option<WorkspaceManifestFile>,
    pub simulated: bool,
}
