import { create } from "zustand";
import { isTauriRuntime } from "../lib/bridge";
import { APP_VERSION } from "../lib/version";
import {
  checkForAppUpdate,
  classifyUpdaterError,
  getAppVersion,
  relaunchApp,
  type AvailableUpdateHandle,
} from "../lib/updater";
import { useOmniStore } from "./useOmniStore";

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready_to_restart"
  | "installing"
  | "error"
  | "preview_unsupported";

interface UpdaterStore {
  currentVersion: string;
  status: UpdaterStatus;
  availableVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  downloadPercent: number | null;
  downloadedReady: boolean;
  errorMessage: string | null;
  showManualDownloadLink: boolean;
  bannerDismissed: boolean;
  awaitingRunningGuard: boolean;
  runningTabCount: number;
  lastCheckedAt: string | null;

  initVersion: () => Promise<void>;
  checkForUpdates: (options?: { manual?: boolean }) => Promise<void>;
  startDownloadOnly: () => Promise<void>;
  installAndRestart: (options?: { forceKillRunning?: boolean }) => Promise<void>;
  cancelRunningGuard: () => void;
  dismissBanner: () => void;
}

// Keep non-serializable Tauri Update handle outside Zustand state serialization
let activeUpdateHandle: AvailableUpdateHandle | null = null;
let checkInFlight = false;

export const useUpdaterStore = create<UpdaterStore>((set, get) => ({
  currentVersion: APP_VERSION,
  status: "idle",
  availableVersion: null,
  releaseNotes: null,
  releaseDate: null,
  downloadPercent: null,
  downloadedReady: false,
  errorMessage: null,
  showManualDownloadLink: false,
  bannerDismissed: false,
  awaitingRunningGuard: false,
  runningTabCount: 0,
  lastCheckedAt: null,

  initVersion: async () => {
    const version = await getAppVersion();
    set({ currentVersion: version });
  },

  checkForUpdates: async (options) => {
    const manual = options?.manual ?? false;
    if (checkInFlight) return;

    if (!isTauriRuntime()) {
      const version = await getAppVersion();
      if (manual) {
        set({
          currentVersion: version,
          status: "preview_unsupported",
          errorMessage:
            "Auto-updates run in the installed Windows desktop app. You can download installers from GitHub Releases.",
          showManualDownloadLink: true,
          lastCheckedAt: new Date().toISOString(),
        });
      } else {
        set({ currentVersion: version });
      }
      return;
    }

    checkInFlight = true;
    set({
      status: "checking",
      errorMessage: null,
      showManualDownloadLink: false,
      awaitingRunningGuard: false,
    });

    try {
      const result = await checkForAppUpdate();
      const now = new Date().toISOString();

      if (!result.supported) {
        set({
          currentVersion: result.currentVersion,
          status: manual ? "preview_unsupported" : "idle",
          lastCheckedAt: now,
        });
        return;
      }

      if (!result.update) {
        activeUpdateHandle = null;
        set({
          currentVersion: result.currentVersion,
          status: manual ? "up_to_date" : "idle",
          availableVersion: null,
          releaseNotes: null,
          releaseDate: null,
          downloadPercent: null,
          downloadedReady: false,
          lastCheckedAt: now,
        });
        return;
      }

      activeUpdateHandle = result.update;
      const updateMode = useOmniStore.getState().settings.updateMode ?? "ask";

      set({
        currentVersion: result.currentVersion,
        status: "available",
        availableVersion: result.update.version,
        releaseNotes: result.update.body,
        releaseDate: result.update.date,
        downloadPercent: null,
        downloadedReady: false,
        bannerDismissed: false,
        lastCheckedAt: now,
      });

      // Auto mode: automatically download in the background; install & relaunch if idle,
      // otherwise display "Update ready — Restart when idle".
      if (updateMode === "auto") {
        void get().startDownloadOnly();
      }
    } catch (err) {
      if (!manual) {
        // Offline-first guarantee: silently ignore background startup check errors
        set({
          status: "idle",
          errorMessage: null,
          showManualDownloadLink: false,
        });
        return;
      }

      const classified = classifyUpdaterError(err);
      set({
        status: "error",
        errorMessage: classified.message,
        showManualDownloadLink: true,
      });
    } finally {
      checkInFlight = false;
    }
  },

  startDownloadOnly: async () => {
    const handle = activeUpdateHandle;
    if (!handle) return;

    const currentStatus = get().status;
    if (currentStatus === "downloading" || currentStatus === "installing") return;

    set({
      status: "downloading",
      downloadPercent: 0,
      errorMessage: null,
      showManualDownloadLink: false,
    });

    try {
      await handle.download((progress) => {
        set({ downloadPercent: progress.percent });
      });

      const runningTabs = useOmniStore
        .getState()
        .consoleTabs.filter((t) => t.status === "running");

      set({
        downloadedReady: true,
        downloadPercent: 100,
        status: "ready_to_restart",
        bannerDismissed: false,
        runningTabCount: runningTabs.length,
      });

      const updateMode = useOmniStore.getState().settings.updateMode ?? "ask";
      if (updateMode === "auto" && runningTabs.length === 0) {
        await get().installAndRestart({ forceKillRunning: false });
      }
    } catch (err) {
      const classified = classifyUpdaterError(err);
      set({
        status: "error",
        errorMessage: classified.message,
        showManualDownloadLink: true,
      });
    }
  },

  installAndRestart: async (options) => {
    const handle = activeUpdateHandle;
    if (!handle) return;

    const forceKillRunning = options?.forceKillRunning ?? false;
    const omni = useOmniStore.getState();
    const runningTabs = omni.consoleTabs.filter((t) => t.status === "running");

    // Running-Process Safety Guard: never silently kill active processes before restart
    if (runningTabs.length > 0 && !forceKillRunning) {
      set({
        awaitingRunningGuard: true,
        runningTabCount: runningTabs.length,
        bannerDismissed: false,
      });
      return;
    }

    set({
      awaitingRunningGuard: false,
      errorMessage: null,
      showManualDownloadLink: false,
    });

    try {
      // If user chose "Kill & Restart", terminate all active process trees cleanly first
      if (forceKillRunning && runningTabs.length > 0) {
        for (const tab of runningTabs) {
          if (tab.executionId) {
            await omni.stopActiveExecution(tab.executionId);
          }
        }
      }

      // Download first if not already downloaded in background
      if (!get().downloadedReady) {
        set({ status: "downloading", downloadPercent: 0 });
        await handle.download((progress) => {
          set({ downloadPercent: progress.percent });
        });
        set({ downloadedReady: true, downloadPercent: 100 });
      }

      set({ status: "installing" });
      // Flush session.json cleanly to disk before installing & relaunching
      await useOmniStore.getState().flushSession();
      await handle.install();
      await useOmniStore.getState().flushSession();
      await relaunchApp();
    } catch (err) {
      const classified = classifyUpdaterError(err);
      set({
        status: "error",
        errorMessage: classified.message,
        showManualDownloadLink: true,
      });
    }
  },

  cancelRunningGuard: () => {
    set({ awaitingRunningGuard: false });
  },

  dismissBanner: () => {
    set({ bannerDismissed: true, awaitingRunningGuard: false });
  },
}));
