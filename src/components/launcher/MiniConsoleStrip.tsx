import { useEffect, useMemo, useRef } from "react";
import { ArrowUpRight, Square, X } from "lucide-react";
import { useOmniStore } from "../../store/useOmniStore";
import { parseAnsiLine } from "../../lib/ansi";
import { ENGINE_LABELS } from "../../types/omnicommand";

interface MiniConsoleStripProps {
  executionId: string;
  onOpenFullConsole: (executionId: string) => void;
  onDismiss?: () => void;
}

export function MiniConsoleStrip({
  executionId,
  onOpenFullConsole,
  onDismiss,
}: MiniConsoleStripProps) {
  const executions = useOmniStore((s) => s.executions);
  const consoleLinesByExec = useOmniStore((s) => s.consoleLinesByExec);
  const stopActiveExecution = useOmniStore((s) => s.stopActiveExecution);
  const outputRef = useRef<HTMLDivElement | null>(null);

  const execution = useMemo(
    () => executions.find((e) => e.id === executionId) ?? null,
    [executions, executionId]
  );

  const tailLines = useMemo(() => {
    const all = consoleLinesByExec[executionId] ?? [];
    return all.slice(-8);
  }, [consoleLinesByExec, executionId]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [tailLines.length]);

  if (!execution) return null;

  const isRunning = execution.status === "running";
  const dotClass = isRunning
    ? "bg-[#2563EB] animate-pulse"
    : execution.exitCode === 0
      ? "bg-[#16A34A]"
      : execution.status === "killed"
        ? "bg-[#D97706]"
        : "bg-[#DC2626]";

  const statusText = isRunning
    ? "Running..."
    : execution.status === "killed"
      ? `Killed · ${execution.durationMs}ms`
      : `Exit ${execution.exitCode ?? "?"} · ${execution.durationMs}ms`;

  const statusColor = isRunning
    ? "text-[#2563EB] dark:text-[#60A5FA]"
    : execution.exitCode === 0
      ? "text-[#16A34A] dark:text-emerald-400"
      : execution.status === "killed"
        ? "text-[#D97706] dark:text-amber-400"
        : "text-[#DC2626] dark:text-red-400";

  return (
    <div className="shrink-0 border-t border-[#E5E7EB] dark:border-[#262930] bg-[#F6F7F9] dark:bg-[#14161A]">
      {/* Mini-console status header */}
      <div className="px-3.5 py-1.5 flex items-center justify-between gap-2 border-b border-[#E5E7EB] dark:border-[#262930]">
        <div className="flex items-center gap-2 min-w-0 text-[11.5px]">
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} />
          <span className={`font-mono font-medium tabular-nums shrink-0 ${statusColor}`}>
            {statusText}
          </span>
          <span aria-hidden="true" className="text-[#6B7280] dark:text-[#9CA3AF]">
            ·
          </span>
          <span className="font-mono text-[#111827] dark:text-[#E5E7EB] truncate">
            {execution.commandText}
          </span>
          <span className="text-[#6B7280] dark:text-[#9CA3AF] shrink-0 hidden sm:inline">
            ({ENGINE_LABELS[execution.engine]})
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isRunning && (
            <button
              type="button"
              onClick={() => void stopActiveExecution(execution.id)}
              className="h-5 px-2 rounded bg-[#DC2626] hover:bg-red-700 text-white text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              Kill
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenFullConsole(execution.id)}
            className="h-5 px-2 rounded border border-[#E5E7EB] dark:border-[#262930] bg-[#FFFFFF] dark:bg-[#181A1E] hover:border-[#2563EB] text-[10.5px] font-medium text-[#111827] dark:text-[#F3F4F6] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <span>Open Full Console</span>
            <ArrowUpRight className="w-3 h-3" />
          </button>
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss mini-console"
              className="h-5 w-5 rounded text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] inline-flex items-center justify-center cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Last 5-8 lines output strip */}
      <div
        ref={outputRef}
        className="px-3.5 py-2 max-h-[126px] overflow-y-auto font-mono text-[11px] leading-[1.45] bg-[#FFFFFF] dark:bg-[#111214]"
      >
        {tailLines.length === 0 ? (
          <div className="text-[#6B7280] dark:text-[#9CA3AF] font-sans text-[11px]">
            {isRunning ? "Streaming output..." : "No output captured."}
          </div>
        ) : (
          tailLines.map((line) => {
            const segments = parseAnsiLine(line.text);
            return (
              <div
                key={line.id}
                className={`whitespace-pre-wrap break-all ${
                  line.stream === "stderr"
                    ? "text-[#DC2626] dark:text-red-400"
                    : line.stream === "system"
                      ? "text-[#2563EB] dark:text-[#60A5FA]"
                      : "text-[#111827] dark:text-[#E5E7EB]"
                }`}
              >
                {segments.map((seg, idx) => (
                  <span key={idx} className={seg.className}>
                    {seg.text}
                  </span>
                ))}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
