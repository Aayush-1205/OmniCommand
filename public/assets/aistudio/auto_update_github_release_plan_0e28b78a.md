# Implementation Plan — OmniCommand Auto-Updater & Automated GitHub Releases

Add cryptographically signed, zero-UAC Windows auto-updating to **OmniCommand** using Tauri v2's official `tauri-plugin-updater` paired with an automated GitHub Actions release pipeline triggered on `main`.

---

## 1. Architecture & Update Flow

1. **GitHub Actions (`.github/workflows/release.yml`)**:
   - Triggers on every push to `main` (ignoring `*.md` doc-only commits and `[skip ci]` commits to prevent infinite loops).
   - **Automatic Semver Patch Bump (or Tagging):** Because Tauri's updater compares `latest.json`'s `version` against the installed app's semver (`0.1.0` -> `0.1.1`), pushing to `main` without bumping the version would result in users never seeing an update. The workflow checks if `package.json` / `tauri.conf.json` version already has a GitHub Release; if so, it automatically bumps the patch version (`npm version patch --no-git-tag-version` + syncs `tauri.conf.json` & `Cargo.toml`) and commits with `[skip ci]`, or builds & publishes the signed release (`latest.json`, `.exe` NSIS installer, and `.sig`) via `tauri-apps/tauri-action`.
2. **Cryptographic Verification (Ed25519)**:
   - Private key (`TAURI_SIGNING_PRIVATE_KEY`) lives exclusively in GitHub Actions Secrets and signs the NSIS installer during `tauri build`.
   - Public key (`plugins.updater.pubkey`) is embedded in `src-tauri/tauri.conf.json` so OmniCommand verifies every download before running it.
3. **In-App Updater (`Ask` vs. `Auto` Mode)**:
   - **Settings -> General & Tray (or Updates):**
     - Current version badge (`v0.1.0`), **"Check for Updates"** button, and **`Update Mode`** segmented toggle: **`Ask before updating`** (default) | **`Auto-download & install`**.
   - **Update Check Triggers:**
     - Silently checks once ~5 seconds after app startup (only in installed Tauri desktop builds; gracefully skipped in browser preview).
   - **Running-Process Safety Guard:**
     - Before calling `update.downloadAndInstall()` + `relaunch()`, check `consoleTabs` for any tab with `status === "running"`.
     - If processes are active, pause the restart and prompt: *"2 commands are currently running. Finish them first, or Kill & Update now?"*
   - **Clean Shutdown Before Relaunch:**
     - Flush `session.json` and `executions.json` to disk before calling `relaunch()` from `@tauri-apps/plugin-process`.

---

## 2. Files to Add or Modify

| File | Purpose |
| :--- | :--- |
| `src-tauri/Cargo.toml` | Add `tauri-plugin-updater = "2"` and `tauri-plugin-process = "2"` |
| `src-tauri/tauri.conf.json` | Set `bundle.createUpdaterArtifacts: true`; add `plugins.updater` (`endpoints`, `pubkey`, `windows.installMode: "quiet"`) |
| `src-tauri/capabilities/default.json` | Add `"updater:default"` and `"process:allow-restart"` for `"main"` |
| `src-tauri/src/lib.rs` | Register `tauri_plugin_updater::Builder::new().build()` and `tauri_plugin_process::init()` |
| `src/types/omnicommand.ts` | Add `updateMode: "ask" \| "auto"` to `AppSettings` |
| `src/lib/updater.ts` | Tauri-safe wrapper around `@tauri-apps/plugin-updater` (`check`, progress events, `relaunch`) with browser preview fallback |
| `src/components/settings/SettingsModal.tsx` | Add **Updates** section (current version, Check Now button, Ask/Auto toggle, release notes, progress bar) |
| `src/components/layout/UpdateBanner.tsx` | Subtle, minimalist top/bottom banner in `"main"` when an update is available in `Ask` mode |
| `.github/workflows/release.yml` | Automated Windows build, Ed25519 signing, and GitHub Release publishing on `main` |

---

## 3. Edge Cases & Safeguards

- **Portable `.exe` vs. Installed NSIS:** `tauri-plugin-updater` updates installed NSIS/MSI builds. If a user runs a standalone portable `.exe` (`--no-bundle`), catch updater install errors cleanly and offer a `"Download Latest Release"` link to GitHub Releases.
- **Offline / Rate-Limited Startup Check:** OmniCommand is offline-first—if the user has no internet connection at startup, silently ignore network errors during the background update check (never show an error popup on startup; only show errors if the user explicitly clicks **Check for Updates**).
- **Tray Residency & Relaunch:** When `relaunch()` runs, `tauri-plugin-single-instance` must not block the new instance—`relaunch()` exits the current process cleanly before spawning the new one.
- **Version Sync Across 3 Files:** `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml` must always share the exact same version string before `tauri-action` runs, or `latest.json` and the installer filename will mismatch.
