import {
  ThinkingLevel,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type GoogleGenAI,
  type Part,
} from "@google/genai";
import { estimateTextTokens } from "../context-window";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODEL_ID,
  getActiveModelSpec,
  type HarnessThinkingLevel,
} from "../model-spec";
import type { TokenUsage } from "../schema";

export const MODEL_ID = DEFAULT_MODEL_ID;
export const MAX_OUTPUT_TOKENS = DEFAULT_MAX_OUTPUT_TOKENS;
export const RETRY_DELAYS_MS = [1500, 3500] as const;

export function toSdkThinkingLevel(level: HarnessThinkingLevel): ThinkingLevel {
  switch (level) {
    case "LOW":
      return ThinkingLevel.LOW;
    case "MEDIUM":
      return ThinkingLevel.MEDIUM;
    case "HIGH":
      return ThinkingLevel.HIGH;
    case "XHIGH":
      return ThinkingLevel.XHIGH;
    default:
      return ThinkingLevel.MINIMAL;
  }
}

const BLOCKED_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
  "RECITATION",
]);

export class GenAIServiceError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly userMessage: string;

  constructor(httpStatus: number, code: string, userMessage: string) {
    super(userMessage);
    this.name = "GenAIServiceError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.userMessage = userMessage;
  }
}

export function getApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim() ?? "";
  if (!key) {
    throw new GenAIServiceError(
      503,
      "MISSING_API_KEY",
      "服务端未配置 GEMINI_API_KEY，请在 .env.local 或系统环境变量中配置，或开启 MOCK_MODE=true 体验离线模拟模式。",
    );
  }
  return key;
}

export function createAbortedError(): GenAIServiceError {
  return new GenAIServiceError(499, "REQUEST_ABORTED", "请求已取消。");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortedError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.code === "number") return record.code;
  const msg = typeof record.message === "string" ? record.message : "";
  if (/\b429\b/.test(msg)) return 429;
  if (/\b503\b/.test(msg)) return 503;
  if (/\b504\b/.test(msg)) return 504;
  if (/\b401\b|\b403\b/.test(msg)) return 401;
  return undefined;
}

function isRetryableGenAIError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof GenAIServiceError) {
    if (err.code === "REQUEST_ABORTED") return false;
    return [429, 500, 502, 503, 504].includes(err.httpStatus);
  }
  const status = extractStatusCode(err);
  if (status && [429, 500, 502, 503, 504].includes(status)) return true;

  const message =
    err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    message.includes("resource_exhausted") ||
    message.includes("rate limit") ||
    message.includes("too many requests") ||
    message.includes("unavailable") ||
    message.includes("overloaded") ||
    message.includes("deadline_exceeded") ||
    message.includes("deadline expired") ||
    message.includes("503") ||
    message.includes("429")
  );
}

export function mapGenAIError(
  err: unknown,
  signal?: AbortSignal,
  modelDisplayName?: string,
): GenAIServiceError {
  if (err instanceof GenAIServiceError) {
    return err;
  }

  if (signal?.aborted) {
    return createAbortedError();
  }

  const status = extractStatusCode(err);
  const rawMessage = err instanceof Error ? err.message : String(err);
  const lower = rawMessage.toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes("api key not valid") ||
    lower.includes("api_key_invalid") ||
    lower.includes("permission_denied") ||
    lower.includes("unauthorized")
  ) {
    return new GenAIServiceError(
      401,
      "INVALID_API_KEY",
      "GEMINI_API_KEY 无效或权限不足，请检查您的 Google AI Studio API Key 配置。",
    );
  }

  if (
    status === 429 ||
    lower.includes("resource_exhausted") ||
    lower.includes("rate limit") ||
    lower.includes("quota")
  ) {
    return new GenAIServiceError(
      429,
      "RATE_LIMITED",
      "Google AI Studio API 请求过于频繁或配额已达上限（429），已自动重试仍受限，请稍候再试。",
    );
  }

  const modelLabel = modelDisplayName?.trim() || getActiveModelSpec().displayName;

  if (
    status === 503 ||
    lower.includes("unavailable") ||
    lower.includes("overloaded")
  ) {
    return new GenAIServiceError(
      503,
      "SERVICE_UNAVAILABLE",
      `${modelLabel} 模型服务暂时繁忙（503），请稍后再试。`,
    );
  }

  if (
    status === 504 ||
    lower.includes("deadline_exceeded") ||
    lower.includes("deadline expired") ||
    lower.includes("deadline exceeded")
  ) {
    return new GenAIServiceError(
      504,
      "MODEL_TIMEOUT",
      `${modelLabel} 模型生成超时（504），请稍后重试。`,
    );
  }

  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("aborted") ||
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("fetch failed")
  ) {
    return new GenAIServiceError(
      504,
      "NETWORK_TIMEOUT",
      "连接 Google AI Studio API 超时或网络中断，请检查网络代理后重试。",
    );
  }

  if (lower.includes("safety") || lower.includes("blocked")) {
    return new GenAIServiceError(
      422,
      "CONTENT_BLOCKED",
      "输入内容触发安全策略拦截，请更换清晰自然的生物照片后重试。",
    );
  }

  return new GenAIServiceError(
    500,
    "GENAI_INTERNAL_ERROR",
    `调用 ${modelLabel} 模型时发生内部异常，请稍后重试。`,
  );
}

export async function callWithRetry<T>(
  fn: () => Promise<T>,
  delaysMs: readonly number[] = RETRY_DELAYS_MS,
  signal?: AbortSignal,
  canRetry?: () => boolean,
): Promise<T> {
  let attempt = 0;
  // Total attempts = 1 + delaysMs.length (default: 3 total, 2 retries)
  while (true) {
    if (signal?.aborted) {
      throw createAbortedError();
    }
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortedError();
      }
      if (attempt >= delaysMs.length || canRetry?.() === false || !isRetryableGenAIError(err, signal)) {
        throw err;
      }
      const waitMs = delaysMs[attempt] ?? 1500;
      attempt += 1;
      await sleep(waitMs, signal);
    }
  }
}

/** Apply the same safety checks to text responses and native tool calls. */
export function assertResponseAllowed(
  response: GenerateContentResponse,
): string | undefined {
  const promptBlock = response.promptFeedback?.blockReason;
  if (promptBlock && BLOCKED_REASONS.has(String(promptBlock))) {
    throw new GenAIServiceError(
      422,
      "CONTENT_BLOCKED",
      "请求图片或文本触发了安全审核拦截，请更换清晰自然的照片后重试。",
    );
  }

  const candidate = response.candidates?.[0];
  const finishReason = candidate?.finishReason
    ? String(candidate.finishReason)
    : undefined;

  if (finishReason && BLOCKED_REASONS.has(finishReason)) {
    throw new GenAIServiceError(
      422,
      "CONTENT_BLOCKED",
      "模型输出触发安全策略拦截，请尝试补充文字描述或更换角度重新拍摄。",
    );
  }

  return finishReason;
}

/** Isolate thought parts from the final answer, with response.text as a fallback. */
export function extractThoughtAndAnswer(response: GenerateContentResponse): {
  thinkingText: string;
  answerText: string;
  finishReason?: string;
} {
  const finishReason = assertResponseAllowed(response);
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const thoughtChunks: string[] = [];
  const answerChunks: string[] = [];

  for (const part of parts) {
    if (typeof part.text !== "string" || part.text.length === 0) continue;
    if (part.thought === true) {
      thoughtChunks.push(part.text);
    } else {
      answerChunks.push(part.text);
    }
  }

  const thinkingText = thoughtChunks.join("\n").trim();
  let answerText = answerChunks.join("").trim();

  if (parts.length === 0 || (!answerText && !thinkingText)) {
    const fallbackText =
      typeof response.text === "string" ? response.text.trim() : "";
    if (fallbackText) {
      answerText = fallbackText;
    }
  }

  if (!answerText) {
    throw new GenAIServiceError(
      502,
      "EMPTY_MODEL_RESPONSE",
      "模型未返回有效回答正文，请稍后重试或补充更清晰的生物照片。",
    );
  }

  return {
    thinkingText,
    answerText,
    finishReason,
  };
}

export function extractTokenUsage(
  response: GenerateContentResponse,
  fallbackPromptText: string = "",
  fallbackOutputText: string = "",
  contextWindow: number = getActiveModelSpec().contextWindow,
): TokenUsage {
  const meta = response.usageMetadata;
  if (
    meta &&
    typeof meta.totalTokenCount === "number" &&
    meta.totalTokenCount > 0
  ) {
    const promptTokens = Math.max(0, meta.promptTokenCount ?? 0);
    const candidatesTokens = Math.max(0, meta.candidatesTokenCount ?? 0);
    const thoughtsTokens = Math.max(0, meta.thoughtsTokenCount ?? 0);
    const totalTokens = Math.max(
      meta.totalTokenCount,
      promptTokens + candidatesTokens + thoughtsTokens,
    );
    return {
      prompt_tokens: promptTokens,
      candidates_tokens: candidatesTokens,
      thoughts_tokens: thoughtsTokens,
      total_tokens: totalTokens,
      context_window: contextWindow,
      estimated: false,
    };
  }

  const estPrompt = estimateTextTokens(fallbackPromptText);
  const estOutput = estimateTextTokens(fallbackOutputText);
  return {
    prompt_tokens: estPrompt,
    candidates_tokens: estOutput,
    thoughts_tokens: 0,
    total_tokens: estPrompt + estOutput,
    context_window: contextWindow,
    estimated: true,
  };
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    candidates_tokens: a.candidates_tokens + b.candidates_tokens,
    thoughts_tokens: a.thoughts_tokens + b.thoughts_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    context_window: a.context_window,
    estimated: Boolean(a.estimated || b.estimated),
  };
}

/**
 * Call `generateContentStream` when streaming is enabled so thoughts (and chat answers)
 * flow to the client immediately as `thought_delta` / `answer_delta` SSE events,
 * while faithfully assembling all parts (including `thoughtSignature` and `functionCall`).
 */
export async function generateModelTurn(params: {
  ai: GoogleGenAI;
  request: GenerateContentParameters;
  stream: boolean;
  emitAnswerDelta?: boolean;
  signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
  onThoughtDelta?: (delta: string) => void;
  onAnswerDelta?: (delta: string) => void;
  /** Reset buffered, unpublished prefixes before a fresh network attempt. */
  onAttemptStart?: () => void;
  canRetry?: () => boolean;
}): Promise<GenerateContentResponse> {
  if (!params.stream) {
    const response = await callWithRetry(
      () => params.ai.models.generateContent(params.request),
      params.retryDelaysMs ?? [1500],
      params.signal,
    );
    const parts = response.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (typeof part.text !== "string" || !part.text) continue;
      if (part.thought === true) {
        params.onThoughtDelta?.(part.text);
      } else if (params.emitAnswerDelta) {
        params.onAnswerDelta?.(part.text);
      }
    }
    return response;
  }

  return callWithRetry(
    async () => {
      params.onAttemptStart?.();
      const streamIter = await params.ai.models.generateContentStream(
        params.request,
      );
      const mergedParts: Part[] = [];
      let finishReason: NonNullable<
        GenerateContentResponse["candidates"]
      >[number]["finishReason"];
      let promptFeedback: GenerateContentResponse["promptFeedback"];
      let usageMetadata: GenerateContentResponse["usageMetadata"];
      let hasFunctionCall = false;

      for await (const chunk of streamIter) {
        if (params.signal?.aborted) {
          throw createAbortedError();
        }
        assertResponseAllowed(chunk);
        if (chunk.promptFeedback) {
          promptFeedback = chunk.promptFeedback;
        }
        if (chunk.usageMetadata) {
          usageMetadata = chunk.usageMetadata;
        }
        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) {
          finishReason = candidate.finishReason;
        }
        const chunkParts = candidate?.content?.parts ?? [];
        for (const part of chunkParts) {
          if (part.functionCall) {
            hasFunctionCall = true;
            mergedParts.push(part);
            continue;
          }
          if (typeof part.text === "string" && part.text.length > 0) {
            if (part.thought === true) {
              params.onThoughtDelta?.(part.text);
            } else if (params.emitAnswerDelta && !hasFunctionCall) {
              params.onAnswerDelta?.(part.text);
            }
          }
          const prev = mergedParts.at(-1);
          const canMergeText =
            prev &&
            typeof prev.text === "string" &&
            typeof part.text === "string" &&
            Boolean(prev.thought) === Boolean(part.thought) &&
            !prev.functionCall &&
            !part.functionCall &&
            !prev.thoughtSignature &&
            !part.thoughtSignature;
          if (canMergeText) {
            prev.text = `${prev.text}${part.text}`;
          } else {
            mergedParts.push({ ...part });
          }
        }
      }

      return {
        candidates: [
          {
            finishReason,
            content: {
              role: "model",
              parts: mergedParts,
            },
          },
        ],
        ...(promptFeedback ? { promptFeedback } : {}),
        ...(usageMetadata ? { usageMetadata } : {}),
      } as GenerateContentResponse;
    },
    params.retryDelaysMs ?? [1500],
    params.signal,
    params.canRetry,
  );
}
