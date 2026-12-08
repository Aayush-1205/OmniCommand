import type { LaunchMode } from "../types/omnicommand";

/**
 * Known GUI / IDE launchers that spawn detached desktop windows and would
 * otherwise inherit stdio pipes or get killed with OmniCommand's Job Object.
 */
const DETACHED_LAUNCHER_TOKENS = new Set([
  "code",
  "code-insiders",
  "antigravity-ide",
  "cursor",
  "windsurf",
  "explorer",
  "notepad",
  "start",
  "wt",
  "subl",
  "idea",
  "idea64",
  "devenv",
]);

function extractLeadingExecutable(commandText: string): string {
  const trimmed = commandText.trim();
  if (!trimmed) return "";

  // Strip optional PowerShell call operator `& `
  const withoutCallOp = trimmed.replace(/^&\s+/, "").trim();
  if (!withoutCallOp) return "";

  let rawToken: string;
  if (withoutCallOp.startsWith('"')) {
    const endQuote = withoutCallOp.indexOf('"', 1);
    rawToken = endQuote > 1 ? withoutCallOp.slice(1, endQuote) : withoutCallOp.slice(1);
  } else if (withoutCallOp.startsWith("'")) {
    const endQuote = withoutCallOp.indexOf("'", 1);
    rawToken = endQuote > 1 ? withoutCallOp.slice(1, endQuote) : withoutCallOp.slice(1);
  } else {
    rawToken = withoutCallOp.split(/\s+/)[0] ?? "";
  }

  // Keep only the basename (strip directory path like C:\...\code.cmd)
  const baseName = rawToken.split(/[\\/]/).pop() ?? rawToken;
  return baseName
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com|lnk)$/i, "");
}

/**
 * Returns true when `commandText` invokes a known GUI/IDE launcher such as
 * `code .`, `antigravity-ide .`, `cursor .`, `windsurf .`, `explorer .`,
 * `notepad`, `start ...`, `wt ...`, `subl`, `idea`, or `devenv`.
 */
export function isKnownDetachedLauncher(commandText: string): boolean {
  const trimmed = commandText.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();

  if (lower.startsWith("start ") || lower.startsWith("wt ")) {
    return true;
  }

  const exe = extractLeadingExecutable(trimmed);
  if (!exe) return false;

  // For `start` or `wt`, only treat as detached launcher when invoked directly or with args
  return DETACHED_LAUNCHER_TOKENS.has(exe);
}

/**
 * Resolves the effective launch mode for a command:
 * - Respects explicit `"detached"` always.
 * - If `respectExplicitCaptured` is true and `explicitMode === "captured"`, keeps `"captured"` (user manual override).
 * - Otherwise auto-detects known GUI/IDE launchers and runs them in `"detached"` mode.
 */
export function resolveEffectiveLaunchMode(
  commandText: string,
  explicitMode?: LaunchMode | null,
  respectExplicitCaptured = false
): { mode: LaunchMode; autoDetected: boolean } {
  const detected = isKnownDetachedLauncher(commandText);
  if (explicitMode === "detached") {
    return { mode: "detached", autoDetected: detected };
  }
  if (respectExplicitCaptured && explicitMode === "captured") {
    return { mode: "captured", autoDetected: false };
  }
  if (detected) {
    return { mode: "detached", autoDetected: true };
  }
  return { mode: "captured", autoDetected: false };
}
