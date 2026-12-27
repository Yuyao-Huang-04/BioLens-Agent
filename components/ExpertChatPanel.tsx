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
import { type ClipboardEvent, useEffect, useRef, useState } from "react";
import {
  type AgentIdentifyResponse,
  type ChatMessage,
  type IdentifyContext,
  type IdentifyImageInput,
  MAX_CHAT_HISTORY,
  MAX_IMAGES,
  type TokenUsage,
} from "@/lib/schema";
import {
  extractRecordedModelMetadata,
  type HarnessThinkingLevel,
  resolveModelSpec,
} from "@/lib/model-spec";
import { cleanLatexNotation } from "@/lib/text-sanitize";
import { useExpertChat } from "@/lib/use-expert-chat";
import { ContextWindowRing } from "./ContextWindowRing";
import { MarkdownView } from "./MarkdownView";
import {
  DEFAULT_MODEL_NAME,
  LiveAgentActivityPanel,
  PipelineTraceList,
} from "./ReasoningTraceView";
import { SafeImage } from "./SafeImage";
import { ThinkingDuration } from "./ThinkingDuration";

type ExpertChatPanelProps = {
  result: AgentIdentifyResponse | null;
  isIdentifying?: boolean;
  modelName?: string;
  thinkingLevel?: HarnessThinkingLevel;
  contextWindow?: number;
  context?: IdentifyContext;
  specimenImages?: IdentifyImageInput[];
  messages: ChatMessage[];
  onMessagesChange: (next: ChatMessage[], options?: { persist?: boolean }) => void;
  latestChatUsage?: TokenUsage | null;
  onChatUsageChange?: (usage: TokenUsage) => void;
  onNewSession?: () => void;
  onReturn?: () => void;
  canReset?: boolean;
};

export function ExpertChatPanel({
  result,
  isIdentifying = false,
  modelName = DEFAULT_MODEL_NAME,
  thinkingLevel,
  contextWindow,
  context,
  specimenImages,
  messages,
  onMessagesChange,
  latestChatUsage,
  onChatUsageChange,
  onNewSession,
  onReturn,
  canReset = false,
}: ExpertChatPanelProps) {
  const threadRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [expandedThoughts, setExpandedThoughts] = useState<
    Record<string, boolean>
  >({});

  const modelSpec = resolveModelSpec(modelName, {
    allowEnvOverrides: false,
    thinkingLevel,
  });
  const effectiveContextWindow = contextWindow ?? modelSpec.contextWindow;

  const {
    input,
    setInput,
    pendingPhotos,
    isProcessingPhotos,
    addChatPhotos,
    removeChatPhoto,
    isSending,
    liveStream,
    error,
    canRetry,
    liveUsage,
    sendQuestion,
    cancelSending,
    retryLastQuestion,
  } = useExpertChat({
    result,
    context,
    specimenImages,
    model: modelName,
    thinkingLevel,
    contextWindow: effectiveContextWindow,
    messages,
    onMessagesChange,
    latestChatUsage,
    onChatUsageChange,
  });

  useEffect(() => {
    if (!threadRef.current) return;
    if (messages.length > 0 || isSending) {
      threadRef.current.scrollTo({
        top: threadRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [
    messages.length,
    isSending,
    liveStream?.answerPreview,
    liveStream?.timeline.length,
  ]);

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
    <section className="rounded-3xl border border-line bg-surface p-5 sm:p-6">
      <div className="flex items-center justify-between gap-3 border-b border-rule pb-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="section-icon">
            <MessageSquareText className="h-4 w-4" strokeWidth={1.7} />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-ink">
              博物专家对话
            </h3>
            <p className="truncate text-xs text-caption">
              {result?.identification
                ? `当前档案：${result.identification.common_name}`
                : "完成识别或直接传图追问习性、养护与鉴别"}
            </p>
          </div>
        </div>

        {(onReturn || (onNewSession && canReset)) && !isIdentifying && (
          <button
            type="button"
            onClick={onReturn ?? onNewSession}
            title={onReturn ? "返回查看词条前的生物识别页面" : "清空当前上下文，开始下一次识别"}
            className="control control-secondary control-small shrink-0"
          >
            {onReturn ? <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.7} /> : <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.7} />}
            <span>{onReturn ? "返回" : "新建识别"}</span>
          </button>
        )}
      </div>

      {/* Conversation thread */}
      <div ref={threadRef} className="mt-4 max-h-[440px] space-y-3.5 overflow-y-auto pr-1">
        {messages.length === 0 ? (
          <div className="rounded-2xl bg-canvas px-4 py-6 text-center text-[13px] leading-relaxed text-secondary">
            {isIdentifying
              ? "正在进行物种辨识，完成后即可结合档案在此继续追问。"
              : `输入您的疑问或上传局部照片，${modelSpec.displayName} 将结合当前档案为您解答。`}
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isUser = msg.role === "user";
            const msgKey = msg.id ?? `${msg.role}-${msg.timestamp ?? idx}`;
            const thoughtOpen = Boolean(expandedThoughts[msgKey]);
            const fallbackMsgModel = result
              ? extractRecordedModelMetadata(result, DEFAULT_MODEL_NAME).model
              : modelName;
            const msgModelMeta = !isUser
              ? extractRecordedModelMetadata(msg, fallbackMsgModel)
              : null;
            return (
              <div
                key={msgKey}
                className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
              >
                <div
                  className={`min-w-0 max-w-[90%] rounded-2xl px-4 py-3 text-sm sm:max-w-[85%] ${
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
                      {msg.active_skills && msg.active_skills.length > 0 && (
                        <div className="mb-1.5 text-[10.5px] text-caption">
                          已加载技能：
                          {msg.active_skills.map((s) => s.title).join(" · ")}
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
                                <ThinkingDuration trace={msg.pipeline_trace} />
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
                                    modelName={msgModelMeta?.model ?? modelName}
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
          })
        )}

        {isSending && (
          <div className="space-y-2">
            {liveStream &&
            (liveStream.timeline.length > 0 ||
              liveStream.thoughtText.trim() ||
              liveStream.answerPreview.trim()) ? (
              <div className="max-w-[90%] space-y-2.5 rounded-2xl bg-canvas px-4 py-3 text-sm text-ink sm:max-w-[85%]">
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

      {error && (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-danger-line bg-danger-soft px-3.5 py-2.5 text-xs text-danger-ink">
          <span className="min-w-0 flex-1 leading-relaxed">{error}</span>
          {canRetry && (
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
        <div className="mt-3 flex items-center justify-between gap-2 rounded-2xl border border-line bg-canvas px-3 py-2">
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

      {/* Pill Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!isIdentifying) {
            void sendQuestion(input);
          }
        }}
        className="chat-composer mt-4"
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
          placeholder="提问或补充照片…"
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
    </section>
  );
}
