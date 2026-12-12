"use client";

import { ChevronDown, ChevronUp, Leaf } from "lucide-react";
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
import { SafeImage } from "./SafeImage";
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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {!compact && (
        <div className="flex shrink-0 items-start gap-3 border-b border-[#EFECE6] pb-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#EFF4F0] text-[#1E4D36]">
            <Leaf className="h-4 w-4" strokeWidth={1.7} />
          </div>
          <div className="min-w-0">
            <h3 className="font-editorial text-base font-semibold tracking-tight text-[#1B241E]">
              自然博物识别图鉴
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-[#5B675E]">
              结合 {modelDisplayName} 深度形态推理与 iNaturalist / Wikipedia 权威档案，生成分类、形态与安全提示的物种专论。
            </p>
          </div>
        </div>
      )}

      <div className="subtle-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
        <div className="flex min-h-full flex-col justify-between gap-4">
          <div className="divide-y divide-[#EFECE6]">
            {[
              {
                num: "01",
                title: "多角度构图更准确",
                desc: "除整体轮廓外，建议补拍叶背脉络、花蕊、菌褶或虫体背面。",
              },
              {
                num: "02",
                title: "置信度驱动主动追问",
                desc: "置信度低于 75% 或特征遮挡时，将提示针对性补拍角度。",
              },
              {
                num: "03",
                title: "严守野外生命安全红线",
                desc: "自动标注剧毒野生菌、致敏汁液、宠物毒株与保护物种。",
              },
            ].map((tip) => (
              <div
                key={tip.num}
                className="flex items-start gap-3 py-3 first:pt-3 last:pb-1"
              >
                <span className="mt-0.5 font-mono text-[11px] text-[#8C968E]">
                  {tip.num}
                </span>
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[#1B241E]">
                    {tip.title}
                  </div>
                  <div className="mt-0.5 text-xs leading-relaxed text-[#5B675E]">
                    {tip.desc}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {recentEntries.length > 0 ? (
            <div className="mt-auto border-t border-[#EFECE6] pt-3.5">
              <div className="mb-2.5 text-[11px] font-medium tracking-wide text-[#8C968E]">
                最近收录图鉴
              </div>
              <div className="grid grid-cols-3 gap-2.5">
                {recentEntries.slice(0, 3).map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => onOpenRecentEntry(entry)}
                    className="group overflow-hidden rounded-xl border border-[#E8E6DF] bg-[#FAF9F6] text-left transition hover:border-[#1E4D36]/50"
                  >
                    <div className="aspect-[4/3] w-full overflow-hidden bg-[#F4F3EE]">
                      <SafeImage
                        src={
                          entry.thumbnails[0] ??
                          entry.result.identification?.verification
                            .reference_image_url
                        }
                        alt={entry.result.identification?.common_name ?? "图鉴记录"}
                        className="h-full w-full object-cover transition group-hover:scale-105"
                      />
                    </div>
                    <div className="truncate px-2 py-1.5 text-[11px] font-medium text-[#1B241E]">
                      {entry.result.identification?.common_name ?? "未命名样本"}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mt-auto border-t border-[#EFECE6] pt-3.5">
              <div className="rounded-2xl border border-[#EFECE6] bg-[#FAF9F6] p-3.5">
                <div className="mb-2.5 text-[11px] font-medium tracking-wide text-[#5B675E]">
                  支持识别类群与本地图鉴
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { name: "植物花卉", focus: "叶脉 · 花蕊 · 果实" },
                    { name: "野生菌类", focus: "菌盖 · 菌褶 · 菌柄" },
                    { name: "昆虫节肢", focus: "翅脉 · 斑纹 · 触角" },
                    { name: "鸟兽两爬", focus: "羽色 · 体型 · 鳞片" },
                  ].map((item) => (
                    <div
                      key={item.name}
                      className="rounded-xl border border-[#EAE8E1] bg-white px-2.5 py-2"
                    >
                      <div className="text-[11.5px] font-medium text-[#1B241E]">
                        {item.name}
                      </div>
                      <div className="mt-0.5 text-[10.5px] text-[#8C968E]">
                        {item.focus}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="mt-2.5 text-[11px] text-[#8C968E]">
                  识别完成后可一键收录至个人图鉴，本地离线随时回看
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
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
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl border border-[#E8E6DF] bg-white p-5">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#EFECE6] pb-3">
        <span className="font-editorial text-sm font-semibold text-[#1B241E]">
          思考过程与博物图鉴
        </span>
        <div className="flex items-center gap-1 rounded-full bg-[#F4F3EE] p-0.5">
          <button
            type="button"
            onClick={() => setSubTab("thinking")}
            className={`rounded-full px-3 py-1 text-[11px] font-medium transition ${
              subTab === "thinking"
                ? "bg-white text-[#1E4D36] shadow-2xs"
                : "text-[#5B675E] hover:text-[#1B241E]"
            }`}
          >
            思考与核验
          </button>
          <button
            type="button"
            onClick={() => setSubTab("guide")}
            className={`rounded-full px-3 py-1 text-[11px] font-medium transition ${
              subTab === "guide"
                ? "bg-white text-[#1E4D36] shadow-2xs"
                : "text-[#5B675E] hover:text-[#1B241E]"
            }`}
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
          <div className="rounded-2xl border border-[#EFECE6] bg-[#FAF9F6] px-3.5 py-2.5">
            <button
              type="button"
              onClick={() => setThinkingOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-[#1B241E] transition hover:text-[#1E4D36]"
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
                  <ChevronUp className="h-4 w-4 text-[#8C968E]" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-[#8C968E]" />
                )}
              </span>
            </button>
            {thinkingOpen && (
              <div className="subtle-scroll mt-2.5 max-h-60 overflow-y-auto border-t border-[#EFECE6] pt-2.5 text-xs leading-[1.75] whitespace-pre-wrap text-[#424E45]">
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
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl border border-[#E8E6DF] bg-white p-5">
      <FieldGuideIntroContent
        modelName={modelName}
        recentEntries={recentEntries}
        onOpenRecentEntry={onOpenRecentEntry}
      />
    </section>
  );
}
