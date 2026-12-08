import type {
  AppSettings,
  ChatSession,
  ChatSessionsFile,
  CommandItem,
  EngineInfo,
  EngineType,
  ExecutionFinishedEvent,
  ExecutionRecord,
  FocusStudioEvent,
  GuardrailCheckResult,
  LaunchMode,
  OutputBatchEvent,
  PathValidationResult,
  Project,
  SessionState,
  StateChangedEvent,
  WorkspaceFileEntry,
  WorkspaceInspectionResult,
} from "../types/omnicommand";
import { checkCommandGuardrails, validateLocalPathClient } from "./guardrails";
import { resolveEffectiveLaunchMode } from "./launchMode";
import {
  getPreviewVaultMeta,
  getPreviewVaultSecret,
  migrateLegacyPreviewSecrets,
  setPreviewVaultSecret,
} from "./vaultCrypto";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    showDirectoryPicker?: (options?: {
      mode?: "read" | "readwrite";
    }) => Promise<{ name: string }>;
  }
}

export interface FolderPickResult {
  path: string | null;
  cancelled?: boolean;
  notice?: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

export function isLauncherWindowContext(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("window") === "launcher";
}

const STORAGE_KEYS = {
  projects: "omnicommand_projects_v1",
  commands: "omnicommand_commands_v1",
  settings: "omnicommand_settings_v2",
  executions: "omnicommand_executions_v1",
  session: "omnicommand_session_v1",
  chatSessions: "omnicommand_chat_sessions_v2",
  logsPrefix: "omnicommand_log_",
};

const PREVIEW_SYNC_CHANNEL = "omnicommand_preview_sync_v2";
const MAX_CHAT_SESSIONS = 50;

export function createDefaultSettings(): AppSettings {
  return {
    theme: "dark",
    launcherShortcut: "Shift+Space",
    closeToTray: true,
    unloadWebviewOnClose: false,
    updateMode: "ask",
    agentPermissionMode: "ask",
    activeProviderId: "gemini-default",
    commandTimeoutSec: 120,
    providers: [
      {
        id: "gemini-default",
        name: "Google Gemini",
        providerType: "gemini",
        modelId: "gemini-2.5-flash",
        baseUrl: null,
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "claude-default",
        name: "Anthropic Claude",
        providerType: "claude",
        modelId: "claude-sonnet-4-20250514",
        baseUrl: null,
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "openai-default",
        name: "OpenAI",
        providerType: "openai",
        modelId: "gpt-4.1-mini",
        baseUrl: null,
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "grok-default",
        name: "xAI Grok",
        providerType: "grok",
        modelId: "grok-3-mini",
        baseUrl: null,
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "openrouter-default",
        name: "OpenRouter",
        providerType: "openrouter",
        modelId: "anthropic/claude-3.7-sonnet",
        baseUrl: "https://openrouter.ai/api/v1",
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "perplexity-default",
        name: "Perplexity",
        providerType: "perplexity",
        modelId: "sonar-pro",
        baseUrl: "https://api.perplexity.ai",
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "zai-default",
        name: "Z.ai",
        providerType: "zai",
        modelId: "glm-4.5",
        baseUrl: "https://api.z.ai/api/paas/v4",
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
      {
        id: "custom-local",
        name: "Direct / Custom API",
        providerType: "custom",
        modelId: "qwen2.5-coder:14b",
        baseUrl: "http://127.0.0.1:11434/v1",
        customHeaders: null,
        secretStatus: "missing",
        secretHint: null,
        secretError: null,
      },
    ],
  };
}

export function createDefaultSession(): SessionState {
  return {
    selectedProjectId: null,
    aiDrawerOpen: true,
    consoleHeight: 248,
    lastUsedGlobalBasePath: null,
    activeChatId: null,
    chatMessages: [],
  };
}

type OutputListener = (event: OutputBatchEvent) => void;
type FinishedListener = (event: ExecutionFinishedEvent) => void;
type StateChangedListener = (event: StateChangedEvent) => void;
type FocusStudioListener = (event: FocusStudioEvent) => void;

const previewOutputListeners = new Set<OutputListener>();
const previewFinishedListeners = new Set<FinishedListener>();
const previewStateChangedListeners = new Set<StateChangedListener>();
const previewFocusStudioListeners = new Set<FocusStudioListener>();

let previewSyncChannel: BroadcastChannel | null = null;
function getPreviewBroadcastChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    return null;
  }
  if (!previewSyncChannel) {
    previewSyncChannel = new BroadcastChannel(PREVIEW_SYNC_CHANNEL);
  }
  return previewSyncChannel;
}

function broadcastPreviewStateChange(scope: string): void {
  const evt: StateChangedEvent = { scope };
  previewStateChangedListeners.forEach((fn) => fn(evt));
  try {
    getPreviewBroadcastChannel()?.postMessage({ type: "state-changed", payload: evt });
  } catch {
    // ignore channel errors
  }
}

const previewRunningJobs = new Map<
  string,
  {
    timers: number[];
    cancelled: boolean;
    startedAt: number;
    logLines: string[];
    record: ExecutionRecord;
    stdinHandler?: (input: string) => void;
  }
>();

function safeReadLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWriteLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in sandboxed frames
  }
}

/**
 * Per-resource async FIFO write queue ensuring read-modify-write operations on
 * projects, commands, and chat sessions are strictly serialized in both browser
 * preview and Tauri WebView2.
 */
function createAsyncMutex() {
  let chain: Promise<void> = Promise.resolve();
  return async function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = chain;
    chain = prev.then(() => nextLock);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

const projectsWriteLock = createAsyncMutex();
const commandsWriteLock = createAsyncMutex();
const chatsWriteLock = createAsyncMutex();

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function sanitizeSettingsForStorage(settings: AppSettings): AppSettings {
  return {
    ...settings,
    providers: settings.providers.map((p) => {
      // Never persist legacy encryptedApiKey in settings
      const { encryptedApiKey: _strip, ...clean } = p as typeof p & {
        encryptedApiKey?: string | null;
      };
      return clean;
    }),
  };
}

export const runtimeBridge = {
  isTauri: isTauriRuntime,

  async loadProjects(): Promise<Project[]> {
    if (isTauriRuntime()) {
      return tauriInvoke<Project[]>("get_projects");
    }
    return safeReadLocal<Project[]>(STORAGE_KEYS.projects, []);
  },

  async saveProjects(projects: Project[]): Promise<void> {
    return projectsWriteLock(async () => {
      if (isTauriRuntime()) {
        await tauriInvoke("save_projects", { projects });
        return;
      }
      safeWriteLocal(STORAGE_KEYS.projects, projects);
      broadcastPreviewStateChange("projects");
    });
  },

  async mutateProjects(updater: (current: Project[]) => Project[]): Promise<Project[]> {
    return projectsWriteLock(async () => {
      const current = isTauriRuntime()
        ? await tauriInvoke<Project[]>("get_projects")
        : safeReadLocal<Project[]>(STORAGE_KEYS.projects, []);
      const next = updater(current);
      if (isTauriRuntime()) {
        await tauriInvoke("save_projects", { projects: next });
      } else {
        safeWriteLocal(STORAGE_KEYS.projects, next);
        broadcastPreviewStateChange("projects");
      }
      return next;
    });
  },

  async upsertProjects(incoming: Project[]): Promise<Project[]> {
    return projectsWriteLock(async () => {
      if (isTauriRuntime()) {
        return tauriInvoke<Project[]>("upsert_projects", { projects: incoming });
      }
      const current = safeReadLocal<Project[]>(STORAGE_KEYS.projects, []);
      const next = [...current];
      for (const item of incoming) {
        const idx = next.findIndex((p) => p.id === item.id);
        if (idx >= 0) {
          next[idx] = item;
        } else {
          next.push(item);
        }
      }
      safeWriteLocal(STORAGE_KEYS.projects, next);
      broadcastPreviewStateChange("projects");
      return next;
    });
  },

  async loadCommands(): Promise<CommandItem[]> {
    if (isTauriRuntime()) {
      return tauriInvoke<CommandItem[]>("get_commands");
    }
    return safeReadLocal<CommandItem[]>(STORAGE_KEYS.commands, []);
  },

  async saveCommands(commands: CommandItem[]): Promise<void> {
    return commandsWriteLock(async () => {
      if (isTauriRuntime()) {
        await tauriInvoke("save_commands", { commands });
        return;
      }
      safeWriteLocal(STORAGE_KEYS.commands, commands);
      broadcastPreviewStateChange("commands");
    });
  },

  async mutateCommands(updater: (current: CommandItem[]) => CommandItem[]): Promise<CommandItem[]> {
    return commandsWriteLock(async () => {
      const current = isTauriRuntime()
        ? await tauriInvoke<CommandItem[]>("get_commands")
        : safeReadLocal<CommandItem[]>(STORAGE_KEYS.commands, []);
      const next = updater(current);
      if (isTauriRuntime()) {
        await tauriInvoke("save_commands", { commands: next });
      } else {
        safeWriteLocal(STORAGE_KEYS.commands, next);
        broadcastPreviewStateChange("commands");
      }
      return next;
    });
  },

  async upsertCommandsBatch(incoming: CommandItem[]): Promise<CommandItem[]> {
    return commandsWriteLock(async () => {
      if (isTauriRuntime()) {
        return tauriInvoke<CommandItem[]>("upsert_commands_batch", { commands: incoming });
      }
      const current = safeReadLocal<CommandItem[]>(STORAGE_KEYS.commands, []);
      const next = [...current];
      for (let i = incoming.length - 1; i >= 0; i--) {
        const item = incoming[i];
        const idx = next.findIndex((c) => c.id === item.id);
        if (idx >= 0) {
          next[idx] = item;
        } else {
          next.unshift(item);
        }
      }
      safeWriteLocal(STORAGE_KEYS.commands, next);
      broadcastPreviewStateChange("commands");
      return next;
    });
  },

  async loadSettings(): Promise<AppSettings> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSettings>("get_settings");
    }
    const defaults = createDefaultSettings();
    const stored = safeReadLocal<Partial<AppSettings>>(STORAGE_KEYS.settings, {});
    const rawProviders =
      stored.providers && stored.providers.length > 0 ? stored.providers : defaults.providers;

    await migrateLegacyPreviewSecrets(rawProviders.map((p) => p.id));

    const providers = rawProviders.map((p) => {
      const { encryptedApiKey: _strip, ...clean } = p as typeof p & {
        encryptedApiKey?: string | null;
      };
      const meta = getPreviewVaultMeta(clean.id);
      if (meta.exists) {
        return {
          ...clean,
          secretStatus: "configured" as const,
          secretHint: meta.hint,
          secretError: null,
        };
      }
      return {
        ...clean,
        secretHint: clean.secretStatus === "configured" ? clean.secretHint ?? null : null,
      };
    });

    return {
      ...defaults,
      ...stored,
      providers,
    };
  },

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const clean = sanitizeSettingsForStorage(settings);
    if (isTauriRuntime()) {
      return tauriInvoke<AppSettings>("save_settings", { settings: clean });
    }
    safeWriteLocal(STORAGE_KEYS.settings, clean);
    broadcastPreviewStateChange("settings");
    return clean;
  },

  async setProviderApiKey(
    providerId: string,
    apiKey: string,
    options?: { allowKeylessLocal?: boolean }
  ): Promise<AppSettings> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSettings>("set_provider_api_key", {
        providerId,
        apiKey,
        allowKeylessLocal: Boolean(options?.allowKeylessLocal),
      });
    }
    const trimmed = apiKey.trim();
    const isConfigured = Boolean(trimmed) || Boolean(options?.allowKeylessLocal);
    const { hint } = await setPreviewVaultSecret(providerId, trimmed);

    const current = await this.loadSettings();
    const updated = sanitizeSettingsForStorage({
      ...current,
      providers: current.providers.map((p) =>
        p.id === providerId
          ? {
              ...p,
              secretStatus: isConfigured ? "configured" : "missing",
              secretHint: hint,
              secretError: null,
            }
          : p
      ),
    });
    safeWriteLocal(STORAGE_KEYS.settings, updated);
    broadcastPreviewStateChange("settings");
    return updated;
  },

  async getProviderDecryptedKey(providerId: string): Promise<string | null> {
    if (isTauriRuntime()) {
      return tauriInvoke<string | null>("get_provider_decrypted_key", { providerId });
    }
    return getPreviewVaultSecret(providerId);
  },

  async loadSession(): Promise<SessionState> {
    if (isTauriRuntime()) {
      return tauriInvoke<SessionState>("get_session_state");
    }
    const defaults = createDefaultSession();
    const stored = safeReadLocal<Partial<SessionState>>(STORAGE_KEYS.session, {});
    return { ...defaults, ...stored };
  },

  async saveSession(session: SessionState): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke("save_session_state", { session });
      return;
    }
    safeWriteLocal(STORAGE_KEYS.session, session);
  },

  async loadChatSessions(): Promise<ChatSessionsFile> {
    if (isTauriRuntime()) {
      return tauriInvoke<ChatSessionsFile>("get_chat_sessions");
    }
    const existing = safeReadLocal<ChatSessionsFile | null>(STORAGE_KEYS.chatSessions, null);
    if (existing && Array.isArray(existing.chats)) {
      return existing;
    }
    // Migrate legacy single-thread session chatMessages if present
    const legacy = safeReadLocal<Partial<SessionState>>(STORAGE_KEYS.session, {});
    if (Array.isArray(legacy.chatMessages) && legacy.chatMessages.length > 0) {
      const firstUser = legacy.chatMessages.find((m) => m.role === "user");
      const title =
        (firstUser?.content?.trim().slice(0, 48) || "Previous Conversation");
      const migrated: ChatSessionsFile = {
        activeChatId: "chat_migrated_1",
        chats: [
          {
            id: "chat_migrated_1",
            title,
            updatedAt: new Date().toISOString(),
            messages: legacy.chatMessages,
          },
        ],
      };
      safeWriteLocal(STORAGE_KEYS.chatSessions, migrated);
      return migrated;
    }
    return { activeChatId: null, chats: [] };
  },

  async upsertChatSession(chat: ChatSession, setActive = true): Promise<ChatSessionsFile> {
    return chatsWriteLock(async () => {
      if (isTauriRuntime()) {
        return tauriInvoke<ChatSessionsFile>("upsert_chat_session", { chat, setActive });
      }
      const data = await this.loadChatSessions();
      const filtered = data.chats.filter((c) => c.id !== chat.id);
      const chats = [chat, ...filtered]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_CHAT_SESSIONS);
      const next: ChatSessionsFile = {
        activeChatId: setActive ? chat.id : data.activeChatId,
        chats,
      };
      safeWriteLocal(STORAGE_KEYS.chatSessions, next);
      broadcastPreviewStateChange("chats");
      return next;
    });
  },

  async deleteChatSession(chatId: string): Promise<ChatSessionsFile> {
    return chatsWriteLock(async () => {
      if (isTauriRuntime()) {
        return tauriInvoke<ChatSessionsFile>("delete_chat_session", { chatId });
      }
      const data = await this.loadChatSessions();
      const chats = data.chats.filter((c) => c.id !== chatId);
      const next: ChatSessionsFile = {
        activeChatId: data.activeChatId === chatId ? (chats[0]?.id ?? null) : data.activeChatId,
        chats,
      };
      safeWriteLocal(STORAGE_KEYS.chatSessions, next);
      broadcastPreviewStateChange("chats");
      return next;
    });
  },

  async setActiveChatSession(activeChatId: string | null): Promise<ChatSessionsFile> {
    return chatsWriteLock(async () => {
      if (isTauriRuntime()) {
        return tauriInvoke<ChatSessionsFile>("set_active_chat_session", { activeChatId });
      }
      const data = await this.loadChatSessions();
      const next: ChatSessionsFile = {
        ...data,
        activeChatId,
      };
      safeWriteLocal(STORAGE_KEYS.chatSessions, next);
      broadcastPreviewStateChange("chats");
      return next;
    });
  },

  async loadExecutions(): Promise<ExecutionRecord[]> {
    if (isTauriRuntime()) {
      return tauriInvoke<ExecutionRecord[]>("get_executions");
    }
    return safeReadLocal<ExecutionRecord[]>(STORAGE_KEYS.executions, []);
  },

  async getExecutionLog(executionId: string): Promise<string> {
    if (isTauriRuntime()) {
      return tauriInvoke<string>("get_execution_log", { executionId, maxBytes: 65536 });
    }
    return localStorage.getItem(`${STORAGE_KEYS.logsPrefix}${executionId}`) ?? "";
  },

  async validatePath(rawPath: string, requireExists = false): Promise<PathValidationResult> {
    if (isTauriRuntime()) {
      return tauriInvoke<PathValidationResult>("validate_path", { rawPath, requireExists });
    }
    return validateLocalPathClient(rawPath);
  },

  async checkGuardrails(commandText: string): Promise<GuardrailCheckResult> {
    if (isTauriRuntime()) {
      return tauriInvoke<GuardrailCheckResult>("check_guardrails", { commandText });
    }
    return checkCommandGuardrails(commandText);
  },

  async listAvailableEngines(): Promise<EngineInfo[]> {
    if (isTauriRuntime()) {
      return tauriInvoke<EngineInfo[]>("list_available_engines");
    }
    return [
      { engine: "powershell", label: "PowerShell", available: true, binaryPath: "pwsh.exe", version: "7.4.6" },
      { engine: "cmd", label: "CMD", available: true, binaryPath: "C:\\Windows\\System32\\cmd.exe", version: "10.0.22631" },
      { engine: "python", label: "Python", available: true, binaryPath: "python.exe", version: "3.12.7" },
      { engine: "linux", label: "Linux (WSL / Git Bash)", available: true, binaryPath: "wsl.exe", version: "Ubuntu 24.04" },
      { engine: "git", label: "Git", available: true, binaryPath: "git.exe", version: "2.47.0.windows.1" },
    ];
  },

  async getStorageRoot(): Promise<string> {
    if (isTauriRuntime()) {
      return tauriInvoke<string>("get_storage_root");
    }
    return "%LocalAppData%\\OmniCommand";
  },

  async revealMainWindow(): Promise<boolean> {
    if (!isTauriRuntime()) {
      return false;
    }
    try {
      return await tauriInvoke<boolean>("reveal_main_window");
    } catch {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        await win.unminimize().catch(() => {});
        await win.show();
        await win.setFocus().catch(() => {});
      } catch {
        // ignore if already visible
      }
      return false;
    }
  },

  async toggleLauncherWindow(): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke("toggle_launcher_window");
    }
  },

  async hideLauncherWindow(): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke("hide_launcher_window");
    }
  },

  async setLauncherHeight(height: number): Promise<void> {
    if (!isTauriRuntime()) return;
    const clamped = Math.max(160, Math.min(560, Math.round(height)));
    try {
      await tauriInvoke("set_launcher_height", { height: clamped });
    } catch {
      try {
        const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
        await getCurrentWindow().setSize(new LogicalSize(680, clamped));
      } catch {
        // ignore resize errors
      }
    }
  },

  async openMainStudio(opts?: {
    chatId?: string | null;
    executionId?: string | null;
  }): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke("open_main_studio", {
        chatId: opts?.chatId ?? null,
        executionId: opts?.executionId ?? null,
      });
      return;
    }
    const payload: FocusStudioEvent = {
      chatId: opts?.chatId ?? null,
      executionId: opts?.executionId ?? null,
    };
    previewFocusStudioListeners.forEach((fn) => fn(payload));
    try {
      getPreviewBroadcastChannel()?.postMessage({ type: "focus-studio", payload });
    } catch {
      // ignore
    }
    // If opened directly via ?window=launcher in browser preview, navigate to main view
    if (isLauncherWindowContext()) {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete("window");
      if (opts?.chatId) nextUrl.searchParams.set("chat", opts.chatId);
      if (opts?.executionId) nextUrl.searchParams.set("exec", opts.executionId);
      window.location.href = nextUrl.toString();
    }
  },

  async consumePendingStudioFocus(): Promise<FocusStudioEvent | null> {
    if (isTauriRuntime()) {
      return tauriInvoke<FocusStudioEvent | null>("consume_pending_studio_focus");
    }
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const chatId = params.get("chat");
      const executionId = params.get("exec");
      if (chatId || executionId) {
        params.delete("chat");
        params.delete("exec");
        const cleanSearch = params.toString();
        const nextPath = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ""}`;
        window.history.replaceState({}, "", nextPath);
        return { chatId, executionId };
      }
    }
    return null;
  },

  async subscribeStateChanged(onChange: StateChangedListener): Promise<() => void> {
    if (isTauriRuntime()) {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen<StateChangedEvent>("omnicommand:state-changed", (e) =>
        onChange(e.payload)
      );
      return () => unlisten();
    }

    previewStateChangedListeners.add(onChange);
    const channel = getPreviewBroadcastChannel();
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "state-changed" && e.data.payload) {
        onChange(e.data.payload as StateChangedEvent);
      }
    };
    const onStorage = () => onChange({ scope: "all" });
    channel?.addEventListener("message", onMessage);
    window.addEventListener("storage", onStorage);
    return () => {
      previewStateChangedListeners.delete(onChange);
      channel?.removeEventListener("message", onMessage);
      window.removeEventListener("storage", onStorage);
    };
  },

  async subscribeFocusStudio(onFocus: FocusStudioListener): Promise<() => void> {
    if (isTauriRuntime()) {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen<FocusStudioEvent>("omnicommand:focus-studio", (e) =>
        onFocus(e.payload)
      );
      return () => unlisten();
    }

    previewFocusStudioListeners.add(onFocus);
    const channel = getPreviewBroadcastChannel();
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "focus-studio" && e.data.payload) {
        onFocus(e.data.payload as FocusStudioEvent);
      }
    };
    channel?.addEventListener("message", onMessage);
    return () => {
      previewFocusStudioListeners.delete(onFocus);
      channel?.removeEventListener("message", onMessage);
    };
  },

  async subscribeLauncherShown(onShown: () => void): Promise<() => void> {
    if (isTauriRuntime()) {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen("omnicommand:launcher-shown", () => onShown());
      return () => unlisten();
    }
    return () => {};
  },

  async inspectWorkspaceFiles(params: {
    basePath: string;
    manifestFile?: string;
    projectName?: string;
    defaultEngine?: EngineType;
  }): Promise<WorkspaceInspectionResult> {
    const check = await this.validatePath(params.basePath, true);
    if (!check.valid) {
      throw new Error(check.blockedReason ?? "Invalid or blocked project basePath.");
    }
    const canonicalBase = check.canonicalPath ?? params.basePath.trim();

    const requested = params.manifestFile?.trim();
    if (requested) {
      if (requested.includes("..") || requested.includes("/") || requested.includes("\\")) {
        throw new Error(
          "Path escapes project basePath: manifestFile must be a top-level filename without path traversal."
        );
      }
      if (isBlockedSecretFilename(requested)) {
        throw new Error(
          `Access denied: "${requested}" is blocked by secret-file guardrails (.env*, *.pem, *.key, id_rsa, credentials*, settings.json, secrets.vault.json).`
        );
      }
      if (!isAllowedManifestFilename(requested)) {
        throw new Error(
          `Unsupported manifest "${requested}". Allowed manifests: package.json, Cargo.toml, pyproject.toml, requirements.txt, Makefile, docker-compose.yml, README.md.`
        );
      }
    }

    if (isTauriRuntime()) {
      return tauriInvoke<WorkspaceInspectionResult>("inspect_workspace_files", {
        basePath: canonicalBase,
        manifestFile: requested ?? null,
      });
    }

    return simulatePreviewWorkspaceInspection({
      basePath: canonicalBase,
      manifestFile: requested,
      projectName: params.projectName,
      defaultEngine: params.defaultEngine,
    });
  },

  async pickFolderNative(options?: {
    title?: string;
    defaultPath?: string;
  }): Promise<FolderPickResult> {
    if (isTauriRuntime()) {
      // Pause launcher blur auto-hide while the native Windows folder picker dialog is open
      await tauriInvoke("set_picking_folder", { picking: true }).catch(() => {});
      try {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const selected = await open({
          directory: true,
          multiple: false,
          title: options?.title ?? "Select Folder",
          ...(options?.defaultPath ? { defaultPath: options.defaultPath } : {}),
        });
        if (typeof selected !== "string" || !selected.trim()) {
          return { path: null, cancelled: true };
        }
        const check = await this.validatePath(selected, false);
        return { path: check.canonicalPath ?? selected };
      } finally {
        await tauriInvoke("set_picking_folder", { picking: false }).catch(() => {});
      }
    }

    // Browser preview: use File System Access API when supported & permitted
    if (typeof window !== "undefined" && typeof window.showDirectoryPicker === "function") {
      try {
        const handle = await window.showDirectoryPicker({ mode: "read" });
        const folderName = handle?.name?.trim();
        if (!folderName) {
          return { path: null, cancelled: true };
        }

        let basePrefix = "C:\\Users\\Dev";
        const current = options?.defaultPath?.trim();
        if (current && /^[a-zA-Z]:[\\/]/.test(current)) {
          const normalized = current.replace(/\//g, "\\").replace(/\\+$/, "");
          const parts = normalized.split("\\");
          if (parts.length >= 2) {
            basePrefix = parts.slice(0, -1).join("\\");
          }
        }

        const candidate = `${basePrefix}\\${folderName}`;
        const check = validateLocalPathClient(candidate);
        return {
          path: check.canonicalPath ?? candidate,
          notice:
            "Browser sandbox only exposes the folder name—verify the parent Windows path above or run in the desktop app for full native paths.",
        };
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return { path: null, cancelled: true };
        }
        return {
          path: null,
          notice:
            "Browser preview restricts native folder dialogs inside embedded frames. Type or paste a Windows path directly (native picker works automatically in the Tauri desktop app).",
        };
      }
    }

    return {
      path: null,
      notice:
        "This browser does not support showDirectoryPicker(). Type or paste a Windows path directly (native picker works automatically in the Tauri desktop app).",
    };
  },

  async subscribeExecutionEvents(
    onOutput: OutputListener,
    onFinished: FinishedListener
  ): Promise<() => void> {
    if (isTauriRuntime()) {
      const { listen } = await import("@tauri-apps/api/event");
      const unlistenOut = await listen<OutputBatchEvent>("execution:output", (e) => onOutput(e.payload));
      const unlistenFin = await listen<ExecutionFinishedEvent>("execution:finished", (e) =>
        onFinished(e.payload)
      );
      return () => {
        unlistenOut();
        unlistenFin();
      };
    }

    previewOutputListeners.add(onOutput);
    previewFinishedListeners.add(onFinished);
    return () => {
      previewOutputListeners.delete(onOutput);
      previewFinishedListeners.delete(onFinished);
    };
  },

  async runCommand(params: {
    engine: EngineType;
    commandText: string;
    basePath: string;
    commandId: string | null;
    projectId: string | null;
    triggeredBy: "user" | "ai";
    timeoutSec: number;
    launchMode?: LaunchMode;
  }): Promise<ExecutionRecord> {
    const guardrail = await this.checkGuardrails(params.commandText);
    if (guardrail.blocked) {
      throw new Error(guardrail.reason ?? "Blocked by security guardrails.");
    }

    const pathCheck = await this.validatePath(params.basePath, true);
    if (!pathCheck.valid) {
      throw new Error(pathCheck.blockedReason ?? "Invalid execution basePath.");
    }

    const { mode: effectiveLaunchMode } = resolveEffectiveLaunchMode(
      params.commandText,
      params.launchMode,
      params.launchMode === "captured"
    );

    if (isTauriRuntime()) {
      return tauriInvoke<ExecutionRecord>("run_command", {
        engine: params.engine,
        commandText: params.commandText,
        basePath: pathCheck.canonicalPath ?? params.basePath,
        commandId: params.commandId,
        projectId: params.projectId,
        triggeredBy: params.triggeredBy,
        launchMode: effectiveLaunchMode,
      });
    }

    return runPreviewSandboxCommand({
      ...params,
      launchMode: effectiveLaunchMode,
      basePath: pathCheck.canonicalPath ?? params.basePath,
    });
  },

  async stopExecution(executionId: string): Promise<boolean> {
    if (isTauriRuntime()) {
      return tauriInvoke<boolean>("stop_execution", { executionId });
    }
    const job = previewRunningJobs.get(executionId);
    if (!job) return false;
    job.cancelled = true;
    job.timers.forEach((t) => window.clearTimeout(t));
    previewRunningJobs.delete(executionId);

    const now = new Date().toISOString();
    const killMsg = "\x1b[33m[Process Tree Terminated via Job Object / taskkill /F /T]\x1b[0m";
    job.logLines.push("[Process Tree Terminated]");
    emitPreviewBatch(executionId, [{ stream: "system", text: killMsg, timestamp: now }]);

    const durationMs = Date.now() - job.startedAt;
    finalizePreviewExecution(job.record, "killed", -1, durationMs, job.logLines);
    return true;
  },

  async sendStdin(executionId: string, input: string): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke("send_execution_stdin", { executionId, input });
      return;
    }
    const job = previewRunningJobs.get(executionId);
    if (!job) throw new Error("No active running process for stdin.");
    const now = new Date().toISOString();
    job.logLines.push(`> ${input}`);
    emitPreviewBatch(executionId, [{ stream: "system", text: `\x1b[90mstdin >\x1b[0m ${input}`, timestamp: now }]);
    job.stdinHandler?.(input);
  },
};

function emitPreviewBatch(
  executionId: string,
  chunks: Array<{ stream: "stdout" | "stderr" | "system"; text: string; timestamp: string }>
) {
  const evt: OutputBatchEvent = { executionId, chunks };
  previewOutputListeners.forEach((fn) => fn(evt));
}

function finalizePreviewExecution(
  record: ExecutionRecord,
  status: ExecutionRecord["status"],
  exitCode: number | null,
  durationMs: number,
  logLines: string[]
) {
  const updated: ExecutionRecord = { ...record, status, exitCode, durationMs };
  const list = safeReadLocal<ExecutionRecord[]>(STORAGE_KEYS.executions, []);
  const next = [updated, ...list.filter((r) => r.id !== record.id)].slice(0, 500);
  safeWriteLocal(STORAGE_KEYS.executions, next);
  try {
    localStorage.setItem(`${STORAGE_KEYS.logsPrefix}${record.id}`, logLines.join("\n"));
  } catch {
    // ignore quota
  }

  const finEvt: ExecutionFinishedEvent = {
    executionId: record.id,
    status,
    exitCode,
    durationMs,
  };
  previewFinishedListeners.forEach((fn) => fn(finEvt));
}

/**
 * Interactive browser preview multi-engine runner with detached GUI launch
 * simulation, ~40ms batched ANSI streaming, stdin echo, and Kill Process Tree.
 */
function runPreviewSandboxCommand(params: {
  engine: EngineType;
  commandText: string;
  basePath: string;
  commandId: string | null;
  projectId: string | null;
  triggeredBy: "user" | "ai";
  timeoutSec: number;
  launchMode: LaunchMode;
}): ExecutionRecord {
  const id = `exec_${crypto.randomUUID().slice(0, 10)}`;
  const startedAt = new Date().toISOString();

  if (params.launchMode === "detached") {
    const fakePid = Math.floor(12000 + Math.random() * 48000);
    const launchMsg = `Launched detached process (PID ${fakePid}) in ${params.basePath} [DETACHED_PROCESS | Stdio::null]`;
    const record: ExecutionRecord = {
      id,
      commandId: params.commandId,
      projectId: params.projectId,
      engine: params.engine,
      commandText: params.commandText,
      basePath: params.basePath,
      launchMode: "detached",
      status: "completed",
      exitCode: 0,
      durationMs: 42,
      triggeredBy: params.triggeredBy,
      logFilePath: `%LocalAppData%\\OmniCommand\\logs\\${id}.log`,
      startedAt,
    };

    const existing = safeReadLocal<ExecutionRecord[]>(STORAGE_KEYS.executions, []);
    safeWriteLocal(STORAGE_KEYS.executions, [record, ...existing].slice(0, 500));

    window.setTimeout(() => {
      const now = new Date().toISOString();
      emitPreviewBatch(id, [{ stream: "system", text: `\x1b[32m✓\x1b[0m ${launchMsg}`, timestamp: now }]);
      finalizePreviewExecution(record, "completed", 0, 42, [launchMsg]);
    }, 20);

    return record;
  }

  const record: ExecutionRecord = {
    id,
    commandId: params.commandId,
    projectId: params.projectId,
    engine: params.engine,
    commandText: params.commandText,
    basePath: params.basePath,
    launchMode: "captured",
    status: "running",
    exitCode: null,
    durationMs: 0,
    triggeredBy: params.triggeredBy,
    logFilePath: `%LocalAppData%\\OmniCommand\\logs\\${id}.log`,
    startedAt,
  };

  const existing = safeReadLocal<ExecutionRecord[]>(STORAGE_KEYS.executions, []);
  safeWriteLocal(STORAGE_KEYS.executions, [record, ...existing].slice(0, 500));

  const plan = buildPreviewExecutionPlan(params.engine, params.commandText, params.basePath);
  const startedMs = Date.now();
  const job = {
    timers: [] as number[],
    cancelled: false,
    startedAt: startedMs,
    logLines: [] as string[],
    record,
    stdinHandler: (input: string) => {
      const ts = new Date().toISOString();
      const reply = `Received input: "${input}"`;
      job.logLines.push(reply);
      emitPreviewBatch(id, [{ stream: "stdout", text: reply, timestamp: ts }]);
    },
  };
  previewRunningJobs.set(id, job);

  let delay = 40;
  for (const batch of plan.batches) {
    const t = window.setTimeout(() => {
      if (job.cancelled) return;
      const now = new Date().toISOString();
      const chunks = batch.lines.map((l) => {
        job.logLines.push(l.text.replace(/\x1b\[[0-9;]*m/g, ""));
        return { stream: l.stream, text: l.text, timestamp: now };
      });
      emitPreviewBatch(id, chunks);
    }, delay);
    job.timers.push(t);
    delay += batch.delayAfterMs;
  }

  const finishTimer = window.setTimeout(() => {
    if (job.cancelled) return;
    previewRunningJobs.delete(id);
    const durationMs = Date.now() - startedMs;
    finalizePreviewExecution(
      record,
      plan.exitCode === 0 ? "completed" : "failed",
      plan.exitCode,
      durationMs,
      job.logLines
    );
  }, delay + 30);
  job.timers.push(finishTimer);

  const timeoutTimer = window.setTimeout(() => {
    if (!previewRunningJobs.has(id)) return;
    void runtimeBridge.stopExecution(id);
  }, Math.max(5, params.timeoutSec) * 1000);
  job.timers.push(timeoutTimer);

  return record;
}

interface PreviewBatch {
  delayAfterMs: number;
  lines: Array<{ stream: "stdout" | "stderr" | "system"; text: string }>;
}

function buildPreviewExecutionPlan(
  engine: EngineType,
  rawCmd: string,
  basePath: string
): { batches: PreviewBatch[]; exitCode: number } {
  const cmd = rawCmd.trim();
  const lower = cmd.toLowerCase();

  if (lower.includes("--stress") || lower.startsWith("seq ") || lower.includes("range(500")) {
    const batches: PreviewBatch[] = [];
    for (let b = 0; b < 25; b++) {
      const lines: Array<{ stream: "stdout" | "stderr" | "system"; text: string }> = [];
      for (let i = 1; i <= 40; i++) {
        const lineNum = b * 40 + i;
        lines.push({
          stream: "stdout",
          text: `\x1b[90m[${String(lineNum).padStart(4, "0")}]\x1b[0m Compiling module target_${lineNum}.rs \x1b[32mok\x1b[0m`,
        });
      }
      batches.push({ delayAfterMs: 40, lines });
    }
    batches.push({
      delayAfterMs: 40,
      lines: [{ stream: "stdout", text: `\x1b[32m✓ Streamed 1,000 lines in 40ms batches (DOM virtualized)\x1b[0m` }],
    });
    return { batches, exitCode: 0 };
  }

  if (
    lower.startsWith("ping ") ||
    lower.includes("--watch") ||
    lower.includes("sleep") ||
    lower.includes("start-sleep") ||
    lower.includes("dev")
  ) {
    const batches: PreviewBatch[] = [
      {
        delayAfterMs: 650,
        lines: [
          { stream: "system", text: `\x1b[90m[${engine}] cwd: ${basePath} (CREATE_NO_WINDOW, UTF-8)\x1b[0m` },
          { stream: "stdout", text: `Process running — open another tab to run parallel commands, or click Kill Process Tree...` },
        ],
      },
    ];
    for (let i = 1; i <= 12; i++) {
      batches.push({
        delayAfterMs: 900,
        lines: [
          {
            stream: "stdout",
            text: `\x1b[36mheartbeat #${i}\x1b[0m  reply=127.0.0.1  time=${(1.1 + (i % 4) * 0.3).toFixed(1)}ms`,
          },
        ],
      });
    }
    return { batches, exitCode: 0 };
  }

  if (
    lower.includes("fail") ||
    lower.includes("error") ||
    lower.includes("exit 1") ||
    lower.includes("nonexistent") ||
    lower.includes("broken") ||
    lower.includes("missing_module")
  ) {
    if (engine === "python") {
      return {
        exitCode: 1,
        batches: [
          {
            delayAfterMs: 90,
            lines: [
              { stream: "system", text: `\x1b[90m[python -u] cwd: ${basePath}\x1b[0m` },
              { stream: "stderr", text: `\x1b[31mTraceback (most recent call last):\x1b[0m` },
              { stream: "stderr", text: `  File "<string>", line 1, in <module>` },
              {
                stream: "stderr",
                text: `\x1b[31mModuleNotFoundError: No module named 'nonexistent_pkg'\x1b[0m`,
              },
            ],
          },
        ],
      };
    }
    return {
      exitCode: 1,
      batches: [
        {
          delayAfterMs: 80,
          lines: [
            { stream: "system", text: `\x1b[90m[${engine}] cwd: ${basePath}\x1b[0m` },
            { stream: "stdout", text: `Executing: ${cmd}` },
            {
              stream: "stderr",
              text: `\x1b[31mERR! Command failed with exit code 1 (ENOENT / missing dependency or invalid target).\x1b[0m`,
            },
            {
              stream: "stderr",
              text: `\x1b[33mHint:\x1b[0m Click "Explain Error" to inspect this execution trace with AI.`,
            },
          ],
        },
      ],
    };
  }

  if (engine === "git" || lower.startsWith("git ")) {
    if (lower.includes("status")) {
      return {
        exitCode: 0,
        batches: [
          {
            delayAfterMs: 70,
            lines: [
              { stream: "system", text: `\x1b[90m[git] cwd: ${basePath}\x1b[0m` },
              { stream: "stdout", text: `On branch \x1b[32mmain\x1b[0m` },
              { stream: "stdout", text: `Your branch is up to date with 'origin/main'.` },
              { stream: "stdout", text: `nothing to commit, working tree clean` },
            ],
          },
        ],
      };
    }
    if (lower.includes("log")) {
      return {
        exitCode: 0,
        batches: [
          {
            delayAfterMs: 70,
            lines: [
              { stream: "system", text: `\x1b[90m[git] cwd: ${basePath}\x1b[0m` },
              { stream: "stdout", text: `\x1b[33m9f4a21c\x1b[0m feat: add detached launches & multi-terminal tabs` },
              { stream: "stdout", text: `\x1b[33m4c1d88a\x1b[0m security: isolate secrets.vault.json with DPAPI v2 entropy` },
              { stream: "stdout", text: `\x1b[33m1b9e02f\x1b[0m feat: standalone Quick Launcher with inline AI assistant` },
            ],
          },
        ],
      };
    }
  }

  if (lower.startsWith("echo ") || lower.startsWith("write-output ")) {
    const msg = cmd.replace(/^(echo|write-output)\s+/i, "").replace(/^["']|["']$/g, "");
    return {
      exitCode: 0,
      batches: [
        {
          delayAfterMs: 50,
          lines: [
            { stream: "system", text: `\x1b[90m[${engine}] cwd: ${basePath}\x1b[0m` },
            { stream: "stdout", text: msg },
          ],
        },
      ],
    };
  }

  if (lower === "dir" || lower === "ls" || lower === "get-childitem" || lower === "gci") {
    return {
      exitCode: 0,
      batches: [
        {
          delayAfterMs: 70,
          lines: [
            { stream: "system", text: `\x1b[90m[${engine}] Directory: ${basePath}\x1b[0m` },
            { stream: "stdout", text: `\x1b[34mMode                 LastWriteTime         Length Name\x1b[0m` },
            { stream: "stdout", text: `d-----        2026-12-07   11:10                src` },
            { stream: "stdout", text: `d-----        2026-12-07   11:10                src-tauri` },
            { stream: "stdout", text: `-a----        2026-12-07   11:14           1420 package.json` },
            { stream: "stdout", text: `-a----        2026-12-07   11:15           4096 README.md` },
          ],
        },
      ],
    };
  }

  if (lower.startsWith("npm ") || lower.startsWith("pnpm ") || lower.startsWith("cargo ")) {
    return {
      exitCode: 0,
      batches: [
        {
          delayAfterMs: 120,
          lines: [
            { stream: "system", text: `\x1b[90m[${engine}] cwd: ${basePath} (UTF-8)\x1b[0m` },
            { stream: "stdout", text: `\x1b[36m>\x1b[0m ${cmd}` },
          ],
        },
        {
          delayAfterMs: 180,
          lines: [
            { stream: "stdout", text: `Resolving workspace targets...` },
            { stream: "stdout", text: `Building modules cleanly (0 warnings, 0 errors)` },
          ],
        },
        {
          delayAfterMs: 80,
          lines: [{ stream: "stdout", text: `\x1b[32m✓ Completed successfully\x1b[0m` }],
        },
      ],
    };
  }

  return {
    exitCode: 0,
    batches: [
      {
        delayAfterMs: 60,
        lines: [
          { stream: "system", text: `\x1b[90m[${engine}] cwd: ${basePath} (CREATE_NO_WINDOW, UTF-8)\x1b[0m` },
          { stream: "stdout", text: `\x1b[32m✓\x1b[0m Executed "${cmd}"` },
        ],
      },
    ],
  };
}

const ALLOWED_MANIFEST_SET = new Set([
  "package.json",
  "cargo.toml",
  "pyproject.toml",
  "requirements.txt",
  "makefile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "readme.md",
]);

function isBlockedSecretFilename(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower.startsWith(".env") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.startsWith("id_rsa") ||
    lower.startsWith("id_ed25519") ||
    lower.startsWith("credentials") ||
    lower === "settings.json" ||
    lower === "secrets.vault.json"
  );
}

function isAllowedManifestFilename(name: string): boolean {
  return ALLOWED_MANIFEST_SET.has(name.trim().toLowerCase());
}

function simulatePreviewWorkspaceInspection(params: {
  basePath: string;
  manifestFile?: string;
  projectName?: string;
  defaultEngine?: EngineType;
}): WorkspaceInspectionResult {
  const slugSource = (params.projectName || params.basePath.split(/[\\/]/).filter(Boolean).pop() || "workspace")
    .toLowerCase();
  const slug = slugSource.replace(/[^a-z0-9-_]+/g, "-") || "workspace";
  const hint = `${slugSource} ${params.basePath.toLowerCase()}`;

  const isPython =
    params.defaultEngine === "python" ||
    /\b(py|python|fastapi|django|flask|ml|ai|data)\b/.test(hint);
  const isRust = /\b(rust|cargo|tauri|cli|rs)\b/.test(hint);
  const isDocker = /\b(docker|infra|ops|compose|k8s|deploy)\b/.test(hint);

  const files: Record<string, string> = {};
  const entries: WorkspaceFileEntry[] = [
    { name: "src", kind: "dir", readableManifest: false },
  ];

  if (isPython) {
    entries.push(
      { name: "tests", kind: "dir", readableManifest: false },
      { name: "pyproject.toml", kind: "file", readableManifest: true },
      { name: "requirements.txt", kind: "file", readableManifest: true },
      { name: "README.md", kind: "file", readableManifest: true },
      { name: ".env", kind: "file", readableManifest: false, blockedSecret: true }
    );
    files["pyproject.toml"] = [
      `[project]`,
      `name = "${slug}"`,
      `version = "0.1.0"`,
      `requires-python = ">=3.11"`,
      `dependencies = ["fastapi", "uvicorn", "pydantic"]`,
      ``,
      `[tool.pytest.ini_options]`,
      `testpaths = ["tests"]`,
      ``,
      `[tool.ruff]`,
      `line-length = 100`,
    ].join("\n");
    files["requirements.txt"] = "fastapi>=0.115.0\nuvicorn[standard]>=0.32.0\npytest>=8.3.0\nruff>=0.8.0\n";
    files["readme.md"] = `# ${params.projectName || slug}\n\nPython service workspace.\n\n- Run dev server: \`uvicorn src.main:app --reload\`\n- Run tests: \`pytest -q\`\n- Lint: \`ruff check .\`\n`;
  } else if (isRust) {
    entries.push(
      { name: "Cargo.toml", kind: "file", readableManifest: true },
      { name: "Makefile", kind: "file", readableManifest: true },
      { name: "README.md", kind: "file", readableManifest: true }
    );
    files["cargo.toml"] = [
      `[package]`,
      `name = "${slug}"`,
      `version = "0.1.0"`,
      `edition = "2021"`,
      ``,
      `[dependencies]`,
      `serde = { version = "1", features = ["derive"] }`,
      `tokio = { version = "1", features = ["full"] }`,
    ].join("\n");
    files["makefile"] = "build:\n\tcargo build --release\n\ntest:\n\tcargo test\n\nlint:\n\tcargo clippy -- -D warnings\n";
    files["readme.md"] = `# ${params.projectName || slug}\n\nRust workspace.\n\n- Build: \`cargo build\`\n- Test: \`cargo test\`\n- Lint: \`cargo clippy\`\n`;
  } else {
    entries.push(
      { name: "public", kind: "dir", readableManifest: false },
      { name: "package.json", kind: "file", readableManifest: true },
      { name: "README.md", kind: "file", readableManifest: true },
      { name: ".env.local", kind: "file", readableManifest: false, blockedSecret: true }
    );
    if (isDocker) {
      entries.push({ name: "docker-compose.yml", kind: "file", readableManifest: true });
      files["docker-compose.yml"] = `services:\n  app:\n    build: .\n    ports:\n      - "3000:3000"\n  redis:\n    image: redis:7-alpine\n`;
    }
    files["package.json"] = JSON.stringify(
      {
        name: slug,
        version: "1.0.0",
        private: true,
        scripts: {
          dev: "vite --port 3000",
          build: "tsc && vite build",
          lint: "eslint . --max-warnings=0",
          test: "vitest run",
          typecheck: "tsc --noEmit",
        },
        dependencies: {
          react: "^19.0.0",
          "react-dom": "^19.0.0",
        },
        devDependencies: {
          typescript: "^5.7.0",
          vite: "^6.0.0",
          vitest: "^3.0.0",
        },
      },
      null,
      2
    );
    files["readme.md"] = `# ${params.projectName || slug}\n\nTypeScript/Vite project.\n\n- Dev: \`npm run dev\`\n- Build: \`npm run build\`\n- Test: \`npm test\`\n- Typecheck: \`npm run typecheck\`\n`;
  }

  let manifest: WorkspaceInspectionResult["manifest"] = null;
  if (params.manifestFile) {
    const key = params.manifestFile.trim().toLowerCase();
    const raw = files[key];
    if (!raw) {
      throw new Error(
        `Manifest "${params.manifestFile}" was not found in ${params.basePath}. Available readable manifests: ${entries
          .filter((e) => e.readableManifest)
          .map((e) => e.name)
          .join(", ") || "none"}.`
      );
    }
    const stripped = raw.replace(/^\uFEFF/, "");
    const truncated = stripped.length > 8192;
    manifest = {
      filename: params.manifestFile.trim(),
      content: truncated ? stripped.slice(0, 8192) : stripped,
      truncated,
    };
  }

  return {
    basePath: params.basePath,
    entries,
    manifest,
    simulated: true,
  };
}
