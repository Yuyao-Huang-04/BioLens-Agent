"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { computeChatContextUsage } from "@/lib/context-window";
import {
  type AgentStreamEvent,
  createInitialLiveStreamState,
  type LiveAgentStreamState,
  reduceLiveStreamState,
} from "@/lib/harness/events";
import { consumeAgentSseStream } from "@/lib/harness/sse";
import { compressChatImageFile, type PreparedPhoto } from "@/lib/image-utils";
import type { HarnessThinkingLevel } from "@/lib/model-spec";
import {
  type AgentChatResponse,
  type AgentIdentifyResponse,
  type ChatMessage,
  type IdentifyContext,
  type IdentifyImageInput,
  MAX_CHAT_HISTORY,
  MAX_IMAGES,
  type TokenUsage,
} from "@/lib/schema";

function createChatMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Trim chat history to MAX_CHAT_HISTORY while guaranteeing the retained window
 * starts on a user turn whenever any user turn exists (preserving user/model alternation).
 */
export function trimChatHistory(
  history: ChatMessage[],
  limit: number = MAX_CHAT_HISTORY,
): ChatMessage[] {
  const sliced = history.slice(-limit);
  const firstUserIdx = sliced.findIndex((m) => m.role === "user");
  if (firstUserIdx > 0) {
    return sliced.slice(firstUserIdx);
  }
  return sliced;
}

export function serializeMessagesForChatApi(history: ChatMessage[]) {
  const aligned = trimChatHistory(history);
  // Keep images on at most the 2 most recent image-bearing user messages (total <= 6 images)
  const imageMsgIndices: number[] = [];
  aligned.forEach((m, idx) => {
    if (m.role === "user" && m.images && m.images.length > 0) {
      imageMsgIndices.push(idx);
    }
  });
  const keepSet = new Set(imageMsgIndices.slice(-2));

  return aligned.map((m, idx) => {
    const keepImages =
      keepSet.has(idx) && m.images && m.images.length > 0 ? m.images : undefined;
    if (keepImages) {
      return {
        role: m.role,
        content: m.content,
        images: keepImages,
      };
    }
    return {
      role: m.role,
      content: m.content.trim() || "[历史附带照片]",
    };
  });
}

export type ChatSubmitOutcome =
  | { kind: "success"; history: ChatMessage[]; usage?: TokenUsage }
  | { kind: "aborted"; reason: "user" | "unmount"; previousMessages: ChatMessage[]; restoredText: string; restoredPhotos: PreparedPhoto[] }
  | { kind: "error"; message: string; previousMessages: ChatMessage[]; restoredText: string; restoredPhotos: PreparedPhoto[] };

export async function runExpertChatTurn(params: {
  text: string;
  photos: PreparedPhoto[];
  previousMessages: ChatMessage[];
  result: AgentIdentifyResponse | null;
  context?: IdentifyContext;
  specimenImages?: IdentifyImageInput[];
  model?: string;
  thinkingLevel?: HarnessThinkingLevel;
  signal: AbortSignal;
  getAbortReason: () => "user" | "unmount" | null;
  onOptimisticHistory: (next: ChatMessage[]) => void;
  onStreamEvent?: (event: AgentStreamEvent) => void;
  fetchImpl?: typeof fetch;
}): Promise<ChatSubmitOutcome> {
  const {
    text,
    photos,
    previousMessages,
    result,
    context,
    specimenImages,
    model,
    thinkingLevel,
    signal,
    getAbortReason,
    onOptimisticHistory,
    onStreamEvent,
    fetchImpl = fetch,
  } = params;

  const trimmed = text.trim();
  const attachedImages =
    photos.length > 0
      ? photos.map((p) => ({ mimeType: p.mimeType, data: p.base64 }))
      : undefined;

  const userMsg: ChatMessage = {
    id: createChatMessageId(),
    role: "user",
    content: trimmed,
    images: attachedImages,
    timestamp: new Date().toISOString(),
  };
  const nextHistory = trimChatHistory([...previousMessages, userMsg]);
  onOptimisticHistory(nextHistory);

  try {
    const res = await fetchImpl("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      signal,
      body: JSON.stringify({
        messages: serializeMessagesForChatApi(nextHistory),
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        identificationContext: result
          ? {
              status: result.status,
              reply_markdown: result.reply_markdown,
              // Keep display-only Commons previews out of follow-up requests.
              identification: result.identification && {
                ...result.identification,
                verification: {
                  ...result.identification.verification,
                  reference_images: result.identification.verification.reference_images?.map(
                    image => ({ ...image, preview_data_url: undefined }),
                  ),
                },
              },
              context,
              images:
                specimenImages && specimenImages.length > 0
                  ? specimenImages.slice(0, MAX_IMAGES)
                  : undefined,
            }
          : undefined,
      }),
    });

    let data: AgentChatResponse | { error?: string } | null = null;
    const contentType = res.headers?.get("content-type")?.toLowerCase() ?? "";

    if (res.ok && contentType.includes("text/event-stream")) {
      let streamError: string | null = null;
      await consumeAgentSseStream(res, {
        signal,
        onEvent: (event) => {
          onStreamEvent?.(event);
          if (event.type === "final_result" && event.kind === "chat") {
            data = event.data;
          } else if (event.type === "error") {
            streamError = event.error;
          }
        },
      });
      if (streamError) {
        data = { error: streamError };
      }
    } else {
      try {
        data = (await res.json()) as AgentChatResponse | { error?: string };
      } catch {
        data = null;
      }
    }

    if (signal.aborted) {
      return {
        kind: "aborted",
        reason: getAbortReason() ?? "user",
        previousMessages,
        restoredText: trimmed,
        restoredPhotos: photos,
      };
    }

    if (!res.ok || !data || !("reply_markdown" in data)) {
      const fallbackMessage =
        res.status === 413
          ? "上传的图片或对话内容体积过大（HTTP 413），请减少照片数量后重试。"
          : res.status >= 500
            ? `专家对话服务暂不可用（HTTP ${res.status}），请稍后重试。`
            : `专家对话请求失败（HTTP ${res.status}），请重试。`;
      throw new Error(
        (data && "error" in data && data.error) || fallbackMessage,
      );
    }

    const assistantMsg: ChatMessage = {
      id: createChatMessageId(),
      role: "assistant",
      content: data.reply_markdown,
      thinking_summary: data.thinking_summary,
      active_skills: data.active_skills,
      pipeline_trace:
        data.pipeline_trace && data.pipeline_trace.length > 0
          ? data.pipeline_trace
          : undefined,
      trace_id: data.trace_id,
      trace_spans:
        data.trace_spans && data.trace_spans.length > 0
          ? data.trace_spans
          : undefined,
      usage: data.usage,
      cumulative_usage: data.cumulative_usage,
      model: data.model ?? model,
      thinking_level: data.thinking_level ?? thinkingLevel,
      timestamp: new Date().toISOString(),
    };
    return {
      kind: "success",
      history: trimChatHistory([...nextHistory, assistantMsg]),
      usage: data.usage,
    };
  } catch (err) {
    if (signal.aborted) {
      return {
        kind: "aborted",
        reason: getAbortReason() ?? "user",
        previousMessages,
        restoredText: trimmed,
        restoredPhotos: photos,
      };
    }
    return {
      kind: "error",
      message: err instanceof Error ? err.message : "发送追问失败，请重试。",
      previousMessages,
      restoredText: trimmed,
      restoredPhotos: photos,
    };
  }
}

export function useExpertChat(params: {
  result: AgentIdentifyResponse | null;
  context?: IdentifyContext;
  specimenImages?: IdentifyImageInput[];
  model?: string;
  thinkingLevel?: HarnessThinkingLevel;
  contextWindow?: number;
  messages: ChatMessage[];
  onMessagesChange: (next: ChatMessage[], options?: { persist?: boolean }) => void;
  latestChatUsage?: TokenUsage | null;
  onChatUsageChange?: (usage: TokenUsage) => void;
}) {
  const {
    result,
    context,
    specimenImages,
    model,
    thinkingLevel,
    contextWindow,
    messages,
    onMessagesChange,
    latestChatUsage,
    onChatUsageChange,
  } = params;

  const [input, setInput] = useState("");
  const [pendingPhotos, setPendingPhotos] = useState<PreparedPhoto[]>([]);
  const [isProcessingPhotos, setIsProcessingPhotos] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [liveStream, setLiveStream] = useState<LiveAgentStreamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedDraft, setFailedDraft] = useState<{
    text: string;
    photos: PreparedPhoto[];
  } | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const abortReasonRef = useRef<"user" | "unmount" | null>(null);
  const unmountedRef = useRef(false);
  const requestIdRef = useRef(0);
  const pendingRollbackRef = useRef<ChatMessage[] | null>(null);
  const onMessagesChangeRef = useRef(onMessagesChange);

  useEffect(() => {
    onMessagesChangeRef.current = onMessagesChange;
  }, [onMessagesChange]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (abortControllerRef.current) {
        abortReasonRef.current = "unmount";
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
        if (pendingRollbackRef.current) {
          const rollback = pendingRollbackRef.current;
          pendingRollbackRef.current = null;
          onMessagesChangeRef.current(rollback, { persist: false });
        }
      }
    };
  }, []);

  const liveUsage = computeChatContextUsage({
    latestChatUsage,
    result,
    context,
    messages,
    draftInput: input,
    draftImageCount: pendingPhotos.length,
    specimenImageCount: specimenImages?.length ?? 0,
    contextWindow,
  });

  const addChatPhotos = async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.size > 0);
    if (list.length === 0) return;

    const remaining = MAX_IMAGES - pendingPhotos.length;
    if (remaining <= 0) {
      setError(`单条对话消息最多附带 ${MAX_IMAGES} 张照片。`);
      return;
    }

    setError(null);
    setIsProcessingPhotos(true);
    try {
      const slice = list.slice(0, remaining);
      // Use compressChatImageFile so EXIF capture time and GPS metadata are never read
      const prepared = await Promise.all(slice.map(compressChatImageFile));
      if (unmountedRef.current) return;
      setPendingPhotos((prev) => [...prev, ...prepared].slice(0, MAX_IMAGES));
      if (list.length > remaining) {
        setError(`单条消息最多附带 ${MAX_IMAGES} 张照片，多余图片已忽略。`);
      }
    } catch (err) {
      if (unmountedRef.current) return;
      setError(
        err instanceof Error ? err.message : "图片处理失败，请更换照片重试。",
      );
    } finally {
      if (!unmountedRef.current) {
        setIsProcessingPhotos(false);
      }
    }
  };

  const removeChatPhoto = (id: string) => {
    setPendingPhotos((prev) => prev.filter((item) => item.id !== id));
  };

  const cancelSending = useCallback(() => {
    if (!abortControllerRef.current) return;
    abortReasonRef.current = "user";
    abortControllerRef.current.abort();
  }, []);

  const sendQuestion = async (
    text: string,
    overridePhotos?: PreparedPhoto[],
  ) => {
    const photosToSend = overridePhotos ?? pendingPhotos;
    const trimmed = text.trim();
    if (
      (!trimmed && photosToSend.length === 0) ||
      isSending ||
      isProcessingPhotos
    ) {
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    abortReasonRef.current = null;
    pendingRollbackRef.current = messages;
    const requestId = ++requestIdRef.current;

    setInput("");
    setPendingPhotos([]);
    setError(null);
    setFailedDraft(null);
    setIsSending(true);
    setLiveStream(createInitialLiveStreamState());

    try {
      const outcome = await runExpertChatTurn({
        text: trimmed,
        photos: photosToSend,
        previousMessages: messages,
        result,
        context,
        specimenImages,
        model,
        thinkingLevel,
        signal: controller.signal,
        getAbortReason: () => abortReasonRef.current,
        onOptimisticHistory: (next) => onMessagesChange(next, { persist: false }),
        onStreamEvent: (event) => {
          if (unmountedRef.current || requestIdRef.current !== requestId) return;
          setLiveStream((prev) =>
            reduceLiveStreamState(prev ?? createInitialLiveStreamState(), event),
          );
        },
      });

      // Ignore responses from unmounted sessions or superseded requests so new sessions stay clean.
      if (unmountedRef.current || requestIdRef.current !== requestId) {
        return;
      }

      pendingRollbackRef.current = null;

      if (outcome.kind === "success") {
        onMessagesChange(outcome.history, { persist: true });
        if (outcome.usage) {
          onChatUsageChange?.(outcome.usage);
        }
      } else if (outcome.kind === "aborted") {
        if (outcome.reason === "user") {
          onMessagesChange(outcome.previousMessages, { persist: false });
          setInput(outcome.restoredText);
          setPendingPhotos(outcome.restoredPhotos);
          setError(null);
        }
      } else {
        onMessagesChange(outcome.previousMessages, { persist: false });
        setInput(outcome.restoredText);
        setPendingPhotos(outcome.restoredPhotos);
        setFailedDraft({
          text: outcome.restoredText,
          photos: outcome.restoredPhotos,
        });
        setError(outcome.message);
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        pendingRollbackRef.current = null;
      }
      if (!unmountedRef.current && requestIdRef.current === requestId) {
        setIsSending(false);
        setLiveStream(null);
      }
    }
  };

  const retryLastQuestion = () => {
    if (!failedDraft || isSending || isProcessingPhotos) return;
    const hasCurrentDraft = input.trim().length > 0 || pendingPhotos.length > 0;
    if (hasCurrentDraft) {
      void sendQuestion(input, pendingPhotos);
    } else {
      void sendQuestion(failedDraft.text, failedDraft.photos);
    }
  };

  return {
    input,
    setInput,
    pendingPhotos,
    isProcessingPhotos,
    addChatPhotos,
    removeChatPhoto,
    isSending,
    liveStream,
    error,
    canRetry: Boolean(failedDraft) && !isSending && !isProcessingPhotos,
    liveUsage,
    sendQuestion,
    cancelSending,
    retryLastQuestion,
  };
}
