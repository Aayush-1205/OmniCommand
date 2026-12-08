# Upgrade Plan — OmniCommand v2 (Detached Launch, Multi-Terminal, Secret Vault, & Standalone AI Launcher)

Based on a direct audit of `src-tauri/src/runner/mod.rs`, `src-tauri/src/security/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/tauri.conf.json`, and `src/components/launcher/QuickLauncher.tsx`, here is the complete architectural plan, edge-case analysis, and concrete solutions for all five upgrades.

## Pillar 1: Detached GUI / IDE Launches (`code .`, `antigravity-ide .`)

### Why It Happens Right Now

In `src-tauri/src/runner/mod.rs`:

1. Every command spawns with `Stdio::piped()` (`stdin`, `stdout`, `stderr`) and is attached to a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.

2. When you run `code .` or `antigravity-ide .`, the CLI launcher spawns the IDE's GUI process, which **inherits the pipe handles** and stays inside the **Job Object**. As a result, `chunk_rx` stays open until you close the IDE (making OmniCommand think it's still running forever), and clicking **Kill Process Tree** terminates the Job Object—killing the IDE you just opened.

### Solution

1. **Add `launchMode: "captured" | "detached"`** to `CommandItem` (default `"captured"`) and a quick toggle in the Ad-Hoc bar + Command Modal.

2. **Smart Auto-Detection Heuristic (with Override):**

   * Detect known GUI/IDE launchers (`code`, `antigravity-ide`, `cursor`, `windsurf`, `explorer`, `notepad`, `start `, `wt `, `subl`, `idea`, `devenv`) and either auto-launch in `"detached"` mode or prompt once / show a `Detached` badge next to `Run`.

3. **Rust Detached Spawner (`spawn_detached` in `runner/mod.rs`):**

   * Spawn with `CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS` (`0x00000200 | 0x00000008`) and **`Stdio::null()`**—and **do NOT** attach to `attach_to_kill_on_close_job`.

   * Wait up to `500 ms` (`try_wait`) only to catch immediate launch errors (e.g., `"command not found"` or non-zero immediate wrapper exit). If still running or wrapper exited `0`, immediately mark `ExecutionRecord` as `completed` (`"Launched detached process (PID ...)"`) so OmniCommand never hangs and never kills the IDE.

4. **Pipe-Drain Grace Period for Captured Commands:**

   * Even in `"captured"` mode, once `child.wait()` finishes, give `batch_task` a **250 ms drain timeout** instead of waiting indefinitely on `chunk_rx`—so if a captured script happens to spawn a background child that inherited stdout, OmniCommand still finishes cleanly.

## Pillar 2: Multi-Terminal Tabs (Parallel Command Execution)

### Current Bottleneck

`ProcessRunner` in Rust already supports concurrent processes (`HashMap<String, RunningProcess>` keyed by `exec_id`), but the frontend `EmbeddedConsole.tsx` and `useOmniStore.ts` only display a single active console stream.

### Solution

1. **Tabbed Terminal State (`consoleTabs[]` in `useOmniStore.ts`):**

   * Each tab stores `{ tabId, title, projectId, basePath, engine, executionId, status, outputLines[], isDetached }`.

   * Tab bar inside `EmbeddedConsole.tsx` shows each tab with a compact status dot (pulsing blue = running, green = exit `0`, red = failed), close `×` button, and a **`+` New Terminal** button.

2. **Smart Concurrency Routing:**

   * **If active tab is idle or finished:** Running a command reuses the active tab (keeps clutter low).

   * **If active tab is currently `running`:** Running a second command **automatically spawns a new Terminal tab** (`Terminal 2`) and focuses it—zero waiting for the first command to finish.

   * **Explicit Option:** Right-click / dropdown on `Run` (`Run in New Terminal`) always opens a fresh tab.

3. **IPC Event Routing:**

   * `execution:output` and `execution:finished` already include `executionId`. Route incoming chunks to `tab.executionId === event.executionId` so multiple running terminals stream simultaneously without cross-talk.

### Edge Cases & Fixes

* **Closing a Tab While Still Running:** If a user clicks `×` on a `running` tab, show a compact inline confirm (`"Process still running — Kill & Close or Keep in Background?"`) so processes aren't silently orphaned.

* **Memory Cap Across Many Tabs:** Cap each tab's in-memory `outputLines` at `5,000` lines (full logs remain on disk in `logs/<exec_id>.log`).

## Pillar 3: Hardened Secret & API Key Encryption

### Current Gaps Found in Audit

1. `security/mod.rs` uses Windows DPAPI (`CryptProtectData`), **but** without app-specific entropy (`pOptionalEntropy`), and encrypted blobs live inside `settings.json` alongside general UI settings.

2. In browser preview (`bridge.ts`), keys are stored in `localStorage` in **plaintext**.

3. Passing `encryptedApiKey` inside `AppSettings` to the React UI risks accidental overwrites when saving unrelated settings.

### Solution

1. **Dedicated `secrets.vault.json` (Backend-Only):**

   * Move all encrypted API keys out of `settings.json` into `%LocalAppData%\OmniCommand\secrets.vault.json`.

   * Never send encrypted blobs or plaintext keys to the frontend in `get_settings`—only send `secretStatus` (`configured` | `missing` | `decrypt_failed`) and a masked hint (e.g., `••••a1b2`).

2. **Upgraded Windows DPAPI + Entropy + Zeroize:**

   * Pass app-specific entropy (`b"OmniCommand-Vault-v2"`) to `CryptProtectData` / `CryptUnprotectData` (`CurrentUser` scope).

   * Wrap decrypted `String`s in `zeroize::Zeroizing<String>` in Rust so plaintext keys are wiped from memory immediately after use.

   * *(Optional Desktop Enhancement)* In `src/ai/agentRunner.ts`, consider proxying Tauri HTTP AI requests or keeping keys scoped strictly in memory during the active request.

3. **Browser Preview Encryption (`SubtleCrypto` AES-GCM):**

   * Encrypt keys stored in browser preview `localStorage` using Web Crypto `AES-GCM` with an app-derived key so raw `sk-...` / `AIza...` keys are never visible as plaintext in DevTools `localStorage`.

## Pillar 4: Standalone PowerToys-Style Quick Launcher (Outside Main App)

### Current Behavior

`src-tauri/tauri.conf.json` defines only a single `"main"` window (`1320×840`). Pressing `Shift+Space` calls `ensure_or_show_main_window(app, true)`, which pops up the entire 1320×840 main app and renders `QuickLauncher` inside it.

### Solution: Dedicated `"launcher"` Tauri `WebviewWindow`

1. **Second Borderless Overlay Window (`tauri.conf.json` / `lib.rs`):**

   * Label: `"launcher"`, URL: `index.html?window=launcher`

   * Properties: `width: 680`, `height: 460` *(dynamic height or transparent backdrop)*, `decorations: false`, `transparent: true`, `alwaysOnTop: true`, `skipTaskbar: true`, `resizable: false`, `visible: false`.

   * **Never** touch or unminimize `"main"` when `Shift+Space` is pressed! Only toggle `"launcher"`.

2. **Multi-Monitor Cursor Positioning:**

   * Before showing `"launcher"`, query the cursor position / active monitor via Tauri (`available_monitors` + cursor position) and center `"launcher"` horizontally in the upper-third of the **active monitor** (just like PowerToys Run / Spotlight).

3. **Auto-Dismiss on Blur (with Modal Guard):**

   * Listen to `WindowEvent::Focused(false)` on `"launcher"` to hide it automatically when clicking away—**unless** a native OS folder picker dialog (`plugin-dialog`) is currently open (use an `AtomicBool` `is_picking_folder` flag so opening Browse doesn't close the launcher!).

4. **Cross-Window State Sync:**

   * Because `"main"` and `"launcher"` are two separate WebView2 instances, both read/write through Rust `AppState` and listen to a lightweight Tauri broadcast event (`omnicommand:state-changed`) whenever projects, commands, or chats update—so both windows stay 100% synchronized.

## Pillar 5: AI Assistant Inside the Standalone Quick Launcher

### Design & Flow

Inside the standalone Quick Launcher (`680px` wide), add a clean two-mode switcher at the top (or `Tab` key): **`Commands`** | **`AI Assistant`**.

1. **Chat Session Selector (New or Continue):**

   * Store named/recent chat sessions in `sessions.json` (`chats: Array<{ id, title, updatedAt, messages[] }>`).

   * In the Quick Launcher's AI header, provide a compact **`<CustomSelect>`** dropdown: **`+ New Chat`** (default) or any recent conversation (`"Explorer PowerShell setup · 5m ago"`) to continue seamlessly.

   * Include a **`↗ Open in Studio`** button that focuses `"main"` on that exact chat thread if the user wants the full console + workspace view.

2. **Compact Launcher AI Experience:**

   * Supports `@Project` / `@Command` mentions, `Streamdown` markdown rendering, inline `ask_user_options` buttons, and inline **Approval Cards** right inside the launcher.

   * If the AI executes a command while `"main"` is hidden, show a compact inline **mini-console output strip** (`Exit 0 · 142ms` + last 5–8 lines + `Open Full Console` button) directly inside the launcher.

   * Dynamically resize `"launcher"` height cleanly (e.g., `180px` when just typing -> `520px` when AI chat/results are active) via `getCurrentWindow().setSize(...)`.

## Critical Edge Cases & Error Prevention Matrix

| \# | Edge Case / Failure Mode | Root Cause | Solution | 
| ----- | ----- | ----- | ----- | 
| 1 | **`code .` / `antigravity-ide .` freezes as "Running" and Kill closes the IDE** | GUI child inherits `Stdio::piped()` and Job Object | Use `DETACHED_PROCESS` + `Stdio::null()`, skip Job Object, and add 250 ms pipe-drain timeout after `child.wait()`. | 
| 2 | **Windows `Shift+Space` steals focus & blurs `"launcher"` immediately** | Opening `"launcher"` while another app has focus or opening Browse dialog triggers `Focused(false)` | Debounce blur-to-hide by `150 ms` after `show()`, and pause auto-hide while `is_picking_folder` is `true`. | 
| 3 | **Transparent frameless window shadow/ghosting on Windows 10** | Windows 10 DWM sometimes clips or leaves artifacts on `transparent: true` windows | Use `shadow: true` on `"launcher"` in Tauri v2, crisp `1px` `#262930` outer border, and `rounded-xl` with `bg-[#111214]` (avoid heavy CSS `backdrop-blur` on Win10). | 
| 4 | **Two WebView2 windows (`main` + `launcher`) out of sync** | Independent Zustand stores in each WebView2 | Rust `ipc` emits `omnicommand:state-changed` on any mutation; both windows re-sync from Rust `store` automatically. | 
| 5 | **AI Chat overwrites between `main` and `launcher`** | Both windows writing to `session.json` concurrently | Key chats by `chatId` in Rust `AtomicJsonStore` and merge/upsert by `chatId` inside the Rust `Mutex`. | 
| 6 | **Multiple terminals running the same long build** | Tab confusion or accidentally killing wrong process | Show truncated command + engine + elapsed timer on each tab; route `stop_execution(execId)` strictly by tab's `executionId`. | 
| 7 | **DPAPI Entropy Change Breaks Existing Keys** | Adding `OMNICOMMAND_DPAPI_V2` entropy won't decrypt old v1 blobs | Try decrypting with v2 entropy first; if it fails, fall back to v1 (no entropy) and silently re-encrypt with v2 on success. | 

<ElicitationsGroup message="Ready to move forward with this v2 upgrade plan?">
<Elicitation label="Generate the AI Studio Prompt for all 5 upgrades" query="The plan looks great—generate the detailed, copy-pasteable AI Studio prompt to implement all 5 upgrades." />
<Elicitation label="Adjust detached app detection or multi-terminal behavior" query="Let's tweak how detached GUI apps or multi-terminal tabs behave before generating the prompt." />
<Elicitation label="Adjust Quick Launcher window & AI chat behavior" query="Let's refine the standalone Quick Launcher window sizing, shortcuts, or AI chat behavior first." />
</ElicitationsGroup>