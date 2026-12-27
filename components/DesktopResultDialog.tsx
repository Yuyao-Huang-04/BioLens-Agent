"use client";

import {
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ImagePlus,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { type ClipboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { LiveAgentStreamState } from "@/lib/harness/events";
import { extractStreamingIdentifyPreview } from "@/lib/harness/partial-identify";
import {
  extractRecordedModelMetadata,
  type HarnessThinkingLevel,
  resolveModelSpec,
  THINKING_LEVEL_META,
} from "@/lib/model-spec";
import { cleanLatexNotation } from "@/lib/text-sanitize";
import {
  type AgentIdentifyResponse,
  type ChatMessage,
  type IdentifyContext,
  type IdentifyImageInput,
  MAX_CHAT_HISTORY,
  MAX_IMAGES,
  type TokenUsage,
} from "@/lib/schema";
import { useExpertChat } from "@/lib/use-expert-chat";
import { ContextWindowRing } from "./ContextWindowRing";
import {
  IdentifyResultView,
  StreamingIdentifyMonograph,
} from "./IdentifyResultView";
import { MarkdownView } from "./MarkdownView";
import {
  DEFAULT_MODEL_NAME,
  LiveAgentActivityPanel,
  PipelineTraceList,
} from "./ReasoningTraceView";
import { SpecimenLens, SpeciesList } from "./SpecimenLens";
import { SafeImage } from "./SafeImage";
import { ThinkingDuration } from "./ThinkingDuration";

type DesktopResultDialogProps = {
  result: AgentIdentifyResponse | null;
  isIdentifying: boolean;
  liveIdentifyStream?: LiveAgentStreamState | null;
  errorMessage: string | null;
  userPreviewUrl?: string;
  userPreviewUrls?: string[];
  isSaved: boolean;
  modelName?: string;
  thinkingLevel?: HarnessThinkingLevel;
  contextWindow?: number;
  reportModelName?: string;
  reportThinkingLevel?: HarnessThinkingLevel;
  context?: IdentifyContext;
  specimenImages?: IdentifyImageInput[];
  messages: ChatMessage[];
  onMessagesChange: (next: ChatMessage[], options?: { persist?: boolean }) => void;
  latestChatUsage?: TokenUsage | null;
  onChatUsageChange?: (usage: TokenUsage) => void;
  onSaveToGuide: () => void;
  onExportMarkdown: () => void;
  onStartFollowupCapture: () => void;
  onRetryIdentify: () => void;
  onCancelIdentify?: () => void;
  onNewSession?: () => void;
  onReturn?: () => void;
  canReset?: boolean;
};

export function DesktopResultDialog({
  result,
  isIdentifying,
  liveIdentifyStream = null,
  errorMessage,
  userPreviewUrl,
  userPreviewUrls,
  isSaved,
  modelName = DEFAULT_MODEL_NAME,
  thinkingLevel,
  contextWindow,
  reportModelName,
  reportThinkingLevel,
  context,
  specimenImages,
  messages,
  onMessagesChange,
  latestChatUsage,
  onChatUsageChange,
  onSaveToGuide,
  onExportMarkdown,
  onStartFollowupCapture,
  onRetryIdentify,
  onCancelIdentify,
  onNewSession,
  onReturn,
  canReset = false,
}: DesktopResultDialogProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevResultRef = useRef<AgentIdentifyResponse | null>(null);
  const [expandedThoughts, setExpandedThoughts] = useState<
    Record<string, boolean>
  >({});

  const modelSpec = resolveModelSpec(modelName, {
    allowEnvOverrides: false,
    thinkingLevel,
  });
  const effectiveContextWindow = contextWindow ?? modelSpec.contextWindow;
  const effectiveThinking = thinkingLevel ?? modelSpec.thinkingLevel;

  // Report provenance (when displaying a completed or saved Field Guide result) stays
  // anchored to the model that generated that report, independent of the active selector.
  const recordedReportMeta = result
    ? extractRecordedModelMetadata(result, modelName)
    : null;
  const displayReportModel = isIdentifying
    ? modelName
    : (reportModelName ?? recordedReportMeta?.model ?? modelName);
  const displayReportThinking = isIdentifying
    ? effectiveThinking
    : result
      ? (reportThinkingLevel ?? recordedReportMeta?.thinkingLevel)
      : effectiveThinking;

  const {
    input,
    setInput,
    pendingPhotos,
    isProcessingPhotos,
    addChatPhotos,
    removeChatPhoto,
    isSending,
    liveStream,
    error: chatError,
    canRetry: canRetryChat,
    liveUsage,
    sendQuestion,
    cancelSending,
    retryLastQuestion,
  } = useExpertChat({
    result,
    context,
    specimenImages,
    model: modelName,
    thinkingLevel: effectiveThinking,
    contextWindow: effectiveContextWindow,
    messages,
    onMessagesChange,
    latestChatUsage,
    onChatUsageChange,
  });

  const rawIdentifyAnswer = liveIdentifyStream?.answerPreview ?? "";
  const streamingIdentifyPreview = useMemo(
    () =>
      isIdentifying && rawIdentifyAnswer
        ? extractStreamingIdentifyPreview(rawIdentifyAnswer)
        : null,
    [isIdentifying, rawIdentifyAnswer],
  );

  // Scroll smoothly inside the right dialog whenever new chat messages or streamed text arrive
  useEffect(() => {
    if (!scrollRef.current) return;
    if (
      messages.length > 0 ||
      isSending ||
      Boolean(streamingIdentifyPreview?.hasVisibleBody)
    ) {
      scrollRef.current.scrollTo({
        top: scrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [
    messages.length,
    isSending,
    liveStream?.answerPreview,
    liveStream?.timeline.length,
    streamingIdentifyPreview?.hasVisibleBody,
    liveIdentifyStream?.answerPreview,
  ]);

  // Reset scroll to top only when a brand-new identification result loads
  // (never when a first chat turn fails/cancels and rolls back to 0 messages).
  useEffect(() => {
    const isNewResult = result !== null && result !== prevResultRef.current;
    prevResultRef.current = result;
    if (isNewResult && scrollRef.current && messages.length === 0) {
      scrollRef.current.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [result, messages.length]);

  const titleText = isIdentifying
    ? (streamingIdentifyPreview?.commonName ?? "正在辨识样本")
    : result?.status === "needs_more_info"
      ? "待补拍确认物种"
      : result?.status === "not_organism"
        ? "非生物主体提示"
        : (result?.identification?.common_name ?? "识别报告与专家对话");

  const showChatSection =
    !isIdentifying &&
    (Boolean(result && result.status === "identified") ||
      messages.length > 0);

  const handleInputPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      if (!isSending && !isIdentifying && !isProcessingPhotos) {
        void addChatPhotos(files);
      }
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-3xl border border-line bg-surface">
      {/* Fixed Dialog Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-rule px-6 py-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="section-icon">
            <MessageSquareText className="h-[18px] w-[18px]" strokeWidth={1.8} />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-[17px] font-semibold text-ink">
              {titleText}
            </h2>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            title={
              !isIdentifying && result && displayReportModel !== modelName
                ? `本报告由 ${displayReportModel} 生成；下方追问将使用顶栏当前模型（${modelName}）`
                : undefined
            }
            className="font-mono text-[11px] text-caption"
          >
            {isIdentifying ? `${modelName} 推理中...` : displayReportModel}
          </span>
          {displayReportThinking && (
            <span
              title={`思考深度：${THINKING_LEVEL_META[displayReportThinking].label} (${displayReportThinking})`}
              className="hidden rounded-full bg-mint px-2 py-0.5 font-mono text-[10px] font-medium text-pine sm:inline-flex"
            >
              {THINKING_LEVEL_META[displayReportThinking].label}
            </span>
          )}
          {isIdentifying && onCancelIdentify && streamingIdentifyPreview?.hasVisibleBody && (
            <button
              type="button"
              onClick={onCancelIdentify}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-edge bg-canvas px-2.5 text-[11px] font-medium text-secondary transition hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
            >
              <X className="h-3 w-3" strokeWidth={1.8} />
              <span>取消识别</span>
            </button>
          )}
          {(onReturn || (onNewSession && canReset)) && !isIdentifying && (
            <button
              type="button"
              onClick={onReturn ?? onNewSession}
              title={onReturn ? "返回查看词条前的生物识别页面" : "清空当前上下文，开始下一次识别"}
              className="control control-secondary control-small"
            >
              {onReturn ? <ArrowLeft className="h-3 w-3" strokeWidth={1.8} /> : <RotateCcw className="h-3 w-3" strokeWidth={1.8} />}
              <span>{onReturn ? "返回" : "新建识别"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Middle Area: Result Monograph + Continuous Follow-Up Chat */}
      <div
        ref={scrollRef}
        className="subtle-scroll min-h-0 flex-1 overflow-y-auto px-6 pt-3 pb-5"
      >
        {isIdentifying ? (
          streamingIdentifyPreview?.hasVisibleBody ? (
            <div className="pt-2">
              <StreamingIdentifyMonograph
                preview={streamingIdentifyPreview}
                frameless
              />
            </div>
          ) : (
            <div className="flex h-full min-h-[260px] flex-col items-center justify-center text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-mint text-pine">
                <Loader2 className="h-5 w-5 animate-spin" strokeWidth={1.8} />
              </div>
              <p className="font-editorial mt-4 text-lg font-semibold text-ink">
                正在生成标本辨识报告
              </p>
              <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-caption">
                {liveIdentifyStream?.tools.some((t) => t.status === "running")
                  ? `正在并发核验工具：${liveIdentifyStream.tools
                      .filter((t) => t.status === "running")
                      .map((t) => t.tool)
                      .join(" · ")}；正文生成开始后将在此处实时流式呈现。`
                  : "可在左侧实时查看研判阶段与耗时；正文生成开始后将在此处实时流式呈现。"}
              </p>
              {onCancelIdentify && (
                <button
                  type="button"
                  onClick={onCancelIdentify}
                  className="mt-4 inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-edge bg-canvas px-4 text-xs font-medium text-secondary transition hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.8} />
                  <span>取消识别</span>
                </button>
              )}
            </div>
          )
        ) : !result && !errorMessage && messages.length === 0 ? (
          <div className="discovery">
            <SpecimenLens preview={userPreviewUrl} />
            <h3>{userPreviewUrl ? "样本已就绪" : "探索身边的自然"}</h3>
            <p>
              {userPreviewUrl
                ? "点击「开始智能识别」，查看物种信息与鉴别依据。"
                : "上传照片生成物种报告，或直接向博物专家提问。"}
            </p>
            <SpeciesList />
          </div>
        ) : (
          <div className="space-y-6">
            {(result || errorMessage) && (
              <IdentifyResultView
                frameless
                hideReasoningTab
                result={result}
                isIdentifying={false}
                errorMessage={errorMessage}
                userPreviewUrl={userPreviewUrl}
                userPreviewUrls={userPreviewUrls}
                isSaved={isSaved}
                modelName={displayReportModel}
                onSaveToGuide={onSaveToGuide}
                onExportMarkdown={onExportMarkdown}
                onStartFollowupCapture={onStartFollowupCapture}
                onRetryIdentify={onRetryIdentify}
              />
            )}

            {showChatSection && (
              <div className="border-t border-rule pt-5">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="font-editorial text-sm font-semibold text-ink">
                    继续向博物专家追问
                  </span>
                  {result?.identification && (
                    <span className="text-[11px] text-caption">
                      已绑定档案：{result.identification.common_name}
                    </span>
                  )}
                </div>

                {/* Conversation Thread */}
                <div className="space-y-3.5">
                  {messages.map((msg, idx) => {
                    const isUser = msg.role === "user";
                    const msgKey = msg.id ?? `${msg.role}-${msg.timestamp ?? idx}`;
                    const thoughtOpen = Boolean(expandedThoughts[msgKey]);
                    const msgModelMeta = !isUser
                      ? extractRecordedModelMetadata(msg, displayReportModel)
                      : null;
                    return (
                      <div
                        key={msgKey}
                        className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                      >
                        <div
                          className={`min-w-0 max-w-[88%] rounded-2xl px-4 py-3 text-sm ${
                            isUser
                              ? "bg-action text-on-action"
                              : "bg-canvas text-ink"
                          }`}
                        >
                          {isUser ? (
                            <div className="space-y-2">
                              {msg.images && msg.images.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                  {msg.images.map((img, imgIdx) => (
                                    <div
                                      key={imgIdx}
                                      className="h-20 w-20 overflow-hidden rounded-xl border border-white/20 bg-black/15"
                                    >
                                      <SafeImage
                                        src={`data:${img.mimeType};base64,${img.data}`}
                                        alt={`对话附带照片 ${imgIdx + 1}`}
                                        className="h-full w-full object-cover"
                                      />
                                    </div>
                                  ))}
                                </div>
                              )}
                              {msg.content.trim() && (
                                <p className="whitespace-pre-wrap break-words leading-relaxed">
                                  {msg.content}
                                </p>
                              )}
                            </div>
                          ) : (
                            <>
                              {msg.active_skills &&
                                msg.active_skills.length > 0 && (
                                  <div className="mb-1.5 text-[10.5px] text-caption">
                                    已加载技能：
                                    {msg.active_skills
                                      .map((s) => s.title)
                                      .join(" · ")}
                                  </div>
                                )}
                              {(msg.thinking_summary ||
                                (msg.pipeline_trace &&
                                  msg.pipeline_trace.length > 0)) && (
                                <div className="mb-2 border-b border-edge pb-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedThoughts((prev) => ({
                                        ...prev,
                                        [msgKey]: !prev[msgKey],
                                      }))
                                    }
                                    className="inline-flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-secondary hover:text-pine"
                                  >
                                    <span>
                                      {msg.thinking_summary &&
                                      msg.pipeline_trace?.length
                                        ? "思考过程与调用链路"
                                        : msg.pipeline_trace?.length
                                          ? "工具与调用链路"
                                          : "思考过程"}
                                    </span>
                                    {msg.pipeline_trace &&
                                      msg.pipeline_trace.length > 0 && (
                                        <ThinkingDuration
                                          trace={msg.pipeline_trace}
                                        />
                                      )}
                                    {thoughtOpen ? (
                                      <ChevronUp className="h-3 w-3" />
                                    ) : (
                                      <ChevronDown className="h-3 w-3" />
                                    )}
                                  </button>
                                  {thoughtOpen && (
                                    <div className="mt-2 space-y-2.5">
                                      {msg.thinking_summary && (
                                        <p className="text-[11.5px] leading-relaxed whitespace-pre-wrap text-secondary">
                                          {msg.thinking_summary}
                                        </p>
                                      )}
                                      {msg.pipeline_trace &&
                                        msg.pipeline_trace.length > 0 && (
                                          <PipelineTraceList
                                            trace={msg.pipeline_trace}
                                            spans={msg.trace_spans}
                                            traceId={msg.trace_id}
                                            modelName={msgModelMeta?.model ?? displayReportModel}
                                            activeSkills={msg.active_skills}
                                            usage={msg.usage}
                                            cumulativeUsage={msg.cumulative_usage}
                                            compact
                                            hideHeading
                                          />
                                        )}
                                    </div>
                                  )}
                                </div>
                              )}
                              <MarkdownView content={msg.content} />
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {isSending && (
                    <div className="space-y-2">
                      {liveStream &&
                      (liveStream.timeline.length > 0 ||
                        liveStream.thoughtText.trim() ||
                        liveStream.answerPreview.trim()) ? (
                        <div className="max-w-[88%] space-y-2.5 rounded-2xl bg-canvas px-4 py-3 text-sm text-ink">
                          <LiveAgentActivityPanel stream={liveStream} compact />
                          {liveStream.answerPreview.trim() && (
                            <div className="border-t border-edge pt-2">
                              <MarkdownView
                                content={cleanLatexNotation(liveStream.answerPreview)}
                              />
                              <span className="mt-1 inline-block h-3.5 w-1.5 animate-pulse bg-pine/70" />
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-2 rounded-full bg-mint px-3.5 py-2 text-xs text-pine">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>正在思考中...</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Pinned Bottom Composer */}
      <div className="shrink-0 px-5 py-4">
        {chatError && (
          <div className="mb-2.5 flex items-center justify-between gap-3 rounded-2xl border border-danger-line bg-danger-soft px-3.5 py-2.5 text-xs text-danger-ink">
            <span className="min-w-0 flex-1 leading-relaxed">
              {chatError}
            </span>
            {canRetryChat && (
              <button
                type="button"
                onClick={retryLastQuestion}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-solid px-3 py-1 text-[11px] font-medium text-white transition hover:bg-danger-hover"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.9} />
                <span>重试</span>
              </button>
            )}
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void addChatPhotos(e.target.files);
            e.target.value = "";
          }}
        />

        {(pendingPhotos.length > 0 || isProcessingPhotos) && (
          <div className="mb-2.5 flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3 py-2">
            <div className="flex items-center gap-2 overflow-x-auto">
              {pendingPhotos.map((photo, idx) => (
                <div
                  key={photo.id}
                  className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-line bg-muted"
                >
                  <SafeImage
                    src={photo.previewUrl}
                    alt={`待发送照片 ${idx + 1}`}
                    className="h-full w-full object-cover"
                  />
                  <button
                    type="button"
                    disabled={isSending}
                    onClick={() => removeChatPhoto(photo.id)}
                    aria-label={`移除照片 ${idx + 1}`}
                    className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white transition hover:bg-danger-solid"
                  >
                    <X className="h-2.5 w-2.5" strokeWidth={2.2} />
                  </button>
                </div>
              ))}
              {isProcessingPhotos && (
                <div className="flex h-12 items-center gap-1.5 px-2 text-xs text-pine">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>正在处理图片...</span>
                </div>
              )}
            </div>
            <div className="shrink-0 text-right">
              <div className="font-mono text-[10.5px] text-secondary">
                {pendingPhotos.length}/{MAX_IMAGES}
              </div>
              <div className="text-[10.5px] text-caption">
                不读取拍摄时间与位置信息
              </div>
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendQuestion(input);
          }}
          className="chat-composer"
        >
          <button
            type="button"
            disabled={
              isSending ||
              isIdentifying ||
              isProcessingPhotos ||
              pendingPhotos.length >= MAX_IMAGES
            }
            onClick={() => fileInputRef.current?.click()}
            title="上传照片（不读取时间与位置）"
            aria-label="上传照片（不读取时间与位置）"
            className="control attach-photo"
          >
            <ImagePlus size={18} strokeWidth={1.8} />
          </button>
          <input
            type="text"
            value={input}
            disabled={isSending || isIdentifying}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handleInputPaste}
            placeholder="向 BioLens 提问，或补充照片…"
            className="min-h-[38px] min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-caption focus:outline-none disabled:opacity-50"
          />
          <ContextWindowRing
            usage={liveUsage}
            modelName={modelName}
            messageCount={messages.length}
            maxMessages={MAX_CHAT_HISTORY}
            size={22}
            placement="top"
            label="当前对话上下文"
          />
          {isSending ? (
            <button
              type="button"
              onClick={cancelSending}
              title="停止回答"
              aria-label="停止回答"
              className="control send-message bg-danger-solid text-white hover:bg-danger-hover"
            >
              <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
            </button>
          ) : (
            <button
              type="submit"
              disabled={
                isIdentifying ||
                isProcessingPhotos ||
                (!input.trim() && pendingPhotos.length === 0)
              }
              aria-label="发送"
              className="control control-primary send-message"
            >
              <ArrowUp size={19} strokeWidth={2.25} />
            </button>
          )}
        </form>
      </div>
    </section>
  );
}
