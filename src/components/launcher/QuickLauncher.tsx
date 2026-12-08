import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  CornerDownLeft,
  ExternalLink,
  Folder,
  Globe,
  MessageSquare,
  Play,
  Search,
  SquarePen,
  Terminal,
  X,
} from "lucide-react";
import { useOmniStore } from "../../store/useOmniStore";
import { runtimeBridge } from "../../lib/bridge";
import { parseCommandVariables } from "../../lib/variables";
import {
  isKnownDetachedLauncher,
  resolveEffectiveLaunchMode,
} from "../../lib/launchMode";
import { CustomSelect, type CustomSelectOption } from "../ui/CustomSelect";
import {
  AiConversationBody,
  AiMentionComposer,
  formatRelativeChatTime,
} from "../ai/AiDrawer";
import { MiniConsoleStrip } from "./MiniConsoleStrip";
import {
  ENGINE_LABELS,
  type CommandItem,
  type EngineType,
  type LaunchMode,
  type Project,
} from "../../types/omnicommand";

type LauncherMode = "commands" | "ai";

type LauncherEntry =
  | { kind: "adhoc"; commandText: string }
  | { kind: "command"; command: CommandItem; projectName: string | null }
  | { kind: "project"; project: Project };

const ENGINE_OPTIONS: CustomSelectOption<EngineType>[] = [
  { value: "powershell", label: "PowerShell" },
  { value: "cmd", label: "CMD" },
  { value: "python", label: "Python" },
  { value: "linux", label: "Linux" },
  { value: "git", label: "Git" },
];

function fuzzyScore(needle: string, haystack: string): number {
  const q = needle.toLowerCase().trim();
  const target = haystack.toLowerCase();
  if (!q) return 1;
  if (target.includes(q)) return 100 - target.indexOf(q);
  let qi = 0;
  for (let i = 0; i < target.length && qi < q.length; i++) {
    if (target[i] === q[qi]) qi++;
  }
  return qi === q.length ? 30 : 0;
}

interface QuickLauncherProps {
  standalone?: boolean;
}

export function QuickLauncher({ standalone = false }: QuickLauncherProps) {
  const open = useOmniStore((s) => s.launcherOpen);
  const setLauncherOpen = useOmniStore((s) => s.setLauncherOpen);
  const projects = useOmniStore((s) => s.projects);
  const commands = useOmniStore((s) => s.commands);
  const executions = useOmniStore((s) => s.executions);
  const activeEngineOverride = useOmniStore((s) => s.activeEngineOverride);
  const setActiveEngineOverride = useOmniStore((s) => s.setActiveEngineOverride);
  const selectProject = useOmniStore((s) => s.selectProject);
  const runStoredCommandInteractive = useOmniStore((s) => s.runStoredCommandInteractive);
  const runAdhocCommandInteractive = useOmniStore((s) => s.runAdhocCommandInteractive);
  const syncFromBackend = useOmniStore((s) => s.syncFromBackend);
  const focusStudioTarget = useOmniStore((s) => s.focusStudioTarget);
  const setAiDrawerOpen = useOmniStore((s) => s.setAiDrawerOpen);

  // AI chat session state
  const chatSessions = useOmniStore((s) => s.chatSessions);
  const activeChatId = useOmniStore((s) => s.activeChatId);
  const chatMessages = useOmniStore((s) => s.chatMessages);
  const aiBusy = useOmniStore((s) => s.aiBusy);
  const pendingApprovals = useOmniStore((s) => s.pendingApprovals);
  const pendingOptionPrompt = useOmniStore((s) => s.pendingOptionPrompt);
  const selectChatSession = useOmniStore((s) => s.selectChatSession);
  const clearChatHistory = useOmniStore((s) => s.clearChatHistory);

  // Interactive modals that may open above standalone launcher
  const hasInteractiveModal = useOmniStore(
    (s) =>
      Boolean(s.basePathPicker) ||
      Boolean(s.confirmRunModal) ||
      Boolean(s.variablePromptModal) ||
      s.providerSetupModalOpen
  );

  const [mode, setMode] = useState<LauncherMode>("commands");
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [adhocLaunchOverride, setAdhocLaunchOverride] = useState<LaunchMode | null>(null);
  const [commandsMiniExecId, setCommandsMiniExecId] = useState<string | null>(null);
  const [aiMiniExecId, setAiMiniExecId] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastSeenExecIdRef = useRef<string | null>(executions[0]?.id ?? null);
  const isTauri = runtimeBridge.isTauri();

  const adhocCandidateText = useMemo(() => {
    const trimmed = query.trim();
    return trimmed.startsWith(">") ? trimmed.slice(1).trim() : trimmed;
  }, [query]);

  const autoDetectedAdhocDetached = useMemo(
    () => isKnownDetachedLauncher(adhocCandidateText),
    [adhocCandidateText]
  );

  const effectiveAdhocLaunchMode: LaunchMode =
    adhocLaunchOverride ?? (autoDetectedAdhocDetached ? "detached" : "captured");

  // Reset ad-hoc manual override when query clears
  useEffect(() => {
    if (!query.trim()) {
      setAdhocLaunchOverride(null);
    }
  }, [query]);

  // Reset state & focus when overlay opens
  useEffect(() => {
    if (!standalone && open) {
      setQuery("");
      setSelectedIdx(0);
      setAdhocLaunchOverride(null);
      if (mode === "commands") {
        window.setTimeout(() => inputRef.current?.focus(), 15);
      }
    }
  }, [standalone, open, mode]);

  // Refocus command search input when switching back to Commands mode
  useEffect(() => {
    if ((standalone || open) && mode === "commands") {
      window.setTimeout(() => inputRef.current?.focus(), 15);
    }
  }, [standalone, open, mode]);

  // Subscribe to native Tauri "omnicommand:launcher-shown" event for standalone window
  useEffect(() => {
    if (!standalone) return;
    let active = true;
    let unsub: (() => void) | undefined;

    void runtimeBridge.subscribeLauncherShown(() => {
      if (!active) return;
      void syncFromBackend("all");
      setQuery("");
      setSelectedIdx(0);
      setAdhocLaunchOverride(null);

      // Clear finished mini-console from previous session; keep if still running
      const currentExecs = useOmniStore.getState().executions;
      setCommandsMiniExecId((prev) => {
        if (!prev) return null;
        const found = currentExecs.find((e) => e.id === prev);
        return found?.status === "running" ? prev : null;
      });

      // Default AI chat selector to + New Chat when opening fresh & idle
      const store = useOmniStore.getState();
      if (!store.aiBusy && store.pendingApprovals.length === 0 && !store.pendingOptionPrompt) {
        if (store.activeChatId !== null && store.chatMessages.length === 0) {
          void store.selectChatSession(null);
        }
      }

      window.setTimeout(() => inputRef.current?.focus(), 20);
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unsub = fn;
      }
    });

    return () => {
      active = false;
      unsub?.();
    };
  }, [standalone, syncFromBackend]);

  // Capture any AI-triggered execution started while in AI Assistant mode so we display the inline mini-console strip
  useEffect(() => {
    const newest = executions[0];
    if (!newest) return;
    if (newest.id !== lastSeenExecIdRef.current) {
      lastSeenExecIdRef.current = newest.id;
      if (
        (standalone || open) &&
        mode === "ai" &&
        newest.triggeredBy === "ai" &&
        newest.launchMode !== "detached"
      ) {
        setAiMiniExecId(newest.id);
      }
    }
  }, [executions, standalone, open, mode]);

  const entries = useMemo<LauncherEntry[]>(() => {
    const trimmed = query.trim();
    if (trimmed.startsWith(">")) {
      const cmdText = trimmed.slice(1).trim();
      return cmdText ? [{ kind: "adhoc", commandText: cmdText }] : [];
    }

    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const scored: Array<{ score: number; entry: LauncherEntry }> = [];

    for (const cmd of commands) {
      const proj = cmd.projectId ? projectMap.get(cmd.projectId) ?? null : null;
      const hay = `${cmd.name} ${cmd.alias} ${cmd.command} ${proj?.name ?? "Global Root"}`;
      const score = fuzzyScore(trimmed, hay);
      if (score > 0) {
        scored.push({
          score: score + 10,
          entry: { kind: "command", command: cmd, projectName: proj?.name ?? null },
        });
      }
    }

    for (const proj of projects) {
      const hay = `${proj.name} ${proj.basePath}`;
      const score = fuzzyScore(trimmed, hay);
      if (score > 0) {
        scored.push({ score, entry: { kind: "project", project: proj } });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const list = scored.slice(0, 12).map((s) => s.entry);

    if (trimmed.length > 0) {
      list.push({ kind: "adhoc", commandText: trimmed });
    }
    return list;
  }, [query, projects, commands]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  // Dynamic height adjustment for standalone Tauri Quick Launcher window
  useEffect(() => {
    if (!standalone || !isTauri) return;
    let targetHeight = 200;

    if (hasInteractiveModal) {
      targetHeight = 540;
    } else if (mode === "ai") {
      const hasAiContent =
        chatMessages.length > 0 ||
        aiBusy ||
        pendingApprovals.length > 0 ||
        Boolean(pendingOptionPrompt) ||
        Boolean(aiMiniExecId);
      targetHeight = hasAiContent ? 520 : 360;
    } else {
      const headerAndSearch = 128;
      const listHeight =
        entries.length === 0 ? 74 : Math.min(248, entries.length * 52 + 12);
      const miniConsoleHeight = commandsMiniExecId ? 156 : 0;
      targetHeight = Math.max(180, Math.min(520, headerAndSearch + listHeight + miniConsoleHeight));
    }

    void runtimeBridge.setLauncherHeight(targetHeight);
  }, [
    standalone,
    isTauri,
    hasInteractiveModal,
    mode,
    entries.length,
    commandsMiniExecId,
    chatMessages.length,
    aiBusy,
    pendingApprovals.length,
    pendingOptionPrompt,
    aiMiniExecId,
  ]);

  const activeMiniExecId = mode === "ai" ? aiMiniExecId : commandsMiniExecId;

  const dismissLauncher = useCallback(() => {
    if (standalone) {
      if (isTauri) {
        void runtimeBridge.hideLauncherWindow();
      } else {
        setQuery("");
        setCommandsMiniExecId(null);
      }
      return;
    }
    setLauncherOpen(false);
  }, [standalone, isTauri, setLauncherOpen]);

  const handleOpenStudio = useCallback(
    async (opts?: { chatId?: string | null; executionId?: string | null }) => {
      const targetChatId =
        opts?.chatId !== undefined ? opts.chatId : mode === "ai" ? activeChatId : null;
      const targetExecId =
        opts?.executionId !== undefined ? opts.executionId : activeMiniExecId;

      if (standalone) {
        await runtimeBridge.openMainStudio({
          chatId: targetChatId,
          executionId: targetExecId,
        });
        return;
      }

      setLauncherOpen(false);
      if (mode === "ai" && !targetChatId) {
        setAiDrawerOpen(true);
      }
      if (targetChatId || targetExecId) {
        await focusStudioTarget({
          chatId: targetChatId,
          executionId: targetExecId,
        });
      }
    },
    [standalone, mode, activeChatId, activeMiniExecId, setLauncherOpen, setAiDrawerOpen, focusStudioTarget]
  );

  const handleOpenFullConsole = useCallback(
    (executionId: string) => {
      void handleOpenStudio({ chatId: null, executionId });
    },
    [handleOpenStudio]
  );

  const chatSelectOptions = useMemo<CustomSelectOption<string>[]>(
    () => [
      {
        value: "__new__",
        label: "+ New Chat",
        subtitle: "Start a fresh conversation",
      },
      ...chatSessions.slice(0, 15).map((s, idx) => ({
        value: s.id,
        label: s.title,
        subtitle: `${s.messages.length} msgs · ${formatRelativeChatTime(s.updatedAt)}`,
        dividerBefore: idx === 0,
      })),
    ],
    [chatSessions]
  );

  if (!standalone && !open) return null;

  const executeEntry = async (entry: LauncherEntry) => {
    if (entry.kind === "project") {
      selectProject(entry.project.id);
      if (standalone) {
        await handleOpenStudio({ chatId: null, executionId: null });
      } else {
        setLauncherOpen(false);
      }
      return;
    }

    if (entry.kind === "command") {
      const resolved = resolveEffectiveLaunchMode(
        entry.command.command,
        entry.command.launchMode
      );
      const record = await runStoredCommandInteractive(entry.command);
      if (!record) return;

      const finalMode = record.launchMode ?? resolved.mode;
      if (finalMode === "detached") {
        dismissLauncher();
      } else {
        setCommandsMiniExecId(record.id);
      }
      return;
    }

    const record = await runAdhocCommandInteractive({
      commandText: entry.commandText,
      engine: activeEngineOverride,
      launchMode: effectiveAdhocLaunchMode,
      respectExplicitCaptured: adhocLaunchOverride === "captured",
    });
    if (!record) return;

    const finalMode = record.launchMode ?? effectiveAdhocLaunchMode;
    if (finalMode === "detached") {
      dismissLauncher();
    } else {
      setCommandsMiniExecId(record.id);
    }
  };

  const handleCommandsKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      dismissLauncher();
    } else if (e.key === "Tab") {
      e.preventDefault();
      setMode("ai");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(entries.length - 1, 0), i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && entries[selectedIdx]) {
      e.preventDefault();
      void executeEntry(entries[selectedIdx]);
    }
  };

  const sizeClasses =
    standalone && isTauri
      ? "h-screen"
      : mode === "ai"
        ? "max-w-[680px] h-[540px] max-h-full"
        : "max-w-[680px] max-h-full";

  const panelCard = (
    <div
      role="dialog"
      aria-modal={!standalone}
      aria-label="OmniCommand Quick Launcher"
      className={`w-full ${sizeClasses} rounded-xl border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214] text-[#111827] dark:text-[#F3F4F6] shadow-2xl overflow-hidden grid grid-rows-[auto_minmax(0,1fr)]`}
    >
      {/* Top Mode Switcher & Studio Action Bar */}
      <div className="h-11 px-3 border-b border-[#E5E7EB] dark:border-[#262930] bg-[#F6F7F9] dark:bg-[#181A1E] flex items-center justify-between gap-2 shrink-0 select-none">
        <div
          role="tablist"
          aria-label="Quick Launcher Mode"
          className="inline-flex items-center p-0.5 rounded-lg bg-black/[0.04] dark:bg-[#111214] border border-[#E5E7EB] dark:border-[#262930]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "commands"}
            onClick={() => setMode("commands")}
            className={`h-7 px-2.5 rounded-md text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              mode === "commands"
                ? "bg-[#FFFFFF] dark:bg-[#1F232B] text-[#111827] dark:text-[#F3F4F6] shadow-xs"
                : "text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>Commands</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "ai"}
            onClick={() => setMode("ai")}
            className={`h-7 px-2.5 rounded-md text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              mode === "ai"
                ? "bg-[#FFFFFF] dark:bg-[#1F232B] text-[#111827] dark:text-[#F3F4F6] shadow-xs"
                : "text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>AI Assistant</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="hidden sm:inline text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] px-1.5 py-0.5 rounded border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214]">
            Tab
          </span>
          <button
            type="button"
            onClick={() => void handleOpenStudio()}
            className="h-7 px-2.5 rounded-md border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214] hover:border-[#2563EB] text-[11.5px] font-medium text-[#111827] dark:text-[#F3F4F6] inline-flex items-center gap-1 transition-colors whitespace-nowrap cursor-pointer"
          >
            <span>Open in Studio</span>
            <ArrowUpRight className="w-3 h-3" />
          </button>
          {(!standalone || isTauri) && (
            <button
              type="button"
              onClick={dismissLauncher}
              aria-label="Close Quick Launcher"
              title="Close (Esc)"
              className="h-7 w-7 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center justify-center transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Mode 1: Commands Search & Execution */}
      {mode === "commands" ? (
        <div onKeyDown={handleCommandsKeyDown} className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {/* Search Input Row */}
          <div className="px-3.5 h-12 flex items-center gap-2 border-b border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#111214] shrink-0">
            <Search className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF] shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder='Search commands, projects, or "> command" (Tab for AI)...'
              className="flex-1 min-w-0 bg-transparent text-[13.5px] text-[#111827] dark:text-[#F3F4F6] placeholder:text-[#6B7280] dark:placeholder:text-[#9CA3AF] focus:outline-none"
            />

            {adhocCandidateText.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setAdhocLaunchOverride(
                    effectiveAdhocLaunchMode === "detached" ? "captured" : "detached"
                  )
                }
                title={
                  effectiveAdhocLaunchMode === "detached"
                    ? "Detached launch (GUI/IDE). Click to capture in console."
                    : "Captured console launch. Click to launch detached."
                }
                className={`h-6 px-2 rounded border text-[10.5px] font-medium inline-flex items-center gap-1 shrink-0 transition-colors cursor-pointer ${
                  effectiveAdhocLaunchMode === "detached"
                    ? "border-[#2563EB]/45 bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA]"
                    : "border-[#E5E7EB] dark:border-[#262930] text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
                }`}
              >
                {effectiveAdhocLaunchMode === "detached" && (
                  <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                )}
                <span>{effectiveAdhocLaunchMode === "detached" ? "Detached" : "Captured"}</span>
              </button>
            )}

            <CustomSelect
              ariaLabel="Ad-hoc command engine"
              size="ghost"
              align="right"
              value={activeEngineOverride}
              onChange={(val) => setActiveEngineOverride(val)}
              options={ENGINE_OPTIONS}
              className="shrink-0"
            />
          </div>

          {/* Filtered Results List */}
          <div className="flex-1 min-h-0 max-h-[268px] overflow-y-auto py-1.5">
            {entries.length === 0 ? (
              <div className="px-4 py-6 text-center text-[12.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                No stored commands or projects yet. Type{" "}
                <code className="font-mono text-[#111827] dark:text-[#F3F4F6]">
                  &gt; git status
                </code>{" "}
                to run an ad-hoc command, or press{" "}
                <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">Tab</span> for AI
                Assistant.
              </div>
            ) : (
              entries.map((entry, idx) => {
                const active = idx === selectedIdx;
                if (entry.kind === "command") {
                  const { command, projectName } = entry;
                  const vars = parseCommandVariables(command.command);
                  const isDetached =
                    resolveEffectiveLaunchMode(command.command, command.launchMode).mode ===
                    "detached";

                  return (
                    <button
                      key={command.id}
                      type="button"
                      onMouseEnter={() => setSelectedIdx(idx)}
                      onClick={() => void executeEntry(entry)}
                      className={`w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2563EB]/12 text-[#111827] dark:text-[#F3F4F6]"
                          : "text-[#111827] dark:text-[#F3F4F6] hover:bg-black/[0.03] dark:hover:bg-white/[0.03]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {command.projectId ? (
                          <Play className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                        ) : (
                          <Globe className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium truncate flex items-center gap-1.5">
                            <span className="truncate">{command.name}</span>
                            {command.alias && (
                              <span className="text-[11px] font-mono text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
                                :{command.alias}
                              </span>
                            )}
                            {isDetached && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[#2563EB]/35 bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] text-[10px] font-medium shrink-0">
                                <ExternalLink className="w-2.5 h-2.5" />
                                Detached
                              </span>
                            )}
                            {vars.length > 0 && (
                              <span className="px-1 py-0.5 rounded text-[10px] font-mono text-[#6B7280] dark:text-[#9CA3AF] bg-black/[0.05] dark:bg-white/[0.07] shrink-0">
                                {vars.length === 1 ? vars[0].rawToken : `{${vars.length} vars}`}
                              </span>
                            )}
                          </div>
                          <div className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] truncate">
                            {command.command}
                          </div>
                        </div>
                      </div>
                      <div className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] flex items-center gap-1.5 shrink-0">
                        <span className="truncate max-w-[110px]">
                          {projectName ?? "Global Root"}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{ENGINE_LABELS[command.engine]}</span>
                      </div>
                    </button>
                  );
                }

                if (entry.kind === "project") {
                  return (
                    <button
                      key={entry.project.id}
                      type="button"
                      onMouseEnter={() => setSelectedIdx(idx)}
                      onClick={() => void executeEntry(entry)}
                      className={`w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2563EB]/12 text-[#111827] dark:text-[#F3F4F6]"
                          : "text-[#111827] dark:text-[#F3F4F6]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Folder className="w-3.5 h-3.5 text-[#6B7280] dark:text-[#9CA3AF] shrink-0" />
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium truncate">
                            {entry.project.name}
                          </div>
                          <div className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] truncate">
                            {entry.project.basePath}
                          </div>
                        </div>
                      </div>
                      <span className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
                        Open in Studio
                      </span>
                    </button>
                  );
                }

                return (
                  <button
                    key={`adhoc-${entry.commandText}`}
                    type="button"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => void executeEntry(entry)}
                    className={`w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                      active
                        ? "bg-[#2563EB]/12 text-[#111827] dark:text-[#F3F4F6]"
                        : "text-[#111827] dark:text-[#F3F4F6]"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Terminal className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium truncate flex items-center gap-1.5">
                          <span>Run ad-hoc in {ENGINE_LABELS[activeEngineOverride]}</span>
                          {effectiveAdhocLaunchMode === "detached" && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[#2563EB]/35 bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] text-[10px] font-medium shrink-0">
                              <ExternalLink className="w-2.5 h-2.5" />
                              Detached
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] truncate">
                          {entry.commandText}
                        </div>
                      </div>
                    </div>
                    <CornerDownLeft className="w-3.5 h-3.5 text-[#6B7280] shrink-0" />
                  </button>
                );
              })
            )}
          </div>

          {/* Inline Mini-Console for Captured Executions */}
          {commandsMiniExecId && (
            <MiniConsoleStrip
              executionId={commandsMiniExecId}
              onOpenFullConsole={handleOpenFullConsole}
              onDismiss={() => setCommandsMiniExecId(null)}
            />
          )}

          {/* Footer Shortcuts Bar */}
          <div className="px-3.5 py-1.5 border-t border-[#E5E7EB] dark:border-[#262930] bg-[#F6F7F9] dark:bg-[#181A1E] flex items-center justify-between text-[11px] text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
            <span>↑↓ Navigate · Enter Run · Tab AI</span>
            <span>Prefix &gt; for ad-hoc</span>
          </div>
        </div>
      ) : (
        /* Mode 2: Inline AI Assistant — strict 3-row grid guarantees composer stays pinned at bottom */
        <div className="min-h-0 h-full overflow-hidden grid grid-rows-[auto_minmax(0,1fr)_auto] bg-[#F6F7F9] dark:bg-[#181A1E]">
          {/* Row 1: Chat Session Selector Sub-Header */}
          <div className="h-10 px-3.5 border-b border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#14161A] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <span className="text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF] shrink-0">
                Session
              </span>
              <CustomSelect
                ariaLabel="Chat session"
                size="sm"
                value={activeChatId ?? "__new__"}
                onChange={(val) => void selectChatSession(val === "__new__" ? null : val)}
                options={chatSelectOptions}
                className="max-w-[260px] min-w-[150px]"
              />
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={clearChatHistory}
                disabled={chatMessages.length === 0 || aiBusy}
                title="Start New Chat"
                aria-label="Start New Chat"
                className="h-7 px-2 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35 inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer"
              >
                <SquarePen className="w-3 h-3" />
                <span>New</span>
              </button>
            </div>
          </div>

          {/* Row 2: Strictly Bounded Scrollable Conversation Body */}
          <div className="min-h-0 overflow-hidden flex flex-col">
            <AiConversationBody
              compact
              onOpenSettings={() => void handleOpenStudio({ chatId: activeChatId })}
            />
          </div>

          {/* Row 3: Always-Visible Mini-Console (optional) + Chat Composer */}
          <div className="flex flex-col">
            {aiMiniExecId && (
              <MiniConsoleStrip
                executionId={aiMiniExecId}
                onOpenFullConsole={handleOpenFullConsole}
                onDismiss={() => setAiMiniExecId(null)}
              />
            )}

            <AiMentionComposer
              compact
              autoFocus
              onEscape={dismissLauncher}
              onTabSwitch={() => setMode("commands")}
            />
          </div>
        </div>
      )}
    </div>
  );

  if (standalone) {
    return panelCard;
  }

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setLauncherOpen(false);
      }}
      className="fixed inset-0 z-50 bg-black/45 flex items-start justify-center pt-10 pb-6 px-4 overflow-hidden"
    >
      {panelCard}
    </div>
  );
}
