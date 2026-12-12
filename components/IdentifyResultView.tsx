"use client";

import {
  Bookmark,
  BookmarkCheck,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Info,
  Leaf,
  ShieldAlert,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { LiveAgentStreamState } from "@/lib/harness/events";
import {
  extractStreamingIdentifyPreview,
  type StreamingIdentifyPreview,
} from "@/lib/harness/partial-identify";
import type { AgentIdentifyResponse, FieldGuideEntry } from "@/lib/schema";
import { resolveModelSpec } from "@/lib/model-spec";
import { getReferenceImages } from "@/lib/reference-images";
import { MarkdownView } from "./MarkdownView";
import { SafeImage } from "./SafeImage";
import { TaxonomyDisclosure } from "./TaxonomyDisclosure";
import { ReferencePhotoStack } from "./ReferencePhotoStack";
import { PlantAppearance, PlantProfileBody, PlantProfileTags, ProfileBody } from "./PlantProfileContent";
import { ProfileTags } from "./ProfileTags";
import {
  ActiveSkillsList,
  DEFAULT_MODEL_NAME,
  LiveAgentActivityPanel,
  PipelineTraceList,
  TokenUsageStrip,
} from "./ReasoningTraceView";
import { ThinkingDuration } from "./ThinkingDuration";
import { animalBodyMarkdown } from "@/lib/animal-tags";

type IdentifyResultViewProps = {
  result: AgentIdentifyResponse | null;
  isIdentifying: boolean;
  liveStream?: LiveAgentStreamState | null;
  errorMessage: string | null;
  userPreviewUrl?: string;
  userPreviewUrls?: string[];
  isSaved: boolean;
  modelName?: string;
  recentEntries?: FieldGuideEntry[];
  onOpenRecentEntry?: (entry: FieldGuideEntry) => void;
  onSaveToGuide: () => void;
  onExportMarkdown: () => void;
  onStartFollowupCapture: () => void;
  onRetryIdentify: () => void;
  hideReasoningTab?: boolean;
  frameless?: boolean;
};

function ConfidenceText({ percentage }: { percentage: number }) {
  const valueColor =
    percentage >= 75
      ? "text-[#1E4D36]"
      : percentage >= 50
        ? "text-[#9A5B13]"
        : "text-[#B42318]";

  return (
    <div
      aria-label={`识别置信度 ${percentage}%`}
      className="inline-flex shrink-0 items-baseline gap-1 text-xs text-[#8C968E]"
    >
      <span>置信度</span>
      <span className={`text-[13px] font-semibold tracking-tight tabular-nums ${valueColor}`}>
        {percentage}%
      </span>
    </div>
  );
}

export function IdentifyingProgressCard({
  compact = false,
  liveStream = null,
}: {
  compact?: boolean;
  liveStream?: LiveAgentStreamState | null;
}) {
  if (!liveStream || !(liveStream.traceId || liveStream.timeline.length > 0 || liveStream.thoughtText.trim())) return null;

  return (
    <div
      className={`rounded-3xl border border-[#E8E6DF] bg-white ${
        compact ? "flex min-h-0 flex-1 flex-col overflow-hidden p-5" : "p-6 sm:p-8"
      }`}
    >
      <div className={compact ? "subtle-scroll min-h-0 flex-1 overflow-y-auto pr-0.5" : undefined}>
        <LiveAgentActivityPanel stream={liveStream} compact={compact} />
      </div>
    </div>
  );
}

export function StreamingIdentifyMonograph({
  preview,
  frameless = false,
}: {
  preview: StreamingIdentifyPreview;
  frameless?: boolean;
}) {
  const outerClass = frameless
    ? "bg-transparent"
    : "overflow-hidden rounded-3xl border border-[#E8E6DF] bg-white px-5 py-5 sm:px-7 sm:py-6";
  const confidencePct =
    typeof preview.confidence === "number"
      ? Math.round(preview.confidence * 100)
      : null;

  return (
    <article className={outerClass} aria-label="流式识别报告正文">
      <div className="mb-4 flex items-center gap-2 text-xs font-medium text-[#1E4D36]">
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#1E4D36] opacity-60" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-[#1E4D36]" />
        </span>
        <span>正在流式生成标本正文…</span>
      </div>

      {(preview.commonName || preview.scientificName || preview.tags.length > 0) && (
        <div className="border-b border-[#EFECE6] pb-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              {preview.commonName && (
                <h2 className="font-editorial text-2xl font-semibold tracking-tight text-[#1B241E] sm:text-[28px]">
                  {preview.commonName}
                </h2>
              )}
              {preview.scientificName && (
                <p className="mt-1 font-serif text-sm italic text-[#5B675E]">
                  {preview.scientificName}
                </p>
              )}
            </div>
            {confidencePct !== null && (
              <ConfidenceText percentage={confidencePct} />
            )}
          </div>

          {preview.tags.length > 0 && (
            <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs text-[#2D3830]">
              {preview.tags.map((tag) => (
                <div key={tag.label} className="truncate">
                  <span className="text-[#8C968E]">{tag.label}：</span>
                  <span className="font-medium text-[#1B241E]">{tag.value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {preview.appearance && (
        <p className="font-editorial mt-4 text-[15px] leading-[1.9] text-[#53604D] sm:text-base">
          {preview.appearance}
          {preview.sections.length === 0 && !preview.funFact && (
            <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-[#1E4D36]/70 align-middle" />
          )}
        </p>
      )}

      {preview.sections.length > 0 ? (
        <div className="mt-5 space-y-5">
          {preview.sections.map((section, idx) => {
            const isLastSection =
              idx === preview.sections.length - 1 && !preview.funFact;
            return (
              <section key={`${section.title}-${idx}`} className="space-y-2">
                <h3 className="font-editorial text-[15px] font-semibold text-[#1B241E]">
                  {section.title}
                </h3>
                {section.paragraph && (
                  <p className="text-[14px] leading-[1.8] text-[#2D3830]">
                    {section.paragraph}
                    {isLastSection && section.points.length === 0 && (
                      <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[#1E4D36]/70 align-middle" />
                    )}
                  </p>
                )}
                {section.points.length > 0 && (
                  <ul className="space-y-1.5 text-[14px] leading-[1.75] text-[#2D3830]">
                    {section.points.map((point, pointIdx) => {
                      const isTrailingPoint =
                        isLastSection && pointIdx === section.points.length - 1;
                      return (
                        <li
                          key={pointIdx}
                          className="flex items-start gap-2.5"
                        >
                          <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[#1E4D36]/60" />
                          <span className="min-w-0 flex-1">
                            {point}
                            {isTrailingPoint && (
                              <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[#1E4D36]/70 align-middle" />
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}

          {preview.funFact && (
            <div className="rounded-2xl border border-[#EFECE6] bg-[#FAF9F6] p-4">
              <div className="mb-1.5 text-xs font-semibold text-[#1E4D36]">
                小趣闻
              </div>
              <p className="text-[13.5px] leading-[1.8] text-[#2D3830]">
                {preview.funFact}
                <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[#1E4D36]/70 align-middle" />
              </p>
            </div>
          )}
        </div>
      ) : preview.replyMarkdown ? (
        <div className="mt-4">
          <MarkdownView content={preview.replyMarkdown} />
          <span className="mt-1 inline-block h-3.5 w-1.5 animate-pulse bg-[#1E4D36]/70" />
        </div>
      ) : null}

      {preview.clarificationQuestions.length > 0 && (
        <div className="mt-4 rounded-2xl border border-[#E8D5B5] bg-[#FFFAEB] p-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#9A5B13]">
            <Camera className="h-4 w-4" strokeWidth={1.7} />
            <span>建议补充以下细节</span>
          </div>
          <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs leading-relaxed text-[#5C3A10]">
            {preview.clarificationQuestions.map((question, idx) => (
              <li key={idx}>{question}</li>
            ))}
          </ol>
        </div>
      )}
    </article>
  );
}

export function IdentifyResultView({
  result,
  isIdentifying,
  liveStream = null,
  errorMessage,
  userPreviewUrl,
  userPreviewUrls,
  isSaved,
  modelName = DEFAULT_MODEL_NAME,
  recentEntries = [],
  onOpenRecentEntry,
  onSaveToGuide,
  onExportMarkdown,
  onStartFollowupCapture,
  onRetryIdentify,
  hideReasoningTab = false,
  frameless = false,
}: IdentifyResultViewProps) {
  const modelDisplayName = resolveModelSpec(modelName, {
    allowEnvOverrides: false,
  }).displayName;
  const rawStreamAnswer = liveStream?.answerPreview ?? "";
  const streamingPreview = useMemo(
    () =>
      isIdentifying && rawStreamAnswer
        ? extractStreamingIdentifyPreview(rawStreamAnswer)
        : null,
    [isIdentifying, rawStreamAnswer],
  );

  if (isIdentifying) {
    if (streamingPreview?.hasVisibleBody) {
      return (
        <div className="space-y-3">
          <StreamingIdentifyMonograph
            preview={streamingPreview}
            frameless={frameless}
          />
        </div>
      );
    }
    return (
      <IdentifyingProgressCard liveStream={liveStream} />
    );
  }

  if (errorMessage) {
    return (
      <div className="rounded-3xl border border-[#F2C6C2] bg-[#FEF3F2] p-6 text-[#7A1B14]">
        <div className="flex items-start gap-3.5">
          <ShieldAlert
            className="mt-0.5 h-5 w-5 shrink-0 text-[#B42318]"
            strokeWidth={1.7}
          />
          <div className="flex-1">
            <h3 className="font-editorial text-base font-semibold">
              识别未能完成
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-[#7A1B14]/90">
              {errorMessage}
            </p>
            <button
              type="button"
              onClick={onRetryIdentify}
              className="mt-4 min-h-[40px] rounded-full bg-[#B42318] px-5 text-xs font-medium text-white transition hover:bg-[#911C13]"
            >
              重新尝试
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!result) {
    return (
      <div className="rounded-3xl border border-[#E8E6DF] bg-white p-6 sm:p-9">
        <div className="max-w-lg">
          <div className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-[#EFF4F0] text-[#1E4D36]">
            <Leaf className="h-5 w-5" strokeWidth={1.6} />
          </div>
          <h2 className="font-editorial mt-4 text-2xl font-semibold tracking-tight text-[#1B241E]">
            自然博物识别图鉴
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#5B675E]">
            上传 1~3 张自然生物影像，BioLens 将结合 {modelDisplayName} 深度形态推理与
            iNaturalist 权威数据库，生成包含分类学档案、形态特征与安全提示的物种专论。
          </p>
        </div>

        <div className="mt-7 divide-y divide-[#EFECE6] border-t border-[#EFECE6]">
          {[
            {
              num: "01",
              title: "多角度构图更准确",
              desc: "除整体轮廓外，建议补拍叶背脉络、花蕊、菌褶或虫体背面细节。",
            },
            {
              num: "02",
              title: "置信度驱动主动追问",
              desc: "当特征被遮挡或置信度低于 75% 时，智能体会指引您有针对性地补拍。",
            },
            {
              num: "03",
              title: "严守野外生命安全红线",
              desc: "自动标注剧毒野生菌、致敏汁液、对猫狗宠物有毒植物及受保护物种。",
            },
          ].map((tip) => (
            <div
              key={tip.num}
              className="flex items-start gap-4 py-3.5 first:pt-4 last:pb-0"
            >
              <span className="mt-0.5 font-mono text-xs text-[#8C968E]">
                {tip.num}
              </span>
              <div>
                <div className="text-sm font-medium text-[#1B241E]">
                  {tip.title}
                </div>
                <div className="mt-0.5 text-xs leading-relaxed text-[#5B675E]">
                  {tip.desc}
                </div>
              </div>
            </div>
          ))}
        </div>

        {recentEntries.length > 0 && onOpenRecentEntry && (
          <div className="mt-7 border-t border-[#EFECE6] pt-5">
            <div className="mb-3 text-xs font-medium tracking-wide text-[#8C968E]">
              最近收录图鉴
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              {recentEntries.slice(0, 3).map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => onOpenRecentEntry(entry)}
                  className="group overflow-hidden rounded-2xl border border-[#E8E6DF] bg-[#FAF9F6] text-left transition hover:border-[#1E4D36]/50"
                >
                  <div className="aspect-[4/3] w-full overflow-hidden bg-[#F4F3EE]">
                    <SafeImage
                      src={
                        entry.thumbnails[0] ??
                        entry.result.identification?.verification
                          .reference_image_url
                      }
                      alt={
                        entry.result.identification?.common_name ?? "图鉴记录"
                      }
                      className="h-full w-full object-cover transition group-hover:scale-105"
                    />
                  </div>
                  <div className="truncate px-2.5 py-2 text-xs font-medium text-[#1B241E]">
                    {entry.result.identification?.common_name ?? "未命名样本"}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  const resultKey = `${result.status}-${result.identification?.scientific_name ?? ""}-${result.reply_markdown.length}`;

  return (
    <SpecimenMonographCard
      key={resultKey}
      result={result}
      userPreviewUrl={userPreviewUrl}
      userPreviewUrls={userPreviewUrls}
      isSaved={isSaved}
      modelName={modelName}
      onSaveToGuide={onSaveToGuide}
      onExportMarkdown={onExportMarkdown}
      onStartFollowupCapture={onStartFollowupCapture}
      hideReasoningTab={hideReasoningTab}
      frameless={frameless}
    />
  );
}

function MobileReasoningDetails({
  result,
  modelName,
}: {
  result: AgentIdentifyResponse;
  modelName: string;
}) {
  return (
    <div className="mt-4 space-y-5 border-t border-[#EFECE6] pt-4">
      <ActiveSkillsList skills={result.active_skills} />

      <TokenUsageStrip
        usage={result.usage}
        cumulativeUsage={result.cumulative_usage}
      />

      <div>
        <div className="mb-2 text-xs font-medium text-[#8C968E]">
          {modelName} 思考日志
        </div>
        {result.thinking_summary ? (
          <div className="rounded-2xl bg-[#FAF9F6] p-4 text-xs leading-[1.8] whitespace-pre-wrap text-[#424E45]">
            {result.thinking_summary}
          </div>
        ) : (
          <p className="text-xs text-[#8C968E]">
            本次请求未返回额外的思考摘要文本。
          </p>
        )}
      </div>

      {(result.pipeline_trace.length > 0 || Boolean(result.trace_spans?.length)) && (
        <div className="border-t border-[#EFECE6] pt-4">
          <PipelineTraceList
            trace={result.pipeline_trace}
            spans={result.trace_spans}
            traceId={result.trace_id}
            modelName={modelName}
            activeSkills={result.active_skills}
            usage={result.usage}
            cumulativeUsage={result.cumulative_usage}
          />
        </div>
      )}
    </div>
  );
}

function SpecimenMonographCard({
  result,
  userPreviewUrl,
  userPreviewUrls,
  isSaved,
  modelName = DEFAULT_MODEL_NAME,
  onSaveToGuide,
  onExportMarkdown,
  onStartFollowupCapture,
  hideReasoningTab = false,
  frameless = false,
}: {
  result: AgentIdentifyResponse;
  userPreviewUrl?: string;
  userPreviewUrls?: string[];
  isSaved: boolean;
  modelName?: string;
  onSaveToGuide: () => void;
  onExportMarkdown: () => void;
  onStartFollowupCapture: () => void;
  hideReasoningTab?: boolean;
  frameless?: boolean;
}) {
  const [inlineThoughtOpen, setInlineThoughtOpen] = useState(false);

  const id = result.identification;
  const referenceImages = id ? getReferenceImages(id.verification) : [];
  const confidencePct = id ? Math.round(id.confidence * 100) : 0;
  const needsClarification = result.clarification_questions.length > 0;

  if (result.status === "not_organism") {
    return (
      <article
        className={
          frameless
            ? "animate-fade-up"
            : "animate-fade-up rounded-3xl border border-[#E8E6DF] bg-white p-6 sm:p-7"
        }
      >
        <div className="flex items-center gap-2.5 text-[#1B241E]">
          <Info className="h-5 w-5 text-[#1E4D36]" strokeWidth={1.7} />
          <h2 className="font-editorial text-xl font-semibold">
            未检测到自然生物主体
          </h2>
        </div>
        <MarkdownView content={result.reply_markdown} className="mt-3" />
      </article>
    );
  }

  const outerClass = frameless
    ? "animate-fade-up"
    : "animate-fade-up overflow-hidden rounded-3xl border border-[#E8E6DF] bg-white";

  if (result.status === "needs_more_info") {
    return (
      <article className={frameless ? outerClass : `${outerClass} p-5 sm:p-7`}>
        <div className="space-y-5">
          {/* Header: Confirm report is held until follow-up photos clarify species */}
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#FFFAEB] text-[#9A5B13] ring-1 ring-[#E8D5B5]">
                <Camera className="h-5 w-5" strokeWidth={1.7} />
              </div>
              <div>
                <h2 className="font-editorial text-xl font-semibold tracking-tight text-[#1B241E]">
                  尚未完全确认具体物种 / 品种
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[#5B675E]">
                  正式识别报告将在您补充清晰照片并复核后生成
                </p>
              </div>
            </div>

            {id && (
              <span className="shrink-0 rounded-full border border-[#E8D5B5] bg-[#FFFAEB] px-3 py-1 font-mono text-[11px] font-medium text-[#9A5B13]">
                当前置信度 {confidencePct}%（需 ≥ 75%）
              </span>
            )}
          </div>

          {/* Preliminary observation summary (not formal monograph) */}
          {result.reply_markdown.trim() && (
            <div className="rounded-2xl border border-[#EFECE6] bg-[#FAF9F6] p-4">
              <div className="mb-1.5 text-[11px] font-medium text-[#8C968E]">
                当前初步观察
              </div>
              <MarkdownView
                content={result.reply_markdown}
                className="text-xs leading-relaxed text-[#5B675E]"
              />
            </div>
          )}

          {/* Clarification checklist; mobile keeps its navigation to capture */}
          <div className="rounded-2xl border border-[#E8D5B5] bg-[#FFFAEB] p-4 sm:p-5">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#9A5B13]">
              <Camera className="h-4 w-4" strokeWidth={1.7} />
              <span>请按以下建议补充拍摄角度或细节</span>
            </div>
            <ol className="mt-2.5 list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-[#5C3A10]">
              {result.clarification_questions.map((question, idx) => (
                <li key={idx}>{question}</li>
              ))}
            </ol>
            {!hideReasoningTab && (
              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={onStartFollowupCapture}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#9A5B13] px-4.5 text-xs font-medium text-white transition hover:bg-[#7D490E]"
                >
                  <Camera className="h-3.5 w-3.5" />
                  <span>去补拍照片并复核</span>
                </button>
                <span className="text-[11px] text-[#8A5A1A]">
                  补传细节图后即可点击复核生成正式报告
                </span>
              </div>
            )}
          </div>

          {!hideReasoningTab &&
            (result.thinking_summary ||
              result.pipeline_trace.length > 0 ||
              Boolean(result.active_skills?.length) ||
              Boolean(result.usage)) && (
            <div className="border-t border-[#EFECE6] pt-3">
              <button
                type="button"
                onClick={() => setInlineThoughtOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5B675E] hover:text-[#1E4D36]"
              >
                <span>查看初步思考与核验链路</span>
                <ThinkingDuration trace={result.pipeline_trace} />
                {inlineThoughtOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
              {inlineThoughtOpen && (
                <MobileReasoningDetails result={result} modelName={modelName} />
              )}
            </div>
          )}
        </div>
      </article>
    );
  }

  const modelDisplayName = resolveModelSpec(modelName, {
    allowEnvOverrides: false,
  }).displayName;
  const mastheadPad = frameless ? "" : "px-5 pt-5 sm:px-7 sm:pt-7";
  const bodyPad = frameless ? "pt-6 pb-5" : "px-5 pt-6 pb-5 sm:px-7 sm:pb-7";
  const plantProfile = id?.category === "plant" ? id.plant_profile : undefined;
  const structuredTags =
    id?.category === "insect"
      ? id.insect_tags
      : id?.category === "animal"
        ? id.animal_tags
        : id?.category === "fungi"
          ? id.fungi_tags
          : undefined;
  const structuredAppearance =
    id?.category === "insect"
      ? id.insect_appearance
      : id?.category === "animal"
        ? id.animal_appearance
        : id?.category === "fungi"
          ? id.fungi_appearance
          : undefined;
  const structuredProfile =
    id?.category === "insect"
      ? id.insect_profile
      : id?.category === "animal"
        ? id.animal_profile
        : id?.category === "fungi"
          ? id.fungi_profile
          : undefined;
  const structuredCategory =
    id?.category === "insect"
      ? "insect"
      : id?.category === "fungi"
        ? "fungi"
        : "animal";
  const structuredTagsLabel =
    id?.category === "insect"
      ? "昆虫特点标签"
      : id?.category === "fungi"
        ? "真菌特点标签"
        : "动物特点标签";
  const hasStructuredReport = Boolean(
    plantProfile || structuredTags || structuredProfile,
  );

  return (
    <>
      <article className={outerClass}>
        {/* Degraded JSON notice */}
        {result.degraded && (
          <div
            className={`flex items-center gap-2.5 border-b border-[#EFECE6] bg-[#FFFAEB] px-5 py-3 text-xs text-[#5C3A10] ${
              frameless ? "rounded-2xl border mb-4" : ""
            }`}
          >
            <Info className="h-4 w-4 shrink-0 text-[#9A5B13]" />
            <span>
              部分结构化字段未完整返回，已优雅降级展示完整文本报告。
            </span>
          </div>
        )}

        {/* Monograph Masthead */}
        {id && (
          <div className={mastheadPad}>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <TaxonomyDisclosure taxonomy={id.taxonomy} taxonId={id.verification.taxon_id} />
              </div>
              <div aria-label="报告操作" className="flex shrink-0 items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={onSaveToGuide}
                  title={isSaved ? "已收入自然图鉴" : "收藏到自然图鉴"}
                  aria-label={isSaved ? "已收藏到自然图鉴" : "收藏到自然图鉴"}
                  aria-pressed={isSaved}
                  className={`flex h-7 w-7 items-center justify-center rounded-full border transition ${
                    isSaved
                      ? "border-[#CFE0D4] bg-[#EFF4F0] text-[#1E4D36]"
                      : "border-[#E8E6DF] bg-white text-[#5B675E] hover:bg-[#F4F3EE] hover:text-[#1E4D36]"
                  }`}
                >
                  {isSaved ? <BookmarkCheck className="h-3.5 w-3.5" strokeWidth={1.7} /> : <Bookmark className="h-3.5 w-3.5" strokeWidth={1.7} />}
                </button>
                <button
                  type="button"
                  onClick={onExportMarkdown}
                  title="导出 Markdown 手账"
                  aria-label="下载报告"
                  className="flex h-7 w-7 items-center justify-center rounded-full border border-[#E8E6DF] bg-white text-[#5B675E] transition hover:bg-[#F4F3EE] hover:text-[#1B241E]"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.7} />
                </button>
              </div>
            </div>

            <div className="mt-1.5 flex items-stretch justify-between gap-4 sm:gap-6">
              <div className="flex min-w-0 flex-1 flex-col justify-between">
                <div>
                  <h2 className="font-editorial text-2xl font-semibold tracking-tight text-[#1B241E] sm:text-3xl">
                    {id.common_name}
                  </h2>
                  {id.scientific_name && (
                    <p className="font-serif-latin mt-1 text-base italic text-[#5B675E]">
                      {id.scientific_name}
                    </p>
                  )}
                  {!hasStructuredReport && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                          id.verification.source === "inaturalist"
                            ? "bg-[#EFF4F0] text-[#1E4D36]"
                            : "bg-[#F4F3EE] text-[#5B675E]"
                        }`}
                      >
                        {id.verification.source === "inaturalist" ? (
                          <>
                            <CheckCircle2
                              className="h-3.5 w-3.5"
                              strokeWidth={1.7}
                            />
                            <span>
                              iNaturalist 已核验 #{id.verification.taxon_id ?? ""}
                            </span>
                          </>
                        ) : (
                          <span>{modelDisplayName} 视觉识别</span>
                        )}
                      </span>
                    </div>
                  )}
                </div>

                {plantProfile && (
                  <div className="mt-4 sm:mt-5">
                    <PlantProfileTags profile={plantProfile} />
                  </div>
                )}
                {structuredTags && (
                  <div className="mt-4 sm:mt-5">
                    <ProfileTags tags={structuredTags} label={structuredTagsLabel} />
                  </div>
                )}
              </div>

              <div className="flex shrink-0 flex-col items-end justify-between gap-2.5">
                <div className="pt-0.5">
                  <ConfidenceText percentage={confidencePct} />
                </div>
                {result.status === "identified" && (
                  <div className="report-reference-stack">
                    <ReferencePhotoStack
                      images={referenceImages}
                      speciesName={id.common_name}
                      userPreviewUrl={userPreviewUrl}
                      userPreviewUrls={userPreviewUrls}
                    />
                  </div>
                )}
              </div>
            </div>

            {plantProfile && <PlantAppearance profile={plantProfile} />}
            {structuredAppearance && (
              <p className="font-editorial mt-5 text-[15px] leading-[1.9] text-[#53604D] sm:text-base">
                {structuredAppearance}
              </p>
            )}

            {/* Confidence-Driven Clarification Banner */}
            {needsClarification && (
              <div className="mt-5 rounded-2xl border border-[#E8D5B5] bg-[#FFFAEB] p-4">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#9A5B13]">
                  <Camera className="h-4 w-4" strokeWidth={1.7} />
                  <span>补充以下细节可进一步验证或提高置信度</span>
                </div>
                <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs leading-relaxed text-[#5C3A10]">
                  {result.clarification_questions.map((question, idx) => (
                    <li key={idx}>{question}</li>
                  ))}
                </ol>
                <p className="mt-3 text-xs leading-relaxed text-[#5C3A10]">
                  可在聊天中上传图片继续交流。
                </p>
              </div>
            )}
          </div>
        )}

        {/* Continuous report body */}
        <div className={bodyPad}>
            <div className="space-y-5">
              {plantProfile ? <PlantProfileBody profile={plantProfile} /> : structuredProfile ? <ProfileBody profile={structuredProfile} category={structuredCategory} /> : (
              <>
              <MarkdownView content={structuredTags ? animalBodyMarkdown(result.reply_markdown, structuredAppearance) : result.reply_markdown} />

              {id && id.key_visual_features.length > 0 && (
                <div className="border-t border-[#EFECE6] pt-4">
                  <div className="mb-2.5 text-xs font-medium text-[#8C968E]">
                    形态鉴别要点
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {id.key_visual_features.map((feat, idx) => (
                      <span
                        key={idx}
                        className="rounded-full bg-[#F4F3EE] px-3 py-1 text-xs text-[#2D3830]"
                      >
                        {feat}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {id && id.habitat_and_care && (
                <div className="border-t border-[#EFECE6] pt-4">
                  <div className="mb-1.5 text-xs font-medium text-[#8C968E]">
                    生境分布与观察建议
                  </div>
                  <p className="text-[14px] leading-[1.75] text-[#2D3830]">
                    {id.habitat_and_care}
                  </p>
                </div>
              )}
              </>
              )}

              {/* Mobile reasoning stays available below the continuous report */}
              {!hideReasoningTab &&
                (result.thinking_summary ||
                  result.pipeline_trace.length > 0 ||
                  Boolean(result.active_skills?.length) ||
                  Boolean(result.usage)) && (
                <div className="border-t border-[#EFECE6] pt-3">
                  <button
                    type="button"
                    onClick={() => setInlineThoughtOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between py-1 text-xs font-medium text-[#5B675E] transition hover:text-[#1E4D36]"
                  >
                    <span>{inlineThoughtOpen ? "收起思考与核验" : "展开思考与核验"}</span>
                    <span className="inline-flex shrink-0 items-center gap-2">
                      <ThinkingDuration trace={result.pipeline_trace} />
                      {inlineThoughtOpen ? (
                        <ChevronUp className="h-4 w-4 text-[#8C968E]" />
                      ) : (
                        <ChevronDown className="h-4 w-4 text-[#8C968E]" />
                      )}
                    </span>
                  </button>
                </div>
              )}
            </div>

          {!hideReasoningTab && inlineThoughtOpen && (
            <MobileReasoningDetails result={result} modelName={modelName} />
          )}
        </div>
      </article>


    </>
  );
}
