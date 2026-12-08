import { AlertTriangle, Download, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { useUpdaterStore } from "../../store/useUpdaterStore";
import { useOmniStore } from "../../store/useOmniStore";
import { GITHUB_RELEASES_URL } from "../../lib/updater";

export function UpdateBanner() {
  const status = useUpdaterStore((s) => s.status);
  const availableVersion = useUpdaterStore((s) => s.availableVersion);
  const downloadPercent = useUpdaterStore((s) => s.downloadPercent);
  const bannerDismissed = useUpdaterStore((s) => s.bannerDismissed);
  const awaitingRunningGuard = useUpdaterStore((s) => s.awaitingRunningGuard);
  const runningTabCount = useUpdaterStore((s) => s.runningTabCount);
  const errorMessage = useUpdaterStore((s) => s.errorMessage);
  const showManualDownloadLink = useUpdaterStore((s) => s.showManualDownloadLink);

  const installAndRestart = useUpdaterStore((s) => s.installAndRestart);
  const cancelRunningGuard = useUpdaterStore((s) => s.cancelRunningGuard);
  const dismissBanner = useUpdaterStore((s) => s.dismissBanner);

  const liveRunningCount = useOmniStore(
    (s) => s.consoleTabs.filter((t) => t.status === "running").length
  );

  const visibleStatuses = new Set([
    "available",
    "downloading",
    "ready_to_restart",
    "installing",
  ]);

  if (bannerDismissed && !awaitingRunningGuard) return null;
  if (!awaitingRunningGuard && !visibleStatuses.has(status) && !(status === "error" && availableVersion)) {
    return null;
  }

  const versionLabel = availableVersion
    ? availableVersion.startsWith("v")
      ? availableVersion
      : `v${availableVersion}`
    : "Update";

  const activeCount = liveRunningCount || runningTabCount;

  return (
    <div className="relative shrink-0 border-b border-[#E5E7EB] dark:border-[#262930] bg-[#F6F7F9] dark:bg-[#181A1E] text-[#111827] dark:text-[#F3F4F6]">
      <div className="px-4 py-2 flex items-center justify-between gap-3 text-[12px]">
        {awaitingRunningGuard ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
              <span className="truncate font-medium">
                {activeCount === 1
                  ? "1 command is still running — Wait or Kill & Restart?"
                  : `${activeCount} commands are still running — Wait or Kill & Restart?`}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={cancelRunningGuard}
                className="h-6 px-2.5 rounded-md border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214] hover:border-[#9CA3AF] dark:hover:border-[#3F4450] text-[11.5px] font-medium text-[#111827] dark:text-[#F3F4F6] transition-colors cursor-pointer"
              >
                Wait
              </button>
              <button
                type="button"
                onClick={() => void installAndRestart({ forceKillRunning: true })}
                className="h-6 px-2.5 rounded-md bg-[#DC2626] hover:bg-[#B91C1C] text-white text-[11.5px] font-medium transition-colors cursor-pointer"
              >
                Kill &amp; Restart
              </button>
            </div>
          </>
        ) : status === "downloading" ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2563EB] shrink-0" />
              <span className="truncate font-medium">
                Downloading {versionLabel}...
              </span>
              {downloadPercent !== null && (
                <span className="font-mono text-[11px] tabular-nums text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
                  {downloadPercent}%
                </span>
              )}
            </div>
            <span className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
              Verifying signature
            </span>
          </>
        ) : status === "installing" ? (
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2563EB] shrink-0" />
            <span className="truncate font-medium">
              Installing {versionLabel} and restarting OmniCommand...
            </span>
          </div>
        ) : status === "ready_to_restart" ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-[#16A34A] shrink-0" />
              <span className="truncate">
                <span className="font-medium">Update {versionLabel} ready</span>
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">
                  {" "}
                  — {liveRunningCount > 0 ? "Restart when idle" : "Ready to install"}
                </span>
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void installAndRestart()}
                className="h-6 px-2.5 rounded-md bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Install &amp; Restart</span>
              </button>
              <button
                type="button"
                onClick={dismissBanner}
                className="h-6 px-2 rounded-md text-[11.5px] text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer"
              >
                Later
              </button>
            </div>
          </>
        ) : status === "error" ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-[#DC2626] shrink-0" />
              <span className="truncate text-[#DC2626] dark:text-red-400">
                {errorMessage ?? "Update failed."}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {showManualDownloadLink && (
                <a
                  href={GITHUB_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-6 px-2.5 rounded-md border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214] hover:border-[#2563EB] text-[11.5px] font-medium text-[#111827] dark:text-[#F3F4F6] inline-flex items-center gap-1 transition-colors"
                >
                  <span>Download Latest Release</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
              <button
                type="button"
                onClick={dismissBanner}
                aria-label="Dismiss update notice"
                className="text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-[#2563EB] shrink-0" />
              <span className="truncate">
                <span className="font-mono font-medium">{versionLabel}</span>{" "}
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">available</span>
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void installAndRestart()}
                className="h-6 px-2.5 rounded-md bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>Update &amp; Restart</span>
              </button>
              <button
                type="button"
                onClick={dismissBanner}
                className="h-6 px-2 rounded-md text-[11.5px] text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] transition-colors cursor-pointer"
              >
                Later
              </button>
            </div>
          </>
        )}
      </div>

      {/* Progress bar along bottom edge while downloading */}
      {status === "downloading" && (
        <div className="h-[2px] w-full bg-[#E5E7EB] dark:bg-[#262930] overflow-hidden">
          <div
            className="h-full bg-[#2563EB] transition-all duration-150"
            style={{ width: `${downloadPercent ?? 18}%` }}
          />
        </div>
      )}
    </div>
  );
}
