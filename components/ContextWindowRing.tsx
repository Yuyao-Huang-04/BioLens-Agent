"use client";

import { useEffect, useRef, useState } from "react";
import {
  formatTokenCount,
  formatUsagePercent,
} from "@/lib/context-window";
import { CONTEXT_COMPACTION_TRIGGER_RATIO } from "@/lib/harness/context-compaction";
import type { TokenUsage } from "@/lib/schema";

type ContextWindowRingProps = {
  usage: TokenUsage;
  modelName?: string;
  messageCount?: number;
  maxMessages?: number;
  size?: number;
  placement?: "bottom" | "top";
  label?: string;
};

export function ContextWindowRing({
  usage,
  modelName = "gemma-4-31b-it",
  messageCount,
  maxMessages,
  size = 24,
  placement = "bottom",
  label = "当前对话上下文",
}: ContextWindowRingProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);

  const isOpen = hoverOpen || pinnedOpen;

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const limit = Math.max(1, usage.context_window);
  const used = Math.max(0, usage.total_tokens);
  const rawRatio = Math.min(1, used / limit);
  const rawPct = rawRatio * 100;

  // Keep a visible minimum arc (3%) whenever at least 1 token is used
  const visualRatio =
    used <= 0 ? 0 : Math.min(1, Math.max(0.03, rawRatio));

  const compactionTriggerPct = Math.round(
    CONTEXT_COMPACTION_TRIGGER_RATIO * 100,
  );
  const willAutoCompact = rawPct >= compactionTriggerPct;

  const ringColor =
    rawPct > 85
      ? "#B42318"
      : rawPct >= compactionTriggerPct
        ? "#9A5B13"
        : "#1E4D36";

  const pctText = formatUsagePercent(used, limit);
  const compactRatioText = `${formatTokenCount(used)} / ${formatTokenCount(limit)}`;
  const exactRatioText = `${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} tokens`;

  // SVG hollow ring geometry in 24x24 viewBox
  const strokeWidth = 3;
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - visualRatio);

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center"
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") setHoverOpen(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setHoverOpen(false);
      }}
    >
      <button
        type="button"
        onClick={() => {
          if (pinnedOpen) {
            setPinnedOpen(false);
            setHoverOpen(false);
          } else {
            setPinnedOpen(true);
          }
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) {
            setHoverOpen(true);
          }
        }}
        onBlur={(e) => {
          if (
            containerRef.current &&
            !containerRef.current.contains(e.relatedTarget as Node | null)
          ) {
            setHoverOpen(false);
            setPinnedOpen(false);
          }
        }}
        aria-label={`${label}：已使用 ${pctText}（${compactRatioText}）`}
        aria-expanded={isOpen}
        className="group flex items-center justify-center rounded-full p-1 transition hover:bg-[#F4F3EE] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1E4D36]/40"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          className="-rotate-90"
          aria-hidden="true"
        >
          {/* Empty hollow track */}
          <circle
            cx="12"
            cy="12"
            r={radius}
            fill="none"
            stroke="#E5E2D9"
            strokeWidth={strokeWidth}
          />
          {/* Progress arc */}
          {visualRatio > 0 && (
            <circle
              cx="12"
              cy="12"
              r={radius}
              fill="none"
              stroke={ringColor}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              className="transition-all duration-300"
            />
          )}
        </svg>
      </button>

      {/* Hover / Tap Popover Card */}
      {isOpen && (
        <div
          role="dialog"
          aria-label={label}
          className={`absolute right-0 z-50 w-64 max-w-[calc(100vw-2rem)] rounded-2xl border border-[#E8E6DF] bg-white p-4 text-left shadow-lg ${
            placement === "top" ? "bottom-full mb-2.5" : "top-full mt-2.5"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#1B241E]">
              {label}
            </span>
            <span className="rounded-full bg-[#F4F3EE] px-2 py-0.5 font-mono text-[10px] text-[#5B675E]">
              {modelName}
            </span>
          </div>

          <div className="mt-3 flex items-baseline justify-between gap-2">
            <span
              className="font-mono text-2xl font-semibold tracking-tight tabular-nums"
              style={{ color: ringColor }}
            >
              {pctText}
            </span>
            <span className="font-mono text-xs font-medium text-[#5B675E] tabular-nums">
              {compactRatioText}
            </span>
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#EFECE6]">
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{
                width: `${visualRatio * 100}%`,
                backgroundColor: ringColor,
              }}
            />
          </div>

          <div className="mt-1.5 font-mono text-[10.5px] text-[#8C968E] tabular-nums">
            {exactRatioText}
          </div>

          <div className="mt-3 divide-y divide-[#EFECE6] border-t border-[#EFECE6] pt-1 text-[11.5px]">
            <div className="flex items-center justify-between py-1.5">
              <span className="text-[#5B675E]">输入上下文 (Prompt)</span>
              <span className="font-mono text-[#1B241E] tabular-nums">
                {usage.prompt_tokens.toLocaleString("en-US")}
              </span>
            </div>

            {usage.thoughts_tokens > 0 && (
              <div className="flex items-center justify-between py-1.5">
                <span className="text-[#5B675E]">深度思考 (Thoughts)</span>
                <span className="font-mono text-[#1B241E] tabular-nums">
                  {usage.thoughts_tokens.toLocaleString("en-US")}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between py-1.5">
              <span className="text-[#5B675E]">模型输出 (Output)</span>
              <span className="font-mono text-[#1B241E] tabular-nums">
                {usage.candidates_tokens.toLocaleString("en-US")}
              </span>
            </div>

            {typeof messageCount === "number" &&
              typeof maxMessages === "number" && (
                <div className="flex items-center justify-between py-1.5">
                  <span className="text-[#5B675E]">对话轮次窗口</span>
                  <span className="font-mono text-[#1B241E] tabular-nums">
                    {messageCount} / {maxMessages} 条
                  </span>
                </div>
              )}
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[10.5px] text-[#8C968E]">
            <span>{usage.estimated ? "来源：实时估算" : "来源：API 实测"}</span>
            <span>上限 {formatTokenCount(limit)}</span>
          </div>

          <div
            className={`mt-2 rounded-xl border px-2.5 py-1.5 text-[10.5px] leading-relaxed ${
              willAutoCompact
                ? "border-[#E8D5B5] bg-[#FFFAEB] text-[#7A4A10]"
                : "border-[#EFECE6] bg-[#FAF9F6] text-[#5B675E]"
            }`}
          >
            {willAutoCompact
              ? `已达 ${compactionTriggerPct}% 自动压缩阈值，发送时将折叠早期对话并保留标本档案与近期原文。`
              : `上下文达 ${compactionTriggerPct}% 时将自动摘要压缩早期对话，保留标本档案与安全结论。`}
          </div>
        </div>
      )}
    </div>
  );
}
