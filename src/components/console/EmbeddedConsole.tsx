import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  Eraser,
  ExternalLink,
  History,
  Maximize2,
  Minimize2,
  Plus,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { useOmniStore } from "../../store/useOmniStore";
import { parseAnsiLine, stripAnsi } from "../../lib/ansi";
import { isKnownDetachedLauncher } from "../../lib/launchMode";
import {
  ENGINE_LABELS,
  ENGINE_ORDER,
  type ConsoleTranscriptRun,
  type EngineType,
  type LaunchMode,
} from "../../types/omnicommand";
import { CustomSelect, type CustomSelectOption } from "../ui/CustomSelect";

const DEFAULT_CONSOLE_HEIGHT = 248;

const ENGINE_SHORT: Record<EngineType, string> = {
  powershell: "PS",
  cmd: "CMD",
  python: "PY",
  linux: "WSL",
  git: "GIT",
};

const ENGINE_PROMPT_OPTIONS: CustomSelectOption<EngineType>[] = ENGINE_ORDER.map((eng) => ({
  value: eng,
  label: ENGINE_SHORT[eng],
  subtitle: ENGINE_LABELS[eng],
}));

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  const secs = durationMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.floor(secs % 60);
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function formatRunningElapsed(startedAt: string | null, nowMs: number): string {
  if (!startedAt) return "00.0s";
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return "00.0s";
  const elapsedMs = Math.max(0, nowMs - start);
  const secs = elapsedMs / 1000;
  if (secs < 60) {
    return `${secs < 10 ? "0" : ""}${secs.toFixed(1)}s`;
  }
  const mins = Math.floor(secs / 60);
  const rem = Math.floor(secs % 60);
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function getTabDotClass(status: "idle" | ConsoleTranscriptRun["status"], exitCode: number | null): string {
  if (status === "running") return "bg-[#2563EB] animate-pulse";
  if (status === "killed") return "bg-[#D97706]";
  if (status === "failed" || status === "blocked" || (status === "completed" && exitCode !== null && exitCode !== 0)) {
    return "bg-[#DC2626]";
  }
  if (status === "completed") return "bg-[#16A34A]";
  return "bg-[#9CA3AF] dark:bg-[#4B5563]";
}

export function EmbeddedConsole() {
  const consoleHeight = useOmniStore((s) => s.consoleHeight);
  const setConsoleHeight = useOmniStore((s) => s.setConsoleHeight);
  const consoleTab = useOmniStore((s) => s.consoleTab);
  const setConsoleTab = useOmniStore((s) => s.setConsoleTab);
  const executions = useOmniStore((s) => s.executions);
  const projects = useOmniStore((s) => s.projects);
  const selectedProjectId = useOmniStore((s) => s.selectedProjectId);
  const activeEngineOverride = useOmniStore((s) => s.activeEngineOverride);
  const setActiveEngineOverride = useOmniStore((s) => s.setActiveEngineOverride);
  const consoleTabs = useOmniStore((s) => s.consoleTabs);
  const activeConsoleTabId = useOmniStore((s) => s.activeConsoleTabId);
  const activeExecutionId = useOmniStore((s) => s.activeExecutionId);
  const consoleLinesByExec = useOmniStore((s) => s.consoleLinesByExec);
  const createConsoleTab = useOmniStore((s) => s.createConsoleTab);
  const selectConsoleTab = useOmniStore((s) => s.selectConsoleTab);
  const closeConsoleTab = useOmniStore((s) => s.closeConsoleTab);
  const runAdhocCommandInteractive = useOmniStore((s) => s.runAdhocCommandInteractive);
  const stopActiveExecution = useOmniStore((s) => s.stopActiveExecution);
  const sendStdinToActive = useOmniStore((s) => s.sendStdinToActive);
  const clearActiveConsole = useOmniStore((s) => s.clearActiveConsole);
  const inspectExecutionRecord = useOmniStore((s) => s.inspectExecutionRecord);
  const explainExecutionError = useOmniStore((s) => s.explainExecutionError);
  const aiBusy = useOmniStore((s) => s.aiBusy);

  const [promptInput, setPromptInput] = useState("");
  const [manualLaunchOverride, setManualLaunchOverride] = useState<LaunchMode | null>(null);
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [copied, setCopied] = useState(false);
  const [autoStickBottom, setAutoStickBottom] = useState(true);
  const [confirmCloseTabId, setConfirmCloseTabId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const sectionRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevExecIdRef = useRef<string | null>(activeExecutionId);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  const activeTab = useMemo(
    () => consoleTabs.find((t) => t.tabId === activeConsoleTabId) ?? consoleTabs[0] ?? null,
    [consoleTabs, activeConsoleTabId]
  );

  const activeExec = useMemo(() => {
    const id = activeTab?.executionId ?? activeExecutionId;
    return id ? executions.find((e) => e.id === id) ?? null : null;
  }, [executions, activeTab, activeExecutionId]);

  const activeRuns = useMemo<ConsoleTranscriptRun[]>(() => {
    if (!activeTab) return [];
    if (activeTab.runs.length > 0) return activeTab.runs;
    // Fallback if a legacy tab has executionId + outputLines without structured runs
    if (activeTab.executionId && activeExec) {
      const fallbackLines =
        activeTab.outputLines.length > 0
          ? activeTab.outputLines
          : consoleLinesByExec[activeTab.executionId] ?? [];
      return [
        {
          executionId: activeExec.id,
          commandText: activeExec.commandText,
          basePath: activeExec.basePath,
          engine: activeExec.engine,
          isDetached: activeTab.isDetached,
          status: activeTab.status === "idle" ? activeExec.status : activeTab.status,
          startedAt: activeExec.startedAt,
          exitCode: activeTab.exitCode ?? activeExec.exitCode,
          durationMs: activeTab.durationMs || activeExec.durationMs,
          lines: fallbackLines,
        },
      ];
    }
    return [];
  }, [activeTab, activeExec, consoleLinesByExec]);

  const totalRenderedLines = useMemo(
    () => activeRuns.reduce((sum, r) => sum + r.lines.length, 0),
    [activeRuns]
  );

  const anyTabRunning = useMemo(
    () => consoleTabs.some((t) => t.status === "running"),
    [consoleTabs]
  );

  const isRunning = activeTab?.status === "running";
  const hasErrorExit =
    activeTab !== null &&
    activeTab.status !== "idle" &&
    activeTab.status !== "running" &&
    (activeTab.status === "failed" ||
      activeTab.status === "blocked" ||
      (activeTab.exitCode !== null && activeTab.exitCode !== 0));

  const autoDetached = isKnownDetachedLauncher(promptInput);
  const effectiveLaunchMode: LaunchMode =
    manualLaunchOverride ?? (autoDetached ? "detached" : "captured");

  const displayCwd = activeProject?.basePath ?? activeTab?.basePath ?? null;

  // Live 100ms elapsed timer only while at least one terminal tab is running
  useEffect(() => {
    if (!anyTabRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(id);
  }, [anyTabRunning]);

  // Auto-expand when a new command execution starts
  useEffect(() => {
    if (activeExecutionId && activeExecutionId !== prevExecIdRef.current) {
      setCollapsed(false);
      setAutoStickBottom(true);
    }
    prevExecIdRef.current = activeExecutionId;
  }, [activeExecutionId]);

  // Dismiss inline close confirmation if the target tab finishes or disappears
  useEffect(() => {
    if (!confirmCloseTabId) return;
    const target = consoleTabs.find((t) => t.tabId === confirmCloseTabId);
    if (!target || target.status !== "running") {
      setConfirmCloseTabId(null);
    }
  }, [confirmCloseTabId, consoleTabs]);

  // Auto-stick scroll to bottom when new lines stream in or runs append
  useEffect(() => {
    if (collapsed || consoleTab !== "console" || !autoStickBottom) return;
    const el = viewportRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeRuns.length, totalRenderedLines, activeConsoleTabId, consoleTab, collapsed, autoStickBottom]);

  // Reset scroll pinning when switching tabs
  useEffect(() => {
    setAutoStickBottom(true);
  }, [activeConsoleTabId]);

  const handleViewportScroll = () => {
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    setAutoStickBottom(distanceFromBottom <= 28);
  };

  const handleResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const initialHeight = collapsed
      ? 38
      : sectionRef.current?.getBoundingClientRect().height ?? consoleHeight;

    setIsResizing(true);
    if (maximized) setMaximized(false);

    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const next = initialHeight + delta;
      if (next <= 72) {
        setCollapsed(true);
      } else {
        setCollapsed(false);
        setConsoleHeight(next);
      }
    };

    const onUp = () => {
      setIsResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleResizeDoubleClick = () => {
    setCollapsed(false);
    setMaximized(false);
    setConsoleHeight(DEFAULT_CONSOLE_HEIGHT);
  };

  const handleCopyOutput = async () => {
    if (activeRuns.length === 0) return;
    const formatted = activeRuns
      .map((run) => {
        const header = `> ${run.commandText}`;
        const body = run.lines.map((l) => stripAnsi(l.text)).join("\n");
        return body ? `${header}\n${body}` : header;
      })
      .join("\n\n");
    await navigator.clipboard.writeText(formatted);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const handleRequestCloseTab = (tabId: string) => {
    const target = consoleTabs.find((t) => t.tabId === tabId);
    if (!target) return;
    if (target.status === "running") {
      setConfirmCloseTabId(tabId);
      setCollapsed(false);
      return;
    }
    void closeConsoleTab(tabId);
  };

  const handlePromptSubmit = async (e: React.FormEvent, openInNewTab = false) => {
    e.preventDefault();
    const trimmed = promptInput.trim();
    if (!trimmed) return;

    if (isRunning) {
      await sendStdinToActive(promptInput);
      setPromptInput("");
      return;
    }

    const commandToRun = trimmed;
    const modeToUse = effectiveLaunchMode;
    const respectCaptured = manualLaunchOverride === "captured";

    setPromptInput("");
    setManualLaunchOverride(null);
    setHistoryCursor(-1);
    setCommandHistory((prev) =>
      prev[0] === commandToRun ? prev : [commandToRun, ...prev].slice(0, 60)
    );
    setAutoStickBottom(true);

    await runAdhocCommandInteractive({
      commandText: commandToRun,
      engine: activeEngineOverride,
      launchMode: modeToUse,
      openInNewTab,
      respectExplicitCaptured: respectCaptured,
    });
  };

  const handlePromptKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && e.shiftKey && !isRunning) {
      e.preventDefault();
      void handlePromptSubmit(e as unknown as React.FormEvent, true);
      return;
    }
    if (isRunning || commandHistory.length === 0) return;

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const nextIdx = Math.min(historyCursor + 1, commandHistory.length - 1);
      setHistoryCursor(nextIdx);
      setPromptInput(commandHistory[nextIdx]);
      setManualLaunchOverride(null);
    } else if (e.key === "ArrowDown") {
      if (historyCursor < 0) return;
      e.preventDefault();
      const nextIdx = historyCursor - 1;
      setHistoryCursor(nextIdx);
      setPromptInput(nextIdx < 0 ? "" : commandHistory[nextIdx]);
      setManualLaunchOverride(null);
    }
  };

  const confirmCloseTab = confirmCloseTabId
    ? consoleTabs.find((t) => t.tabId === confirmCloseTabId) ?? null
    : null;

  const toggleMaximize = () => {
    if (collapsed) {
      setCollapsed(false);
      setMaximized(true);
    } else {
      setMaximized((prev) => !prev);
    }
  };

  const toggleCollapse = () => {
    if (collapsed) {
      setCollapsed(false);
    } else {
      setMaximized(false);
      setCollapsed(true);
    }
  };

  // Active tab inline telemetry string (unboxed, tabular-nums)
  const activeTelemetry = useMemo(() => {
    if (!activeTab || activeTab.status === "idle") return null;
    const engineLabel = ENGINE_LABELS[activeTab.engine];

    if (activeTab.status === "running") {
      return {
        engineLabel,
        stateLabel: "Running",
        stateTone: "text-[#2563EB] dark:text-[#60A5FA]",
        timeLabel: formatRunningElapsed(activeTab.startedAt, nowMs),
      };
    }

    const dur = formatDuration(activeTab.durationMs);
    if (activeTab.status === "killed") {
      return {
        engineLabel,
        stateLabel: "Killed",
        stateTone: "text-[#D97706] dark:text-[#F59E0B]",
        timeLabel: dur,
      };
    }
    if (activeTab.isDetached && activeTab.status === "completed") {
      return {
        engineLabel,
        stateLabel: "Detached",
        stateTone: "text-[#16A34A] dark:text-[#22C55E]",
        timeLabel: dur,
      };
    }
    const code = activeTab.exitCode ?? (activeTab.status === "completed" ? 0 : 1);
    return {
      engineLabel,
      stateLabel: `Exit ${code}`,
      stateTone:
        code === 0
          ? "text-[#16A34A] dark:text-[#22C55E]"
          : "text-[#DC2626] dark:text-[#F87171]",
      timeLabel: dur,
    };
  }, [activeTab, nowMs]);

  const panelHeightStyle: React.CSSProperties = collapsed
    ? { height: "38px" }
    : maximized
      ? { height: "calc(100vh - 96px)" }
      : { height: `${consoleHeight}px` };

  return (
    <section
      ref={sectionRef}
      style={panelHeightStyle}
      className="relative shrink-0 max-h-[calc(100%-56px)] flex flex-col bg-[#FFFFFF] dark:bg-[#111214] select-text"
    >
      {/* Crisp 4px Top Drag-to-Resize Handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal panel"
        onMouseDown={handleResizeStart}
        onDoubleClick={handleResizeDoubleClick}
        title="Drag to resize · Double-click to reset height"
        className="absolute -top-[2px] inset-x-0 h-[4px] z-20 cursor-row-resize group"
      >
        <div
          className={`h-full w-full transition-colors ${
            isResizing
              ? "bg-[#2563EB]"
              : "bg-transparent group-hover:bg-[#2563EB]"
          }`}
        />
      </div>

      {/* Unified Single 38px Terminal Header Bar */}
      <header className="h-[38px] shrink-0 px-2 flex items-center justify-between gap-2 bg-[#F6F7F9] dark:bg-[#181A1E] border-t border-b border-[#E5E7EB] dark:border-[#262930] select-none">
        {/* Left Side: Terminal Tabs + [+] + Divider + History (N) */}
        <div className="flex items-center gap-1 min-w-0 flex-1">
          <div
            role="tablist"
            aria-label="Terminal tabs"
            className="flex items-center gap-1 min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {consoleTabs.map((tab) => {
              const isSelected = consoleTab === "console" && tab.tabId === activeTab?.tabId;
              const canClose = consoleTabs.length > 1 || tab.status === "running";
              return (
                <div
                  key={tab.tabId}
                  role="tab"
                  aria-selected={isSelected}
                  tabIndex={0}
                  onClick={() => {
                    selectConsoleTab(tab.tabId);
                    if (collapsed) setCollapsed(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      selectConsoleTab(tab.tabId);
                      if (collapsed) setCollapsed(false);
                    }
                  }}
                  title={tab.title}
                  className={`group h-[26px] px-2 rounded-[5px] flex items-center gap-1.5 text-[12px] shrink-0 transition-colors cursor-pointer border ${
                    isSelected
                      ? "bg-[#FFFFFF] dark:bg-[#111214] border-[#E5E7EB] dark:border-[#262930] text-[#111827] dark:text-[#F3F4F6] font-medium"
                      : "bg-transparent border-transparent text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.04] dark:hover:bg-white/[0.04]"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${getTabDotClass(
                      tab.status,
                      tab.exitCode
                    )}`}
                  />
                  <span className="truncate max-w-[136px]">{tab.title}</span>
                  {canClose && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRequestCloseTab(tab.tabId);
                      }}
                      title={tab.status === "running" ? "Close running terminal" : "Close terminal"}
                      aria-label={`Close ${tab.title}`}
                      className={`w-4 h-4 rounded flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.08] dark:hover:bg-white/[0.1] transition-opacity cursor-pointer ${
                        isSelected
                          ? "opacity-70 hover:opacity-100"
                          : "opacity-0 group-hover:opacity-70 hover:!opacity-100"
                      }`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* New Terminal [+] */}
          <button
            type="button"
            onClick={() => {
              createConsoleTab();
              if (collapsed) setCollapsed(false);
            }}
            title="New Terminal Tab"
            aria-label="New Terminal Tab"
            className="h-[26px] w-[26px] shrink-0 rounded-[5px] inline-flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>

          {/* Subtle 1px Vertical Divider */}
          <span
            className="h-4 w-px bg-[#E5E7EB] dark:bg-[#262930] mx-0.5 shrink-0"
            aria-hidden="true"
          />

          {/* History Toggle Button */}
          <button
            type="button"
            onClick={() => {
              if (collapsed) {
                setCollapsed(false);
                setConsoleTab("history");
              } else {
                setConsoleTab(consoleTab === "history" ? "console" : "history");
              }
            }}
            className={`h-[26px] px-2 rounded-[5px] text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer border ${
              consoleTab === "history" && !collapsed
                ? "bg-[#FFFFFF] dark:bg-[#111214] border-[#E5E7EB] dark:border-[#262930] text-[#111827] dark:text-[#F3F4F6]"
                : "bg-transparent border-transparent text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.04] dark:hover:bg-white/[0.04]"
            }`}
          >
            <History className="w-3.5 h-3.5 shrink-0" />
            <span>History</span>
            {executions.length > 0 && (
              <span className="text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF]">
                ({executions.length})
              </span>
            )}
          </button>
        </div>

        {/* Right Side: Active Tab Telemetry + Contextual Actions + Panel Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {consoleTab === "console" && activeTelemetry && (
            <div className="hidden sm:flex items-center gap-1.5 text-[11.5px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF] pr-0.5">
              <span>{activeTelemetry.engineLabel}</span>
              <span aria-hidden="true">·</span>
              <span className={`font-medium ${activeTelemetry.stateTone}`}>
                {activeTelemetry.stateLabel}
              </span>
              <span aria-hidden="true">·</span>
              <span>{activeTelemetry.timeLabel}</span>
            </div>
          )}

          {consoleTab === "console" && isRunning && (
            <button
              type="button"
              onClick={() => void stopActiveExecution(activeTab?.executionId ?? undefined)}
              title="Terminate process tree"
              className="h-[24px] px-2 rounded-[5px] text-[11.5px] font-medium text-[#DC2626] dark:text-[#F87171] bg-[#DC2626]/10 hover:bg-[#DC2626]/15 border border-[#DC2626]/25 inline-flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              Kill
            </button>
          )}

          {consoleTab === "console" && hasErrorExit && activeTab?.executionId && (
            <button
              type="button"
              disabled={aiBusy}
              onClick={() => void explainExecutionError(activeTab.executionId!)}
              title="Analyze this failed execution with AI Assistant"
              className="h-[24px] px-2 rounded-[5px] text-[11.5px] font-medium text-[#DC2626] dark:text-[#F87171] bg-[#DC2626]/10 hover:bg-[#DC2626]/15 border border-[#DC2626]/25 inline-flex items-center gap-1 transition-colors disabled:opacity-45 cursor-pointer"
            >
              <AlertCircle className="w-3 h-3" />
              Explain Error
            </button>
          )}

          {consoleTab === "console" && (activeTelemetry || isRunning || hasErrorExit) && (
            <span
              className="hidden sm:inline-block h-4 w-px bg-[#E5E7EB] dark:bg-[#262930] mx-0.5"
              aria-hidden="true"
            />
          )}

          {/* Clean Icon-Only Controls */}
          <div className="flex items-center gap-0.5">
            {consoleTab === "console" && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyOutput()}
                  disabled={activeRuns.length === 0}
                  title="Copy terminal output"
                  aria-label="Copy terminal output"
                  className="h-[26px] w-[26px] rounded-[5px] inline-flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer"
                >
                  {copied ? (
                    <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={clearActiveConsole}
                  disabled={activeRuns.length === 0}
                  title="Clear active terminal"
                  aria-label="Clear active terminal"
                  className="h-[26px] w-[26px] rounded-[5px] inline-flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer"
                >
                  <Eraser className="w-3.5 h-3.5" />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={toggleMaximize}
              title={maximized && !collapsed ? "Restore panel size" : "Maximize panel"}
              aria-label={maximized && !collapsed ? "Restore panel size" : "Maximize panel"}
              className="h-[26px] w-[26px] rounded-[5px] inline-flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              {maximized && !collapsed ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={toggleCollapse}
              title={collapsed ? "Expand terminal panel" : "Collapse terminal panel"}
              aria-label={collapsed ? "Expand terminal panel" : "Collapse terminal panel"}
              className="h-[26px] w-[26px] rounded-[5px] inline-flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              {collapsed ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Inline Safe-Close Prompt for Running Tabs */}
      {!collapsed && confirmCloseTab && (
        <div className="px-3 py-1.5 border-b border-[#D97706]/30 bg-[#D97706]/10 flex items-center justify-between gap-2 text-[11.5px] shrink-0">
          <span className="text-[#92400E] dark:text-[#FDE68A] truncate">
            Process still running in <span className="font-mono font-medium">{confirmCloseTab.title}</span>.
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const id = confirmCloseTab.tabId;
                setConfirmCloseTabId(null);
                void closeConsoleTab(id, "kill");
              }}
              className="px-2 py-0.5 rounded bg-[#DC2626] hover:bg-[#B91C1C] text-white font-medium cursor-pointer"
            >
              Kill &amp; Close
            </button>
            <button
              type="button"
              onClick={() => {
                const id = confirmCloseTab.tabId;
                setConfirmCloseTabId(null);
                void closeConsoleTab(id, "background");
              }}
              className="px-2 py-0.5 rounded border border-[#D97706]/40 text-[#92400E] dark:text-[#FDE68A] hover:bg-[#D97706]/15 font-medium cursor-pointer"
            >
              Keep in Background
            </button>
            <button
              type="button"
              onClick={() => setConfirmCloseTabId(null)}
              className="px-1.5 py-0.5 text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Console Body (hidden when collapsed) */}
      {!collapsed && (
        <>
          {consoleTab === "console" ? (
            <>
              {/* Scrollable Terminal Transcript Viewport */}
              <div
                ref={viewportRef}
                onScroll={handleViewportScroll}
                onClick={() => {
                  // Focus prompt input when clicking empty space without selecting text
                  if (!window.getSelection()?.toString()) {
                    inputRef.current?.focus();
                  }
                }}
                className="flex-1 min-h-0 overflow-y-auto px-3.5 py-2.5 font-mono text-[12px] bg-[#FFFFFF] dark:bg-[#111214]"
              >
                {activeRuns.length === 0 ? (
                  <div className="h-full flex items-center justify-center">
                    <span className="text-[12px] font-mono text-[#6B7280] dark:text-[#6B7280] select-none">
                      Ready · {ENGINE_LABELS[activeEngineOverride]} in{" "}
                      {displayCwd ?? "Global Root"}
                    </span>
                  </div>
                ) : (
                  <div>
                    {activeRuns.map((run, runIndex) => {
                      const runIsRunning = run.status === "running";
                      const runCode =
                        run.exitCode ?? (run.status === "completed" ? 0 : 1);
                      const runMetaTone = runIsRunning
                        ? "text-[#2563EB] dark:text-[#60A5FA]"
                        : run.status === "killed"
                          ? "text-[#D97706] dark:text-[#F59E0B]"
                          : run.isDetached && run.status === "completed"
                            ? "text-[#16A34A] dark:text-[#22C55E]"
                            : runCode === 0
                              ? "text-[#16A34A] dark:text-[#22C55E]"
                              : "text-[#DC2626] dark:text-[#F87171]";

                      const runMetaText = runIsRunning
                        ? `Running · ${formatRunningElapsed(run.startedAt, nowMs)}`
                        : run.status === "killed"
                          ? `Killed · ${formatDuration(run.durationMs)}`
                          : run.isDetached && run.status === "completed"
                            ? `Detached · ${formatDuration(run.durationMs)}`
                            : `Exit ${runCode} · ${formatDuration(run.durationMs)}`;

                      return (
                        <div
                          key={run.executionId}
                          className={
                            runIndex > 0
                              ? "border-t border-[#E5E7EB] dark:border-[#262930] pt-2.5 mt-2.5"
                              : ""
                          }
                        >
                          {/* Command Header Row */}
                          <div className="flex items-baseline justify-between gap-3 mb-1">
                            <div className="min-w-0 flex items-baseline gap-1.5">
                              <span
                                className="text-[#2563EB] dark:text-[#60A5FA] font-semibold select-none shrink-0"
                                aria-hidden="true"
                              >
                                &gt;
                              </span>
                              <span className="text-[#111827] dark:text-[#F3F4F6] font-medium break-all">
                                {run.commandText}
                              </span>
                            </div>
                            <span
                              className={`text-[11px] font-mono tabular-nums shrink-0 ${runMetaTone}`}
                            >
                              {runMetaText}
                            </span>
                          </div>

                          {/* Output Lines */}
                          {run.lines.length > 0 ? (
                            <div className="space-y-0">
                              {run.lines.map((line) => {
                                const segments = parseAnsiLine(line.text);
                                const isSystem = line.stream === "system";
                                const isStderr = line.stream === "stderr";
                                return (
                                  <div
                                    key={line.id}
                                    className={`leading-[20px] whitespace-pre-wrap break-words ${
                                      isSystem
                                        ? "text-[#2563EB] dark:text-[#60A5FA]"
                                        : isStderr
                                          ? "text-[#DC2626] dark:text-[#FCA5A5]"
                                          : "text-[#1F2937] dark:text-[#D1D5DB]"
                                    }`}
                                  >
                                    {segments.length === 0 ? (
                                      <span>&nbsp;</span>
                                    ) : (
                                      segments.map((seg, idx) => (
                                        <span key={idx} className={seg.className}>
                                          {seg.text}
                                        </span>
                                      ))
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : runIsRunning ? (
                            <div className="leading-[20px] text-[#6B7280] dark:text-[#6B7280]">
                              Waiting for output...
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Unified Recessed Prompt Input Row (Ad-Hoc / Stdin) */}
              <form
                onSubmit={(e) => void handlePromptSubmit(e, false)}
                className="shrink-0 bg-[#FFFFFF] dark:bg-[#111214] border-t border-[#E5E7EB] dark:border-[#262930] px-3 py-2 flex items-center gap-2 font-mono text-[12px]"
              >
                {/* Left Prefix: Engine Pill + Working Directory > */}
                <div className="flex items-center gap-1.5 shrink-0">
                  {isRunning ? (
                    <span className="h-6 px-1.5 rounded bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] text-[11px] font-semibold inline-flex items-center">
                      stdin
                    </span>
                  ) : (
                    <CustomSelect
                      value={activeEngineOverride}
                      onChange={(eng) => setActiveEngineOverride(eng)}
                      options={ENGINE_PROMPT_OPTIONS}
                      ariaLabel="Select shell engine"
                      size="ghost"
                      placement="top"
                      className="!h-6 !px-1.5 !gap-1 !text-[11.5px] !font-mono !font-semibold !text-[#111827] dark:!text-[#E5E7EB] !bg-[#F3F4F6] dark:!bg-[#181A1E] !border !border-[#E5E7EB] dark:!border-[#262930] hover:!border-[#D1D5DB] dark:hover:!border-[#374151]"
                      menuClassName="min-w-[164px]"
                    />
                  )}

                  {!isRunning && (
                    <span
                      title={displayCwd ?? "Global Root (will prompt for directory)"}
                      className="hidden md:inline-block max-w-[200px] truncate text-[11.5px] text-[#6B7280] dark:text-[#9CA3AF]"
                    >
                      {displayCwd ?? "Global Root"}
                    </span>
                  )}

                  <span
                    className="text-[#2563EB] dark:text-[#60A5FA] font-semibold select-none"
                    aria-hidden="true"
                  >
                    &gt;
                  </span>
                </div>

                {/* Center: Borderless Inline Input */}
                <input
                  ref={inputRef}
                  type="text"
                  value={promptInput}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setPromptInput(nextVal);
                    setHistoryCursor(-1);
                    if (!nextVal.trim()) {
                      setManualLaunchOverride(null);
                    }
                  }}
                  onKeyDown={handlePromptKeyDown}
                  placeholder={
                    isRunning
                      ? "Send stdin to running process..."
                      : displayCwd
                        ? `Run command in ${displayCwd}...`
                        : "Run command in Global Root..."
                  }
                  className="flex-1 min-w-0 bg-transparent text-[12px] font-mono text-[#111827] dark:text-[#F3F4F6] placeholder-[#9CA3AF] dark:placeholder-[#6B7280] focus:outline-none"
                />

                {/* Right: Captured/Detached Toggle + Run / Send Button */}
                <div className="flex items-center gap-1.5 shrink-0">
                  {!isRunning && (
                    <button
                      type="button"
                      onClick={() =>
                        setManualLaunchOverride(
                          effectiveLaunchMode === "detached" ? "captured" : "detached"
                        )
                      }
                      title={
                        effectiveLaunchMode === "detached"
                          ? autoDetached && manualLaunchOverride === null
                            ? "Auto-detected GUI/IDE launcher (Detached) — click to force Captured"
                            : "Detached mode — click to switch to Captured"
                          : "Captured mode — click to switch to Detached"
                      }
                      className={`h-6 px-2 rounded-[5px] text-[11px] font-sans font-medium inline-flex items-center gap-1 transition-colors cursor-pointer ${
                        effectiveLaunchMode === "detached"
                          ? "text-[#2563EB] dark:text-[#60A5FA] bg-[#2563EB]/10 hover:bg-[#2563EB]/15"
                          : "text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                      }`}
                    >
                      {effectiveLaunchMode === "detached" ? (
                        <ExternalLink className="w-3 h-3" />
                      ) : (
                        <Terminal className="w-3 h-3" />
                      )}
                      <span className="hidden sm:inline">
                        {effectiveLaunchMode === "detached" ? "Detached" : "Captured"}
                      </span>
                    </button>
                  )}

                  <button
                    type="submit"
                    disabled={!promptInput.trim()}
                    title={
                      isRunning
                        ? "Send input to stdin (Enter)"
                        : "Run command (Enter · Shift+Enter for new tab)"
                    }
                    className="h-6 px-2.5 rounded-[5px] text-[11.5px] font-sans font-medium bg-[#2563EB] hover:bg-[#1D4ED8] text-white inline-flex items-center gap-1 transition-colors disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
                  >
                    <span>{isRunning ? "Send" : "Run"}</span>
                    <CornerDownLeft className="w-3 h-3" />
                  </button>
                </div>
              </form>
            </>
          ) : (
            /* Execution History View */
            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#E5E7EB] dark:divide-[#262930] bg-[#FFFFFF] dark:bg-[#111214]">
              {executions.length === 0 ? (
                <div className="h-full flex items-center justify-center text-[12px] text-[#6B7280] dark:text-[#9CA3AF]">
                  No commands executed yet.
                </div>
              ) : (
                executions.map((rec) => {
                  const statusDot = getTabDotClass(rec.status, rec.exitCode);
                  const isFailed =
                    rec.status !== "running" &&
                    (rec.status === "failed" ||
                      rec.status === "blocked" ||
                      (rec.exitCode !== null && rec.exitCode !== 0));
                  return (
                    <div
                      key={rec.id}
                      onClick={() => void inspectExecutionRecord(rec.id)}
                      className="px-3.5 py-2 flex items-center justify-between gap-3 hover:bg-[#F6F7F9] dark:hover:bg-[#181A1E] cursor-pointer transition-colors"
                    >
                      <div className="min-w-0 flex items-center gap-2.5">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDot}`} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <code className="text-[12px] font-mono text-[#111827] dark:text-[#F3F4F6] truncate">
                              {rec.commandText}
                            </code>
                            {rec.launchMode === "detached" && (
                              <span className="text-[10.5px] font-mono text-[#2563EB] dark:text-[#60A5FA] shrink-0">
                                detached
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF] truncate mt-0.5">
                            {ENGINE_LABELS[rec.engine]} · {rec.basePath} ·{" "}
                            {new Date(rec.startedAt).toLocaleTimeString()}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        {isFailed && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void explainExecutionError(rec.id);
                            }}
                            className="h-6 px-2 rounded-[5px] text-[11px] font-medium text-[#DC2626] dark:text-[#F87171] bg-[#DC2626]/10 hover:bg-[#DC2626]/15 cursor-pointer"
                          >
                            Explain
                          </button>
                        )}
                        <span className="text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF]">
                          {rec.status === "running"
                            ? "Running"
                            : rec.status === "killed"
                              ? `Killed · ${formatDuration(rec.durationMs)}`
                              : `Exit ${rec.exitCode ?? 0} · ${formatDuration(rec.durationMs)}`}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
