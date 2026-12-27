"use client";

import { ChevronDown, ChevronUp, Lightbulb } from "lucide-react";
import { useState } from "react";
import type { LiveAgentStreamState } from "@/lib/harness/events";
import { resolveModelSpec } from "@/lib/model-spec";
import type { AgentIdentifyResponse, FieldGuideEntry } from "@/lib/schema";
import { IdentifyingProgressCard } from "./IdentifyResultView";
import {
  ActiveSkillsList,
  DEFAULT_MODEL_NAME,
  PipelineTraceList,
  TokenUsageStrip,
} from "./ReasoningTraceView";
import { GuideCover } from "./SafeImage";
import { ThinkingDuration } from "./ThinkingDuration";

type DesktopLeftAuxPanelProps = {
  result: AgentIdentifyResponse | null;
  isIdentifying: boolean;
  liveStream?: LiveAgentStreamState | null;
  modelName?: string;
  recentEntries: FieldGuideEntry[];
  onOpenRecentEntry: (entry: FieldGuideEntry) => void;
};

function FieldGuideIntroContent({
  modelName = DEFAULT_MODEL_NAME,
  recentEntries,
  onOpenRecentEntry,
  compact = false,
}: {
  modelName?: string;
  recentEntries: FieldGuideEntry[];
  onOpenRecentEntry: (entry: FieldGuideEntry) => void;
  compact?: boolean;
}) {
  const modelDisplayName = resolveModelSpec(modelName, {
    allowEnvOverrides: false,
  }).displayName;
  return (
    <div className="guide-tips subtle-scroll min-h-0 flex-1 overflow-y-auto">
      {recentEntries.length > 0 && (
        <div className="mb-4 border-b border-rule pb-4">
          <h3 className="mb-3 text-sm font-semibold text-ink">最近收录图鉴</h3>
          <div className="grid grid-cols-3 gap-2.5">
            {recentEntries.slice(0, 3).map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => onOpenRecentEntry(entry)}
                className="group overflow-hidden rounded-xl border border-line bg-canvas text-left transition hover:border-pine/50"
              >
                <div className="aspect-[4/3] w-full overflow-hidden bg-muted">
                  <GuideCover
                    entry={entry}
                    className="h-full w-full object-cover transition group-hover:scale-105"
                  />
                </div>
                <div className="truncate px-2 py-1.5 text-[11px] font-medium text-ink">
                  {entry.result.identification?.common_name ?? "未命名样本"}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
      <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
        <Lightbulb size={17} className="text-pine" />
        识别小贴士
      </h3>
      <ul className="tips">
        <li>拍清整体轮廓，再补拍叶脉、菌褶或翅纹等特征。</li>
        <li>保持光线充足、主体清晰，尽量避免遮挡。</li>
        <li>识别结果仅供参考，请勿据此采食野生动植物。</li>
      </ul>
      {!compact && (
        <p className="tip-sources mt-3 border-t border-rule pt-3 text-xs leading-relaxed text-caption">
          {modelDisplayName} 深度形态推理 · iNaturalist / Wikipedia
        </p>
      )}
    </div>
  );
}

function ResultReasoningCard({
  result,
  modelName = DEFAULT_MODEL_NAME,
  recentEntries,
  onOpenRecentEntry,
}: {
  result: AgentIdentifyResponse;
  modelName?: string;
  recentEntries: FieldGuideEntry[];
  onOpenRecentEntry: (entry: FieldGuideEntry) => void;
}) {
  const [subTab, setSubTab] = useState<"thinking" | "guide">("thinking");
  const [thinkingOpen, setThinkingOpen] = useState(false);

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl border border-line bg-surface p-5">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rule pb-3">
        <span className="font-editorial text-sm font-semibold text-ink">
          识别详情
        </span>
        <div className="studio-tabs detail-tabs flex">
          <button
            type="button"
            onClick={() => setSubTab("thinking")}
            aria-pressed={subTab === "thinking"}
          >
            思考与核验
          </button>
          <button
            type="button"
            onClick={() => setSubTab("guide")}
            aria-pressed={subTab === "guide"}
          >
            图鉴说明
          </button>
        </div>
      </div>

      {subTab === "guide" ? (
        <div className="mt-2.5 flex min-h-0 flex-1 flex-col overflow-hidden">
          <FieldGuideIntroContent
            modelName={modelName}
            recentEntries={recentEntries}
            onOpenRecentEntry={onOpenRecentEntry}
            compact
          />
        </div>
      ) : (
        <div className="subtle-scroll mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
          <ActiveSkillsList skills={result.active_skills} compact />

          <TokenUsageStrip
            usage={result.usage}
            cumulativeUsage={result.cumulative_usage}
            compact
          />

          {/* Default-collapsed model thinking process */}
          <div className="rounded-2xl border border-rule bg-canvas px-3.5 py-2.5">
            <button
              type="button"
              onClick={() => setThinkingOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-ink transition hover:text-pine"
            >
              <span className="min-w-0">
                {modelName} 思考过程
                {result.thinking_summary
                  ? `（${result.thinking_summary.length} 字）`
                  : "（无摘要）"}
              </span>
              <span className="inline-flex shrink-0 items-center gap-2">
                <ThinkingDuration trace={result.pipeline_trace} />
                {thinkingOpen ? (
                  <ChevronUp className="h-4 w-4 text-caption" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-caption" />
                )}
              </span>
            </button>
            {thinkingOpen && (
              <div className="subtle-scroll mt-2.5 max-h-60 overflow-y-auto border-t border-rule pt-2.5 text-xs leading-[1.75] whitespace-pre-wrap text-body">
                {result.thinking_summary || "本次请求未返回额外的思考摘要文本。"}
              </div>
            )}
          </div>

          <PipelineTraceList
            trace={result.pipeline_trace}
            spans={result.trace_spans}
            traceId={result.trace_id}
            modelName={modelName}
            activeSkills={result.active_skills}
            usage={result.usage}
            cumulativeUsage={result.cumulative_usage}
            compact
          />
        </div>
      )}
    </section>
  );
}

export function DesktopLeftAuxPanel({
  result,
  isIdentifying,
  liveStream,
  modelName = DEFAULT_MODEL_NAME,
  recentEntries,
  onOpenRecentEntry,
}: DesktopLeftAuxPanelProps) {
  if (isIdentifying) {
    return (
      <IdentifyingProgressCard compact liveStream={liveStream} />
    );
  }

  if (result) {
    const resultKey = `${result.status}-${result.identification?.scientific_name ?? ""}-${result.reply_markdown.length}`;
    return (
      <ResultReasoningCard
        key={resultKey}
        result={result}
        modelName={modelName}
        recentEntries={recentEntries}
        onOpenRecentEntry={onOpenRecentEntry}
      />
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl border border-line bg-surface p-5">
      <FieldGuideIntroContent
        modelName={modelName}
        recentEntries={recentEntries}
        onOpenRecentEntry={onOpenRecentEntry}
      />
    </section>
  );
}
