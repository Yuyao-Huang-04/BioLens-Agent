import type {
  AgentIdentifyResponse,
  ChatMessage,
  IdentifyContext,
  TokenUsage,
} from "./schema";
import { formatTaxonomySummary } from "./taxonomy";

export const GEMMA_4_CONTEXT_WINDOW = 262_144; // 256K tokens for gemma-4-31b-it
export const ESTIMATED_IMAGE_TOKENS = 258;

/**
 * Lightweight bilingual (CJK + Latin/ASCII) token estimator for client previews
 * and fallback accounting when an endpoint omits usageMetadata.
 */
export function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  let cjkCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    }
  }
  const otherCount = trimmed.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount / 1.5 + otherCount / 4));
}

export function formatTokenCount(count: number): string {
  const safe = Math.max(0, Math.round(count));
  // Preserve exact binary context window labels (e.g., 131072 -> 128K, 262144 -> 256K, 1048576 -> 1M)
  if (safe >= 1_048_576 && safe % 1_048_576 === 0) {
    return `${safe / 1_048_576}M`;
  }
  if (safe >= 65_536 && safe % 1024 === 0) {
    return `${safe / 1024}K`;
  }
  if (safe >= 100_000) {
    return `${Math.round(safe / 1000)}K`;
  }
  if (safe >= 1000) {
    return `${(safe / 1000).toFixed(1)}K`;
  }
  return String(safe);
}

export function formatUsagePercent(used: number, limit: number): string {
  if (limit <= 0 || used <= 0) return "0%";
  const pct = (used / limit) * 100;
  if (pct < 0.1) return "<0.1%";
  if (pct < 10) return `${pct.toFixed(1)}%`;
  if (pct >= 100) return "100%";
  return `${Math.round(pct)}%`;
}

export function createEmptyUsage(
  contextWindow: number = GEMMA_4_CONTEXT_WINDOW,
): TokenUsage {
  return {
    prompt_tokens: 0,
    candidates_tokens: 0,
    thoughts_tokens: 0,
    total_tokens: 0,
    context_window: contextWindow,
    estimated: true,
  };
}

function estimateContextBriefTokens(
  result: AgentIdentifyResponse | null,
  context?: IdentifyContext,
): number {
  const basePersonaTokens = 260;
  if (!result) return basePersonaTokens;

  const parts: string[] = [result.reply_markdown];
  if (result.identification) {
    const id = result.identification;
    parts.push(
      id.common_name,
      id.scientific_name,
      formatTaxonomySummary(id.taxonomy),
      id.risk_notes ?? "",
      id.key_visual_features.join(" "),
      id.habitat_and_care,
    );
  }
  if (context?.capturedAt) {
    parts.push(context.capturedAt);
  }
  if (typeof context?.lat === "number" && typeof context?.lng === "number") {
    parts.push(`${context.lat.toFixed(4)}, ${context.lng.toFixed(4)}`);
  }
  if (context?.locationName) {
    parts.push(context.locationName);
  }
  return basePersonaTokens + estimateTextTokens(parts.join("\n"));
}

/**
 * Compute live TokenUsage for the multi-turn Expert Chat panel.
 * Combines the latest real API usage (when available) with unsent draft tokens,
 * or estimates from current specimen context + message history beforehand.
 */
export function computeChatContextUsage(params: {
  latestChatUsage?: TokenUsage | null;
  result: AgentIdentifyResponse | null;
  context?: IdentifyContext;
  messages: ChatMessage[];
  draftInput: string;
  draftImageCount?: number;
  specimenImageCount?: number;
  contextWindow?: number;
}): TokenUsage {
  const windowLimit = Math.max(
    1,
    params.contextWindow ??
      params.latestChatUsage?.context_window ??
      params.result?.usage?.context_window ??
      GEMMA_4_CONTEXT_WINDOW,
  );
  const draftTokens =
    estimateTextTokens(params.draftInput) +
    Math.max(0, params.draftImageCount ?? 0) * ESTIMATED_IMAGE_TOKENS;

  if (params.latestChatUsage) {
    const base = params.latestChatUsage;
    const promptWithDraft = base.prompt_tokens + draftTokens;
    const totalWithDraft = base.total_tokens + draftTokens;
    return {
      ...base,
      prompt_tokens: promptWithDraft,
      total_tokens: totalWithDraft,
      context_window: windowLimit,
      estimated: base.estimated || draftTokens > 0,
    };
  }

  if (
    !params.result &&
    params.messages.length === 0 &&
    !params.draftInput.trim() &&
    (params.draftImageCount ?? 0) === 0 &&
    (params.specimenImageCount ?? 0) === 0
  ) {
    return createEmptyUsage(windowLimit);
  }

  const contextTokens =
    estimateContextBriefTokens(params.result, params.context) +
    Math.max(0, params.specimenImageCount ?? 0) * ESTIMATED_IMAGE_TOKENS;
  let historyPrompt = contextTokens;
  let historyOutput = 0;

  for (const msg of params.messages) {
    const t =
      estimateTextTokens(msg.content) +
      (msg.images?.length ?? 0) * ESTIMATED_IMAGE_TOKENS;
    if (msg.role === "user") {
      historyPrompt += t;
    } else {
      historyOutput += t;
    }
  }

  const promptTokens = historyPrompt + draftTokens;
  const totalTokens = promptTokens + historyOutput;

  return {
    prompt_tokens: promptTokens,
    candidates_tokens: historyOutput,
    thoughts_tokens: 0,
    total_tokens: totalTokens,
    context_window: windowLimit,
    estimated: true,
  };
}
