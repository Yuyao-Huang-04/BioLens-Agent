export const DEFAULT_MODEL_ID = "gemma-4-31b-it";
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

export const HARNESS_THINKING_LEVELS = [
  "MINIMAL",
  "LOW",
  "MEDIUM",
  "HIGH",
  "XHIGH",
] as const;

export type HarnessThinkingLevel = (typeof HARNESS_THINKING_LEVELS)[number];

export type ModelFamily = "gemma-4" | "gemini-3" | "gemini-4" | "other";

export type ModelPricing = {
  /** Whether Google AI Studio offers a rate-limited Free Tier for this model. */
  freeTier: boolean;
  /** Standard paid-tier input price in USD per 1M tokens (0 for hosted Gemma open models). */
  inputPerMillionUsd: number;
  /** Standard paid-tier output price (including thinking tokens) in USD per 1M tokens. */
  outputPerMillionUsd: number;
  /** Optional promotional pricing notice (e.g. introductory rates). */
  promoNote?: string;
  /** Concise billing / tier note shown in selector. */
  note?: string;
};

export type ModelSpec = {
  id: string;
  displayName: string;
  family: ModelFamily;
  contextWindow: number;
  maxOutputTokens: number;
  thinkingLevel: HarnessThinkingLevel;
  supportedThinkingLevels: readonly HarnessThinkingLevel[];
  pricing: ModelPricing;
};

export type ModelOption = ModelSpec & {
  tagline: string;
};

export const THINKING_LEVEL_META: Record<
  HarnessThinkingLevel,
  { label: string; shortLabel: string; description: string }
> = {
  MINIMAL: {
    label: "极速",
    shortLabel: "MINIMAL",
    description: "最少思考开销，响应最快",
  },
  LOW: {
    label: "轻量",
    shortLabel: "LOW",
    description: "轻量形态核验，低延迟",
  },
  MEDIUM: {
    label: "均衡",
    shortLabel: "MEDIUM",
    description: "辨识准确度与耗时均衡",
  },
  HIGH: {
    label: "深度",
    shortLabel: "HIGH",
    description: "充分比对近缘种与多图细节",
  },
  XHIGH: {
    label: "极限",
    shortLabel: "XHIGH",
    description: "超深度前沿推理（仅 Hydrogen / Neon）",
  },
};

export const MODEL_FAMILY_LABELS: Record<ModelFamily, string> = {
  "gemma-4": "Gemma 4 开源多模态",
  "gemini-3": "Gemini 3 系列",
  "gemini-4": "Gemini 4 前沿系列",
  other: "自定义模型",
};

/**
 * Curated 10-model catalog verified for multimodal image input, native function
 * calling, thoughtSignature preservation, and streaming in `@google/genai`.
 * Deprecated `gemini-4-argon` is intentionally omitted.
 */
export const DEFAULT_SELECTABLE_MODEL_IDS = [
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
] as const;

type KnownModelEntry = Omit<ModelSpec, "id"> & { tagline: string };

const KNOWN_MODELS: Record<string, KnownModelEntry> = {
  "gemma-4-31b-it": {
    displayName: "Gemma 4 31B",
    family: "gemma-4",
    contextWindow: 262_144,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      note: "免费开放（限速）",
    },
    tagline: "开源多模态默认模型 · 31B 稠密架构",
  },
  "gemma-4-26b-a4b-it": {
    displayName: "Gemma 4 26B MoE",
    family: "gemma-4",
    contextWindow: 262_144,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      note: "免费开放（限速）",
    },
    tagline: "混合专家轻量架构 · 4B 激活极速响应",
  },
  "gemini-3.1-flash-lite": {
    displayName: "Gemini 3.1 Flash-Lite",
    family: "gemini-3",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0.25,
      outputPerMillionUsd: 1.5,
      note: "含免费层",
    },
    tagline: "极致性价比 · 轻量高频辨识",
  },
  "gemini-3.5-flash-lite": {
    displayName: "Gemini 3.5 Flash-Lite",
    family: "gemini-3",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 2.5,
      note: "含免费层",
    },
    tagline: "高吞吐智能体轻量模型 · 工具调用稳健",
  },
  "gemini-3-flash-preview": {
    displayName: "Gemini 3 Flash Preview",
    family: "gemini-3",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0.5,
      outputPerMillionUsd: 3.0,
      note: "含免费层 · Preview",
    },
    tagline: "3 系 Flash 预览版 · 1M 上下文",
  },
  "gemini-3.6-flash": {
    displayName: "Gemini 3.6 Flash",
    family: "gemini-3",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0.75,
      outputPerMillionUsd: 3.75,
      promoNote: "优惠至 2026/12/31（原价 $1.50/$7.50）",
      note: "含免费层 · 限时优惠",
    },
    tagline: "均衡多模态 Flash · 支持极速 MINIMAL",
  },
  "gemini-3.8-flash": {
    displayName: "Gemini 3.8 Flash",
    family: "gemini-3",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "LOW",
    supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0.75,
      outputPerMillionUsd: 3.75,
      promoNote: "优惠至 2026/12/31（原价 $1.50/$7.50）",
      note: "含免费层 · 限时优惠",
    },
    tagline: "高阶 3 系 Flash · 强形态比对与规划",
  },
  "gemini-4-hydrogen": {
    displayName: "Gemini 4 Hydrogen",
    family: "gemini-4",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "LOW",
    supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH", "XHIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      note: "含免费层",
    },
    tagline: "Gemini 4 高效主力 · 含免费层 4 系",
  },
  "gemini-4-neon": {
    displayName: "Gemini 4 Neon",
    family: "gemini-4",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "LOW",
    supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH", "XHIGH"],
    pricing: {
      freeTier: false,
      inputPerMillionUsd: 3.0,
      outputPerMillionUsd: 15.0,
      note: "仅付费层",
    },
    tagline: "前沿智能与速度兼得 · 支持 XHIGH",
  },
  "gemini-4-carbon": {
    displayName: "Gemini 4 Carbon",
    family: "gemini-4",
    contextWindow: 1_048_576,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "LOW",
    supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: false,
      inputPerMillionUsd: 4.0,
      outputPerMillionUsd: 20.0,
      note: "仅付费层",
    },
    tagline: "旗舰高精度形态推理 · 复杂近缘种辨识",
  },
};

const VALID_THINKING_LEVELS = new Set<HarnessThinkingLevel>(
  HARNESS_THINKING_LEVELS,
);

const LEVEL_ORDER: Record<HarnessThinkingLevel, number> = {
  MINIMAL: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  XHIGH: 4,
};

/**
 * Clamp any requested thinking level into a model's supported thinking range so
 * incompatible combinations (such as `MINIMAL` on `gemini-3.8-flash` / `gemini-4-*`
 * or `XHIGH` on `gemini-4-carbon` / `gemini-3.*` / `gemma-4-*`) never trigger HTTP 400.
 */
export function clampThinkingLevel(
  requested: string | undefined,
  supported: readonly HarnessThinkingLevel[],
  fallback: HarnessThinkingLevel,
): HarnessThinkingLevel {
  const normalized = requested?.trim().toUpperCase() as
    | HarnessThinkingLevel
    | undefined;
  if (!normalized || !VALID_THINKING_LEVELS.has(normalized)) {
    return supported.includes(fallback) ? fallback : (supported[0] ?? "LOW");
  }
  if (supported.includes(normalized)) {
    return normalized;
  }
  const targetRank = LEVEL_ORDER[normalized];
  const sorted = [...supported].sort((a, b) => LEVEL_ORDER[a] - LEVEL_ORDER[b]);
  if (sorted.length === 0) return fallback;
  if (targetRank < LEVEL_ORDER[sorted[0]]) return sorted[0];
  if (targetRank > LEVEL_ORDER[sorted[sorted.length - 1]]) {
    return sorted[sorted.length - 1];
  }
  // Pick the nearest supported level (prefer lower/faster level on exact tie)
  let best = sorted[0];
  let bestDist = Math.abs(LEVEL_ORDER[best] - targetRank);
  for (const lvl of sorted.slice(1)) {
    const dist = Math.abs(LEVEL_ORDER[lvl] - targetRank);
    if (dist < bestDist) {
      best = lvl;
      bestDist = dist;
    }
  }
  return best;
}

function formatUsd(amount: number): string {
  if (amount <= 0) return "$0";
  return amount < 1 ? `$${amount.toFixed(2)}` : `$${amount % 1 === 0 ? amount.toFixed(0) : amount.toFixed(2)}`;
}

/**
 * Compact per-1M-token pricing label for the model selector (e.g. "免费", "$0.75 / $3.75").
 */
export function formatModelPricePair(pricing: ModelPricing): string {
  if (pricing.inputPerMillionUsd === 0 && pricing.outputPerMillionUsd === 0) {
    return "免费";
  }
  return `${formatUsd(pricing.inputPerMillionUsd)} / ${formatUsd(pricing.outputPerMillionUsd)}`;
}

function inferModelDefaults(id: string): KnownModelEntry {
  const lower = id.trim().toLowerCase();
  const known = KNOWN_MODELS[lower];
  if (known) return known;

  // Gemma 4 custom variants (E2B / E4B = 128K, 26B / 31B = 256K; binary MINIMAL / HIGH thinking)
  if (lower.startsWith("gemma-4")) {
    const isEdge = /^gemma-4-e[24]b\b/.test(lower);
    return {
      displayName: "Gemma 4",
      family: "gemma-4",
      contextWindow: isEdge ? 131_072 : 262_144,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      thinkingLevel: "MINIMAL",
      supportedThinkingLevels: ["MINIMAL", "HIGH"],
      pricing: {
        freeTier: true,
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
        note: "开源模型",
      },
      tagline: `Gemma 4 · ${isEdge ? "128K" : "256K"} 上下文`,
    };
  }

  // Gemini 4 custom variants (all enforce LOW floor)
  if (lower.startsWith("gemini-4")) {
    const suffix = id.trim().slice("gemini-4-".length);
    const labelSuffix = suffix
      ? suffix
          .split("-")
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ")
      : "";
    return {
      displayName: labelSuffix ? `Gemini 4 ${labelSuffix}` : "Gemini 4",
      family: "gemini-4",
      contextWindow: 1_048_576,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      thinkingLevel: "LOW",
      supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH"],
      pricing: {
        freeTier: false,
        inputPerMillionUsd: 3.0,
        outputPerMillionUsd: 15.0,
        note: "按官方付费标准计费",
      },
      tagline: "Gemini 4 前沿多模态 · 1M 上下文",
    };
  }

  // Gemini 3 custom variants
  if (lower.startsWith("gemini-3")) {
    const versionMatch = /^gemini-(3(?:\.\d+)?)/.exec(lower);
    const ver = versionMatch?.[1] ?? "3";
    const isPro = /\bpro\b|-pro\b/.test(lower);
    const is38OrHigher = Number(ver) >= 3.8;
    const isFlashLite = /flash-lite/.test(lower);
    const isFlash = /flash/.test(lower);
    const displayName = isPro
      ? `Gemini ${ver} Pro`
      : isFlashLite
        ? `Gemini ${ver} Flash-Lite`
        : isFlash
          ? `Gemini ${ver} Flash`
          : `Gemini ${ver}`;
    const minLow = isPro || is38OrHigher;
    return {
      displayName,
      family: "gemini-3",
      contextWindow: 1_048_576,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      thinkingLevel: minLow ? "LOW" : "MINIMAL",
      supportedThinkingLevels: minLow
        ? ["LOW", "MEDIUM", "HIGH"]
        : ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
      pricing: {
        freeTier: true,
        inputPerMillionUsd: isFlashLite ? 0.3 : 0.75,
        outputPerMillionUsd: isFlashLite ? 2.5 : 3.75,
        note: "参考 Gemini 3 标准价",
      },
      tagline: `${displayName} · 1M 上下文`,
    };
  }

  if (lower.startsWith("gemini-")) {
    const isPro = /\bpro\b|-pro\b/.test(lower);
    return {
      displayName: isPro ? "Gemini Pro" : "Gemini",
      family: "other",
      contextWindow: 1_048_576,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      thinkingLevel: isPro ? "LOW" : "MINIMAL",
      supportedThinkingLevels: isPro
        ? ["LOW", "MEDIUM", "HIGH"]
        : ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
      pricing: {
        freeTier: true,
        inputPerMillionUsd: 0.5,
        outputPerMillionUsd: 3.0,
        note: "以 AI Studio 实时价为准",
      },
      tagline: "自定义 Gemini 模型 · 1M 上下文",
    };
  }

  return {
    displayName: id.trim() || "Gemma 4 31B",
    family: "other",
    contextWindow: 262_144,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel: "MINIMAL",
    supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    pricing: {
      freeTier: true,
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      note: "自定义模型",
    },
    tagline: `${id.trim() || "Gemma 4"} · 256K 上下文`,
  };
}

function readEnvString(name: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  const val = process.env[name]?.trim();
  return val ? val : undefined;
}

/**
 * Resolve model metadata (display name, context window, thinking level, supported
 * thinking range, pricing, max output tokens) from an explicit model ID or
 * `process.env.GEMINI_MODEL`. Safe to call on both server and client.
 */
export function resolveModelSpec(
  explicitModelId?: string,
  options?: {
    allowEnvOverrides?: boolean;
    thinkingLevel?: HarnessThinkingLevel;
  },
): ModelSpec {
  const useEnv = options?.allowEnvOverrides !== false;
  const id =
    explicitModelId?.trim() ||
    (useEnv ? readEnvString("GEMINI_MODEL") : undefined) ||
    DEFAULT_MODEL_ID;
  const defaults = inferModelDefaults(id);

  let contextWindow = defaults.contextWindow;
  if (useEnv) {
    const envCtx = readEnvString("GEMINI_CONTEXT_WINDOW");
    if (envCtx && /^\d+$/.test(envCtx)) {
      const parsed = Number(envCtx);
      if (Number.isSafeInteger(parsed) && parsed >= 4096) {
        contextWindow = parsed;
      }
    }
  }

  const envLevel = useEnv ? readEnvString("GEMINI_THINKING_LEVEL") : undefined;
  const requestedLevel = options?.thinkingLevel ?? envLevel;
  const thinkingLevel = clampThinkingLevel(
    requestedLevel,
    defaults.supportedThinkingLevels,
    defaults.thinkingLevel,
  );

  return {
    id,
    displayName: defaults.displayName,
    family: defaults.family,
    contextWindow,
    maxOutputTokens: defaults.maxOutputTokens,
    thinkingLevel,
    supportedThinkingLevels: defaults.supportedThinkingLevels,
    pricing: defaults.pricing,
  };
}

export function getActiveModelSpec(): ModelSpec {
  return resolveModelSpec();
}

/**
 * Return the selectable model options exposed to the frontend ModelSelector.
 * Uses `GEMINI_AVAILABLE_MODELS` (comma-separated) when configured, otherwise
 * the verified 10-model Gemma 4 / Gemini 3 / Gemini 4 catalog, always ensuring
 * the server default `GEMINI_MODEL` is included.
 */
export function getSelectableModels(): ModelOption[] {
  const envList = readEnvString("GEMINI_AVAILABLE_MODELS");
  const rawIds = envList
    ? envList
        .split(",")
        .map((item) => item.trim())
        .filter((item) => /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(item))
    : [...DEFAULT_SELECTABLE_MODEL_IDS];

  const defaultId = getActiveModelSpec().id;
  const uniqueIds: string[] = [];
  for (const id of [defaultId, ...rawIds]) {
    if (!uniqueIds.some((existing) => existing.toLowerCase() === id.toLowerCase())) {
      uniqueIds.push(id);
    }
  }

  return uniqueIds.map((id) => {
    const isServerDefault = id.toLowerCase() === defaultId.toLowerCase();
    const spec = resolveModelSpec(id, {
      allowEnvOverrides: isServerDefault,
    });
    const entry = inferModelDefaults(id);
    return {
      ...spec,
      tagline: entry.tagline,
    };
  });
}

export function isAllowedModelId(modelId: string): boolean {
  const target = modelId.trim().toLowerCase();
  if (!target) return false;
  return getSelectableModels().some((m) => m.id.toLowerCase() === target);
}

/**
 * Extract the recorded model ID and thinking level from a completed/saved
 * identification result or chat message, falling back to `trace_spans` attributes
 * (for entries saved before top-level fields were added) and finally `fallbackModelId`.
 */
export function extractRecordedModelMetadata(
  source:
    | {
        model?: string;
        thinking_level?: string;
        trace_spans?: Array<{
          attributes?: Record<string, string | number | boolean>;
        }>;
      }
    | null
    | undefined,
  fallbackModelId: string = DEFAULT_MODEL_ID,
): { model: string; thinkingLevel?: HarnessThinkingLevel } {
  let recordedModel = source?.model?.trim() || undefined;
  let recordedThinking = source?.thinking_level?.trim().toUpperCase() || undefined;

  if ((!recordedModel || !recordedThinking) && Array.isArray(source?.trace_spans)) {
    for (const span of source.trace_spans) {
      const attrs = span?.attributes;
      if (!attrs) continue;
      if (!recordedModel && typeof attrs.model === "string" && attrs.model.trim()) {
        recordedModel = attrs.model.trim();
      }
      if (
        !recordedThinking &&
        typeof attrs.thinking_level === "string" &&
        attrs.thinking_level.trim()
      ) {
        recordedThinking = attrs.thinking_level.trim().toUpperCase();
      }
      if (recordedModel && recordedThinking) break;
    }
  }

  const validThinking =
    recordedThinking &&
    VALID_THINKING_LEVELS.has(recordedThinking as HarnessThinkingLevel)
      ? (recordedThinking as HarnessThinkingLevel)
      : undefined;

  return {
    model: recordedModel || fallbackModelId,
    ...(validThinking ? { thinkingLevel: validThinking } : {}),
  };
}
