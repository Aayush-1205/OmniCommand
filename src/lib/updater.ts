import { isTauriRuntime } from "./bridge";
import { APP_VERSION } from "./version";

export const GITHUB_RELEASES_URL =
  "https://github.com/aayush-1205/omnicommand/releases/latest";

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  finished: boolean;
}

export type UpdateProgressCallback = (progress: UpdateDownloadProgress) => void;

export interface AvailableUpdateHandle {
  version: string;
  currentVersion: string;
  body: string | null;
  date: string | null;
  download: (onProgress?: UpdateProgressCallback) => Promise<void>;
  install: () => Promise<void>;
  downloadAndInstall: (onProgress?: UpdateProgressCallback) => Promise<void>;
}

export interface UpdateCheckResult {
  supported: boolean;
  currentVersion: string;
  update: AvailableUpdateHandle | null;
}

/**
 * Returns the installed desktop version via Tauri's app API, falling back cleanly
 * to the bundled build version in browser preview.
 */
export async function getAppVersion(): Promise<string> {
  if (!isTauriRuntime()) {
    return APP_VERSION;
  }
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    const ver = await getVersion();
    return ver?.trim() || APP_VERSION;
  } catch {
    return APP_VERSION;
  }
}

/**
 * Checks GitHub Releases (`latest.json`) for a newer cryptographically signed
 * OmniCommand release. Gracefully skips in browser preview (`!isTauriRuntime()`).
 */
export async function checkForAppUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = await getAppVersion();
  if (!isTauriRuntime()) {
    return {
      supported: false,
      currentVersion,
      update: null,
    };
  }

  const { check } = await import("@tauri-apps/plugin-updater");
  const rawUpdate = await check();
  if (!rawUpdate) {
    return {
      supported: true,
      currentVersion,
      update: null,
    };
  }

  const makeProgressHandler = (onProgress?: UpdateProgressCallback) => {
    let totalBytes: number | null = null;
    let downloadedBytes = 0;

    return (event: {
      event: string;
      data?: { contentLength?: number; chunkLength?: number };
    }) => {
      if (event.event === "Started") {
        totalBytes =
          typeof event.data?.contentLength === "number" && event.data.contentLength > 0
            ? event.data.contentLength
            : null;
        downloadedBytes = 0;
        onProgress?.({
          downloadedBytes: 0,
          totalBytes,
          percent: totalBytes ? 0 : null,
          finished: false,
        });
      } else if (event.event === "Progress") {
        downloadedBytes += event.data?.chunkLength ?? 0;
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : null;
        onProgress?.({
          downloadedBytes,
          totalBytes,
          percent,
          finished: false,
        });
      } else if (event.event === "Finished") {
        onProgress?.({
          downloadedBytes,
          totalBytes,
          percent: 100,
          finished: true,
        });
      }
    };
  };

  const handle: AvailableUpdateHandle = {
    version: rawUpdate.version,
    currentVersion: rawUpdate.currentVersion || currentVersion,
    body: rawUpdate.body ?? null,
    date: rawUpdate.date ?? null,
    async download(onProgress) {
      await rawUpdate.download(makeProgressHandler(onProgress));
    },
    async install() {
      await rawUpdate.install();
    },
    async downloadAndInstall(onProgress) {
      await rawUpdate.downloadAndInstall(makeProgressHandler(onProgress));
    },
  };

  return {
    supported: true,
    currentVersion: handle.currentVersion,
    update: handle,
  };
}

/**
 * Cleanly relaunches the Tauri desktop app after an update is installed.
 */
export async function relaunchApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}

/**
 * Formats updater errors into concise, user-friendly messages and detects
 * portable/uninstalled binary or network issues.
 */
export function classifyUpdaterError(err: unknown): {
  message: string;
  isPortableOrInstallIssue: boolean;
} {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown updater error");
  const lower = raw.toLowerCase();

  if (
    lower.includes("portable") ||
    lower.includes("install") ||
    lower.includes("permission") ||
    lower.includes("access is denied") ||
    lower.includes("nsis") ||
    lower.includes("msi") ||
    lower.includes("not found") && lower.includes("uninstall")
  ) {
    return {
      message:
        "Automatic installation is only available for installed Windows builds (NSIS/MSI). Download the latest release manually from GitHub.",
      isPortableOrInstallIssue: true,
    };
  }

  if (
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    lower.includes("dns") ||
    lower.includes("timed out") ||
    lower.includes("connect") ||
    lower.includes("offline")
  ) {
    return {
      message: "Unable to reach GitHub Releases. Check your internet connection and try again.",
      isPortableOrInstallIssue: false,
    };
  }

  if (lower.includes("pubkey") || lower.includes("signature") || lower.includes("base64")) {
    return {
      message:
        "Updater signature key is not configured yet for this build. Download the latest release from GitHub or configure TAURI_SIGNING_PRIVATE_KEY.",
      isPortableOrInstallIssue: true,
    };
  }

  return {
    message: raw.length > 180 ? `${raw.slice(0, 177)}...` : raw,
    isPortableOrInstallIssue: false,
  };
}
