import {
  type Content,
  type FunctionDeclaration,
  type GenerateContentResponse,
  type Part,
} from "@google/genai";
import { z } from "zod";
import {
  ESTIMATED_IMAGE_TOKENS,
  estimateTextTokens,
} from "./context-window";
import { compactChatHistoryForContextWindow } from "./harness/context-compaction";
import { experimentScope } from "./harness/experiment";
import type { AgentEventListener } from "./harness/events";
import {
  assertResponseAllowed,
  callWithRetry,
  extractThoughtAndAnswer,
  extractTokenUsage,
  GenAIServiceError,
  mapGenAIError,
  MAX_OUTPUT_TOKENS,
  MODEL_ID,
  RETRY_DELAYS_MS,
} from "./harness/model-client";
import { buildHarnessSystemInstruction, getToolProfile } from "./harness/policy";
import { runAgentLoop } from "./harness/runner";
import { TraceCollector } from "./harness/trace";
import type { AgentLoopResult } from "./harness/types";
import {
  type HarnessThinkingLevel,
  resolveModelSpec,
} from "./model-spec";
import { extractOutermostJsonObject } from "./safe-json";
import { listSkillMetadata } from "./skills";
import type {
  ActiveSkill,
  ChatIdentificationContext,
  ChatMessage,
  IdentifyContext,
  IdentifyImageInput,
  ImageMetadata,
  PipelineTraceStep,
  PreviousAnalysis,
  TokenUsage,
  TraceSpan,
} from "./schema";
import { formatTaxonomySummary } from "./taxonomy";
import { cleanLatexNotation } from "./text-sanitize";

export {
  callWithRetry,
  extractThoughtAndAnswer,
  extractTokenUsage,
  GenAIServiceError,
  mapGenAIError,
  MAX_OUTPUT_TOKENS,
  MODEL_ID,
  RETRY_DELAYS_MS,
};

export function buildIdentifyPromptText(input: {
  imageCount: number;
  userNote?: string;
  context?: IdentifyContext;
  previousAnalysis?: PreviousAnalysis;
}): string {
  const experiment = experimentScope.getStore();
  const contextLines: string[] = [];
  if (input.context?.capturedAt) {
    contextLines.push(`- 拍摄时间：${input.context.capturedAt}`);
  }
  if (
    typeof input.context?.lat === "number" &&
    typeof input.context?.lng === "number"
  ) {
    contextLines.push(
      `- GPS 坐标：纬度 ${input.context.lat.toFixed(4)}, 经度 ${input.context.lng.toFixed(4)}`,
    );
  }
  if (input.context?.locationName) {
    contextLines.push(`- 观测地点：${input.context.locationName}`);
  }

  const previousBlock = input.previousAnalysis
    ? [
        "【上一轮识别与追问上下文（本轮为用户补拍/补充描述后的二次复核）】",
        input.previousAnalysis.common_name
          ? `- 上一轮候选物种：${input.previousAnalysis.common_name} (${input.previousAnalysis.scientific_name ?? "学名待定"})`
          : "",
        input.previousAnalysis.category
          ? `- 上一轮类群线索（允许重新判断）：${input.previousAnalysis.category}`
          : "",
        typeof input.previousAnalysis.confidence === "number"
          ? `- 上一轮置信度：${Math.round(input.previousAnalysis.confidence * 100)}%`
          : "",
        input.previousAnalysis.summary
          ? `- 上一轮判断摘要：${input.previousAnalysis.summary}`
          : "",
        input.previousAnalysis.clarification_questions?.length
          ? `- 上一轮追问重点：${input.previousAnalysis.clarification_questions.join("；")}`
          : "",
        "请结合新增的补充照片与描述，重新审视并更新置信度、安全提示与最终结论。",
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  return [
    `你是 BioLens 生物分类学专家，依据全部 ${input.imageCount} 张照片及补充信息鉴别物种。`,
    input.userNote?.trim() ? `【用户说明】\n${input.userNote.trim()}` : "",
    contextLines.length ? `【拍摄环境】\n${contextLines.join("\n")}` : "",
    previousBlock,
    experiment?.capabilities === "none" ? "【流程】直接根据照片和补充资料判断，不调用工具。" :
    experiment?.capabilities === "skills" ? "【流程】按需读取 read_skill 规范，依据照片判断，无外部数据库。" :
    "【流程】先观察照片初判类群；植物、动物、真菌、昆虫/节肢动物必须先调用 read_skill，再细分鉴别。候选明确后并发查 iNaturalist、Wikipedia、Commons 和保护名录。iNaturalist 只查可靠拉丁学名，同时附带具体常用名、英文检索词与可见特征。等文字核验及保护结论回流后写正文；extract/summary 仅作参考，不照搬，不冒充照片事实。三张参考图只用 Commons，后台视觉审核与正文并行，不等图、不因缺图重写。真正改判须补查；同一对象名称变化按证据复用。工具失败保守定稿、不反复重试；非生物或已确定需补拍时无需外部查库。".replace("必须先调用 read_skill", experiment?.eager ? "使用已载入的规范" : "必须先调用 read_skill"),
    "【状态】非生物设 not_organism，省略 identification；置信度 < 0.75 设 needs_more_info，给出 1~3 条具体补拍或观察问题；否则设 identified，clarification_questions 为空数组。不要猜造看不到的特征。",
    "【安全】图像识别不能作为食用或入药依据。真菌不得断言安全食用，已知或疑似有毒时明确说明具体风险。毒性、宠物风险、致敏、蛰刺及保护事项须明确预警；宠物疑似误食或有异常症状时建议联系宠物医院，避免自行催吐。",
    "【输出】仅输出合法 JSON，无围栏及额外说明。先写 status；identified 时 identification 的 category、common_name、scientific_name、confidence 放在正文前。文本用简体中文（学名除外），不用 LaTeX；杂交用 ×，勾选用 ✓。学名使用可确认的规范种名或属名；iNaturalist 只用该拉丁学名查询。",
    "通用结构如下；status 取 identified/needs_more_info/not_organism，category 取 plant/animal/fungi/insect/other，confidence 为 0~1。taxonomy 按可确认情况填写 kingdom/phylum/class/order/family/genus/species（优先“中文名 (拉丁名)”格式），无法确认或缺失的层级留空字符串，不编造也不强凑中间层级。risk_notes 仅写有依据的具体毒性、接触或保护注意事项，无则留空，不给通用安全评级。仅补入当前类群已读取 Skill 要求的扩展字段，不混入其他类群字段：",
    '{"status":"identified","identification":{"category":"other","common_name":"中文常用名","scientific_name":"","confidence":0.75,"taxonomy":{"kingdom":"","phylum":"","class":"","order":"","family":"中文科名 (拉丁科名)","genus":"中文属名 (拉丁属名)","species":""},"key_visual_features":["图中可见特征"],"risk_notes":"","habitat_and_care":"生境或养护建议"},"reply_markdown":"辨识总结与必要安全提醒","clarification_questions":[]}',
  ]
    .filter(Boolean)
    .join("\n");
}

function formatImageMetadataItems(
  meta?: ImageMetadata,
  locationName?: string,
): string[] {
  const items: string[] = [];
  if (meta?.capturedAt) {
    items.push(`拍摄时间（已授权读取 EXIF）：${meta.capturedAt}`);
  }
  if (typeof meta?.lat === "number" && typeof meta?.lng === "number") {
    items.push(
      `GPS 坐标（已授权读取 EXIF）：纬度 ${meta.lat.toFixed(4)}, 经度 ${meta.lng.toFixed(4)}`,
    );
  }
  if (locationName?.trim()) {
    items.push(`观测地点：${locationName.trim()}`);
  }
  return items;
}

/**
 * Attach capture time, GPS coordinates, and location directly beside their
 * corresponding image parts instead of mixing them into the species monograph.
 */
export function buildSpecimenImageParts(
  images: IdentifyImageInput[],
  context?: IdentifyContext,
  labelPrefix: string = "样本照片",
): Part[] {
  const hasPerImageMeta = images.some(
    (img) =>
      Boolean(img.metadata?.capturedAt) ||
      (typeof img.metadata?.lat === "number" &&
        typeof img.metadata?.lng === "number"),
  );
  const locationName = context?.locationName?.trim() || undefined;
  const parts: Part[] = [];

  if (hasPerImageMeta) {
    images.forEach((img, index) => {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.data,
        },
      });
      const includeLocationHere = images.length === 1 ? locationName : undefined;
      const items = formatImageMetadataItems(img.metadata, includeLocationHere);
      if (items.length > 0) {
        const heading =
          images.length > 1
            ? `【${labelPrefix} ${index + 1} 拍摄信息】`
            : `【${labelPrefix}拍摄环境】`;
        parts.push({ text: `${heading}${items.join("；")}` });
      }
    });
    if (images.length > 1 && locationName) {
      parts.push({ text: `【以上${labelPrefix}的观测地点】${locationName}` });
    }
    return parts;
  }

  for (const img of images) {
    parts.push({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data,
      },
    });
  }
  const sharedItems = formatImageMetadataItems(context, locationName);
  if (sharedItems.length > 0 && images.length > 0) {
    const heading =
      images.length > 1
        ? `【以上${labelPrefix}的拍摄环境】`
        : `【${labelPrefix}拍摄环境】`;
    parts.push({ text: `${heading}${sharedItems.join("；")}` });
  }
  return parts;
}

export function extractAuthorizedCoords(
  context?: IdentifyContext,
  images?: IdentifyImageInput[],
): { lat: number; lng: number } | undefined {
  if (typeof context?.lat === "number" && typeof context?.lng === "number") {
    return { lat: context.lat, lng: context.lng };
  }
  const firstImageCoords = images?.find(
    (img) =>
      typeof img.metadata?.lat === "number" &&
      typeof img.metadata?.lng === "number",
  )?.metadata;
  if (
    firstImageCoords &&
    typeof firstImageCoords.lat === "number" &&
    typeof firstImageCoords.lng === "number"
  ) {
    return { lat: firstImageCoords.lat, lng: firstImageCoords.lng };
  }
  return undefined;
}

export async function identifyWithGemma(input: {
  images: IdentifyImageInput[];
  userNote?: string;
  context?: IdentifyContext;
  previousAnalysis?: PreviousAnalysis;
  coords?: { lat: number; lng: number };
  signal?: AbortSignal;
  traceCollector?: TraceCollector;
  onEvent?: AgentEventListener;
  streamModel?: boolean;
  prefetchReferenceGallery?: boolean;
  modelId?: string;
  thinkingLevel?: HarnessThinkingLevel;
  maxTotalTokens?: number;
  softWallTimeMs?: number;
  maxWallTimeMs?: number;
  requestStartedAt?: number;
}): Promise<AgentLoopResult> {
  const promptText = buildIdentifyPromptText({
    imageCount: input.images.length,
    userNote: input.userNote,
    previousAnalysis: input.previousAnalysis,
  });

  // Image-first multimodal ordering, with capture metadata attached directly to the image parts
  const parts: Part[] = [
    ...buildSpecimenImageParts(input.images, input.context, "样本照片"),
    { text: promptText },
  ];

  const coords =
    input.coords ?? extractAuthorizedCoords(input.context, input.images);

  return runAgentLoop({
    initialContents: [{ role: "user", parts }],
    profile: "identify",
    coords,
    signal: input.signal,
    traceCollector: input.traceCollector,
    onEvent: input.onEvent,
    streamModel: input.streamModel,
    prefetchReferenceGallery: input.prefetchReferenceGallery,
    modelId: input.modelId,
    thinkingLevel: input.thinkingLevel,
    maxTotalTokens: input.maxTotalTokens,
    softWallTimeMs: input.softWallTimeMs,
    maxWallTimeMs: input.maxWallTimeMs,
    requestStartedAt: input.requestStartedAt,
  });
}

const WikipediaQuerySchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !/https?:\/\/|[\r\n]/i.test(value));

const WikipediaLookupArgsSchema = z
  .object({
    preferred_language: z.enum(["zh", "en"]),
    query_zh: WikipediaQuerySchema,
    query_en: WikipediaQuerySchema,
    reason: z.string().trim().min(1).max(500),
    prefer_wikipedia_reference: z.boolean(),
  })
  .strict();

const WikipediaSkipSchema = z
  .object({
    action: z.literal("skip"),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export type WikipediaToolDecision =
  | ({ action: "lookup_wikipedia" } & z.infer<typeof WikipediaLookupArgsSchema>)
  | z.infer<typeof WikipediaSkipSchema>;

const WIKIPEDIA_TOOL: FunctionDeclaration = {
  name: "lookup_wikipedia",
  description:
    "查询当前对象的 Wikipedia 介绍摘要，仅供正文参考，不作为图片来源。",
  parametersJsonSchema: {
    type: "object",
    properties: {
      preferred_language: {
        type: "string",
        enum: ["zh", "en"],
        description:
          "优先查询的 Wikipedia 语言站点。中文检索词到中文站、英文检索词到英文站。仅在该站未找到词条时尝试另一语言。",
      },
      query_zh: {
        type: "string",
        description:
          "同一识别对象的规范中文词条名称，最多120字，不是网址；没有可靠中文名时可保留规范学名。",
      },
      query_en: {
        type: "string",
        description:
          "同一识别对象的规范英文词条名称，最多120字，不是网址；没有可靠英文俗名时可用规范学名。",
      },
      reason: {
        type: "string",
        description: "说明现有资料的缺口和这次查询的目的，最多500字。",
      },
      prefer_wikipedia_reference: {
        type: "boolean",
        description:
          "旧调用兼容字段，不决定图库来源；图库统一来自经过审核的 Commons 照片。",
      },
    },
    required: [
      "preferred_language",
      "query_zh",
      "query_en",
      "reason",
      "prefer_wikipedia_reference",
    ],
    additionalProperties: false,
  },
};

/** Accept one native tool call, or an explicit model decision to skip. */
export function parseWikipediaToolDecision(
  response: GenerateContentResponse,
): WikipediaToolDecision | null {
  const finishReason = assertResponseAllowed(response);
  if (finishReason && finishReason !== "STOP") return null;
  const calls = (response.candidates?.[0]?.content?.parts ?? []).flatMap(
    (part) => (part.functionCall && !part.thought ? [part.functionCall] : []),
  );
  if (calls.length > 0) {
    if (calls.length !== 1 || calls[0].name !== WIKIPEDIA_TOOL.name) return null;
    const parsed = WikipediaLookupArgsSchema.safeParse(calls[0].args);
    return parsed.success
      ? { action: "lookup_wikipedia", ...parsed.data }
      : null;
  }
  const { answerText } = extractThoughtAndAnswer(response);
  const json = extractOutermostJsonObject(answerText);
  if (!json) return null;
  try {
    const parsed = WikipediaSkipSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function formatIdentificationBrief(ctx?: ChatIdentificationContext): string {
  if (!ctx) {
    return "当前尚未绑定具体物种识别记录，请基于生物分类学与自然观察常识回答用户问题。";
  }

  const lines: string[] = [`- 当前识别状态：${ctx.status}`];
  if (ctx.identification) {
    const id = ctx.identification;
    lines.push(
      `- 物种名称：${id.common_name} (${id.scientific_name || "学名未定"})`,
      `- 分类归属：${id.category} · ${formatTaxonomySummary(id.taxonomy)}`,
      `- 模型置信度：${Math.round(id.confidence * 100)}%`,
      ...(id.risk_notes?.trim()
        ? [`- 具体注意事项：${id.risk_notes.trim()}`]
        : []),
      `- 关键特征：${id.key_visual_features.join("；") || "无"}`,
      `- 生境与养护：${id.habitat_and_care}`,
    );
    if (id.verification.source === "inaturalist") {
      lines.push(
        `- iNaturalist 核验：Taxon #${id.verification.taxon_id ?? "未知"}` +
          (id.verification.conservation_status &&
          !id.plant_profile &&
          !id.animal_tags &&
          !id.insect_tags &&
          !id.fungi_tags
            ? `，保护等级 ${id.verification.conservation_status}`
            : "") +
          (typeof id.verification.local_observations_count === "number"
            ? `，附近100km观测 ${id.verification.local_observations_count} 条`
            : ""),
      );
    }
  }
  if (ctx.reply_markdown?.trim()) {
    lines.push(`- 本轮初始辨识完整报告：\n${ctx.reply_markdown.trim()}`);
  }
  return lines.join("\n");
}

export function buildChatContents(input: {
  messages: ChatMessage[];
  identificationContext?: ChatIdentificationContext;
  compactionSummary?: string;
}): { contents: Content[]; personaPreamble: string; totalImages: number } {
  const personaPreamble = [
    "你是 BioLens Agent 自然博物与分类学专家助手。请基于以下当前样本档案回答用户追问：",
    formatIdentificationBrief(input.identificationContext),
    ...(input.compactionSummary?.trim()
      ? ["", input.compactionSummary.trim()]
      : []),
    "",
    "回答准则：",
    "1. 语言精炼专业且通俗易懂，合理使用 Markdown 列表或重点加粗。",
    "2. 严守安全红线：图像识别不能作为可食用或入药依据；对于野生真菌或存在毒性争议的动植物，绝不能给出“可以放心食用”的建议；涉及宠物毒性、致敏或野生动物保护法规时主动提醒，宠物疑似误食或出现异常症状时建议联系宠物医院并避免自行催吐。类群尚未确定时同样遵守这些约束。",
    "3. 若信息不足以确定某项细节，请坦诚说明并告知需要补充观察的部位。",
    "4. 若本轮已提供原始样本照片且用户在对话中上传了新照片，请将新照片与原始样本照片逐项比对形态特征后作答；切勿忽略初始识别照片。",
    "5. 严禁使用 LaTeX 数学语法或美元符号（$）包裹文字、百分比或符号（例如 $\\text{99\\%}$、$\\rightarrow$），请直接使用普通文本、百分号（%）及标准符号（如 →、×、≥、℃）。勾选标记请直接使用 ✓，不要输出 \\checkmark。",
    experimentScope.getStore() && experimentScope.getStore()?.capabilities !== "all" ? "" :
      "6. 如用户追问物种在当地是否常见、保护名录归属或百科详情，可主动调用 verify_inaturalist、lookup_conservation 或 lookup_wikipedia 核验后再作答。",
  ]
    .filter(Boolean)
    .join("\n");

  const specimenImages = input.identificationContext?.images ?? [];
  const chatImageCount = input.messages.reduce(
    (sum, m) => sum + (m.images?.length ?? 0),
    0,
  );

  const mapMessage = (
    msg: ChatMessage,
    prependPreamble: boolean,
  ): Content => {
    const role = msg.role === "assistant" ? "model" : "user";
    if (role === "model") {
      return {
        role,
        parts: [{ text: msg.content }],
      };
    }

    const rawUserText =
      msg.content.trim() || "请观察我上传的照片，结合当前上下文为我解答。";
    const annotatedUserText =
      specimenImages.length > 0 && msg.images && msg.images.length > 0
        ? `【用户在对话中新上传的照片（共 ${msg.images.length} 张）】\n${rawUserText}`
        : rawUserText;
    const text = prependPreamble
      ? `${personaPreamble}\n\n【用户问题】\n${annotatedUserText}`
      : annotatedUserText;

    const imageParts: Part[] = (msg.images ?? []).map((img) => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data,
      },
    }));

    return {
      role,
      parts: [...imageParts, { text }],
    };
  };

  const normalizeContentSequence = (turns: Content[]): Content[] => {
    const merged: Content[] = [];
    for (const turn of turns) {
      const parts = turn.parts ?? [];
      if (parts.length === 0) continue;
      const prev = merged.at(-1);
      if (prev && prev.role === turn.role) {
        prev.parts = [...(prev.parts ?? []), ...parts];
      } else {
        merged.push({ role: turn.role, parts: [...parts] });
      }
    }
    return merged;
  };

  let contents: Content[];
  if (specimenImages.length > 0) {
    const specimenParts = buildSpecimenImageParts(
      specimenImages,
      input.identificationContext?.context,
      "原始样本照片",
    );
    const turn0: Content = {
      role: "user",
      parts: [
        ...specimenParts,
        {
          text: `${personaPreamble}\n\n【本轮最初识别的原始样本照片（共 ${specimenImages.length} 张）】\n以上 ${specimenImages.length} 张照片是我在本轮最初提交并完成识别的原始样本影像，请牢记它们的视觉特征与附带的拍摄信息，作为后续对话与对比的基准。`,
        },
      ],
    };
    const turn1: Content = {
      role: "model",
      parts: [
        {
          text: `我已查看并记住您最初上传的 ${specimenImages.length} 张原始样本照片及本轮识别档案。接下来您可直接追问，或发送新的局部/对比照片让我与原始样本逐项比对。`,
        },
      ],
    };
    // Drop leading orphaned assistant turns left by history truncation so Turn 1 (model)
    // is always followed by a user turn instead of two consecutive model turns.
    const firstUserIdx = input.messages.findIndex((m) => m.role === "user");
    const alignedMessages =
      firstUserIdx > 0 ? input.messages.slice(firstUserIdx) : input.messages;
    contents = normalizeContentSequence([
      turn0,
      turn1,
      ...alignedMessages.map((msg) => mapMessage(msg, false)),
    ]);
  } else {
    const fallbackEnvItems = formatImageMetadataItems(
      input.identificationContext?.context,
      input.identificationContext?.context?.locationName,
    );
    const fullPreamble =
      fallbackEnvItems.length > 0
        ? `${personaPreamble}\n\n【样本拍摄环境】${fallbackEnvItems.join("；")}`
        : personaPreamble;
    const mapMessageWithFallback = (
      msg: ChatMessage,
      prependPreamble: boolean,
    ): Content => {
      if (!prependPreamble) return mapMessage(msg, false);
      const mapped = mapMessage(msg, false);
      const lastPart = mapped.parts?.at(-1);
      if (lastPart && "text" in lastPart && typeof lastPart.text === "string") {
        return {
          ...mapped,
          parts: [
            ...(mapped.parts?.slice(0, -1) ?? []),
            { text: `${fullPreamble}\n\n【用户问题】\n${lastPart.text}` },
          ],
        };
      }
      return mapped;
    };
    const firstUserIdx = input.messages.findIndex((m) => m.role === "user");
    const alignedMessages =
      firstUserIdx > 0 ? input.messages.slice(firstUserIdx) : input.messages;
    const rawContents = alignedMessages.map((msg, idx) =>
      mapMessageWithFallback(msg, idx === 0 && msg.role === "user"),
    );
    if (rawContents[0]?.role !== "user") {
      rawContents.unshift({
        role: "user",
        parts: [{ text: fullPreamble }],
      });
    }
    contents = normalizeContentSequence(rawContents);
  }

  return {
    contents,
    personaPreamble,
    totalImages: specimenImages.length + chatImageCount,
  };
}

export async function chatWithGemma(input: {
  messages: ChatMessage[];
  identificationContext?: ChatIdentificationContext;
  signal?: AbortSignal;
  traceCollector?: TraceCollector;
  onEvent?: AgentEventListener;
  streamModel?: boolean;
  modelId?: string;
  thinkingLevel?: HarnessThinkingLevel;
  maxTotalTokens?: number;
  softWallTimeMs?: number;
  maxWallTimeMs?: number;
  requestStartedAt?: number;
  compactionMaxInputTokens?: number;
}): Promise<{
  reply_markdown: string;
  thinking_summary?: string;
  usage: TokenUsage;
  cumulativeUsage: TokenUsage;
  activeSkills: ActiveSkill[];
  pipelineTrace: PipelineTraceStep[];
  traceId: string;
  traceSpans: TraceSpan[];
}> {
  const modelSpec = resolveModelSpec(input.modelId, {
    thinkingLevel: input.thinkingLevel,
  });
  const ownsCollector = !input.traceCollector;
  const collector =
    input.traceCollector ??
    new TraceCollector({
      name: "agent.chat",
      attributes: {
        profile: "chat",
        model: modelSpec.id,
        thinking_level: modelSpec.thinkingLevel,
      },
      onSpanEnd: (span) => {
        input.onEvent?.({
          type: "span",
          trace_id: span.trace_id,
          span,
        });
      },
    });

  const tCompaction = Date.now();
  const chatProfile = getToolProfile("chat");
  const systemInstructionOverhead = estimateTextTokens(
    buildHarnessSystemInstruction(listSkillMetadata(), chatProfile),
  );
  const specimenImageTokens =
    (input.identificationContext?.images?.length ?? 0) * ESTIMATED_IMAGE_TOKENS;
  const reservedTokens =
    systemInstructionOverhead +
    estimateTextTokens(formatIdentificationBrief(input.identificationContext)) +
    specimenImageTokens +
    320;

  const exp = experimentScope.getStore();
  const compaction = compactChatHistoryForContextWindow({
    messages: input.messages,
    contextWindow: modelSpec.contextWindow,
    reservedTokens,
    ...(exp?.noCompaction ? { maxInputTokensOverride: Number.MAX_SAFE_INTEGER }
      : exp?.compactAt ? { maxInputTokensOverride: exp.compactAt }
      : typeof input.compactionMaxInputTokens === "number"
      ? { maxInputTokensOverride: input.compactionMaxInputTokens }
      : {}),
  });

  const preTraceSteps: PipelineTraceStep[] = [];
  if (compaction.compacted) {
    const compactionDurationMs = Date.now() - tCompaction;
    const detail = `对话上下文估算达 ${compaction.estimatedTokensBefore.toLocaleString("en-US")} tokens（触发阈值 ${compaction.triggerTokens.toLocaleString("en-US")} / 窗口 ${compaction.contextWindow.toLocaleString("en-US")}），已自动折叠 ${compaction.compactedMessageCount} 条早期消息并保留最近 ${compaction.keptRecentCount} 条原文，压缩后约 ${compaction.estimatedTokensAfter.toLocaleString("en-US")} tokens（节省约 ${compaction.savedTokens.toLocaleString("en-US")} tokens）。`;
    preTraceSteps.push({
      step: "context_compaction",
      status: "ok",
      duration_ms: compactionDurationMs,
      detail,
    });
    const span = collector.recordSpan({
      name: "guardrail.context_compaction",
      kind: "guardrail",
      status: "ok",
      durationMs: compactionDurationMs,
      detail,
      input: {
        messages_before: input.messages.length,
        estimated_tokens_before: compaction.estimatedTokensBefore,
        trigger_tokens: compaction.triggerTokens,
        context_window: compaction.contextWindow,
      },
      output: {
        compacted_messages: compaction.compactedMessageCount,
        kept_recent_messages: compaction.keptRecentCount,
        dropped_images: compaction.droppedImageCount,
        estimated_tokens_after: compaction.estimatedTokensAfter,
        saved_tokens: compaction.savedTokens,
      },
    });
    input.onEvent?.({
      type: "self_repair",
      trace_id: collector.traceId,
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      stage: "context_compaction",
      reason: "多轮上下文逼近窗口阈值，自动折叠早期对话并保留安全结论与近期原文",
      status: "ok",
      duration_ms: compactionDurationMs,
      detail,
    });
  }

  const { contents } = buildChatContents({
    messages: compaction.messages,
    identificationContext: input.identificationContext,
    compactionSummary: compaction.summaryBlock,
  });
  const coords = extractAuthorizedCoords(
    input.identificationContext?.context,
    input.identificationContext?.images,
  );

  try {
    const result = await runAgentLoop({
      initialContents: contents,
      profile: "chat",
      coords,
      signal: input.signal,
      traceCollector: collector,
      onEvent: input.onEvent,
      streamModel: input.streamModel,
      modelId: modelSpec.id,
      thinkingLevel: modelSpec.thinkingLevel,
      maxTotalTokens: input.maxTotalTokens,
      softWallTimeMs: input.softWallTimeMs,
      maxWallTimeMs: input.maxWallTimeMs,
      requestStartedAt: input.requestStartedAt,
    });

    const finalized = ownsCollector
      ? collector.finishRoot({
          status: "ok",
          detail:
            result.toolCalls.length > 0
              ? `完成专家追问闭环（调用 ${result.toolCalls.length} 次工具）。`
              : "完成专家追问答复。",
          usage: result.cumulativeUsage,
          output: {
            active_skills: result.activeSkills.map((s) => s.id),
            tool_calls_count: result.toolCalls.length,
            context_compacted: compaction.compacted,
          },
        })
      : { traceId: result.traceId, spans: result.traceSpans };

    return {
      reply_markdown: cleanLatexNotation(result.answerText),
      thinking_summary: result.thinkingText || undefined,
      usage: result.usage,
      cumulativeUsage: result.cumulativeUsage,
      activeSkills: result.activeSkills,
      pipelineTrace: [...preTraceSteps, ...result.pipelineTrace],
      traceId: finalized.traceId,
      traceSpans: finalized.spans,
    };
  } catch (err) {
    if (ownsCollector) {
      const mapped =
        err instanceof GenAIServiceError
          ? err
          : mapGenAIError(err, input.signal, modelSpec.displayName);
      collector.finishRoot({
        status: "error",
        detail: mapped.userMessage,
        errorCode: mapped.code,
        output: {
          error_code: mapped.code,
          context_compacted: compaction.compacted,
        },
      });
      const rootSpan = collector.getRootSpan();
      if (rootSpan) {
        input.onEvent?.({
          type: "span",
          trace_id: collector.traceId,
          span: rootSpan,
        });
      }
    }
    throw err;
  }
}
