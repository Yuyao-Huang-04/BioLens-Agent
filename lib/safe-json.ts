import { z } from "zod";
import {
  type AgentIdentifyResponse,
  IDENTIFY_STATUSES,
  IdentificationSchema,
  ORGANISM_CATEGORIES,
} from "./schema";
import { cleanLatexNotation } from "./text-sanitize";
import { cleanOptionalTaxonomyRank } from "./taxonomy";
import { normalizePlantProfile, plantProfileToMarkdown } from "./plant-profile";
import { normalizeAnimalTags, normalizeAnimalAppearance, animalTagsToMarkdown } from "./animal-tags";
import { normalizeAnimalProfile } from "./animal-profile";
import { normalizeGeographyTags } from "./geography-tags";
import { normalizeInsectTags, normalizeInsectAppearance, normalizeInsectProfile, insectReportToMarkdown } from "./insect-profile";
import { normalizeFungiTags, normalizeFungiAppearance, normalizeFungiProfile, fungiReportToMarkdown } from "./fungi-profile";

type ParsedIdentifyPayload = Omit<
  AgentIdentifyResponse,
  "pipeline_trace" | "thinking_summary"
>;

export type SafeJsonParseOutcome = {
  parsed: ParsedIdentifyPayload;
  layer: "direct" | "extracted" | "degraded";
  detail: string;
};

const FUNGI_DISCLAIMER =
  "注意：野生蘑菇与真菌形态极其多变，照片识别无法作为可食用依据，严禁仅凭网络图片采摘或食用野生菌类。";

const DEFAULT_CLARIFICATIONS_BY_CATEGORY: Record<
  (typeof ORGANISM_CATEGORIES)[number],
  string[]
> = {
  fungi: [
    "请补拍菌盖下方菌褶/菌孔的清晰特写，以及菌柄基部是否带菌托或菌环。",
    "请补充拍摄生长基质（腐木、土壤或活树干）与剖面变色情况。",
  ],
  plant: [
    "请补拍叶片正反面叶脉、叶缘锯齿及叶柄着生方式的特写照片。",
    "如有花朵、果实或茎干皮刺，请增加不同角度的近景照片。",
  ],
  insect: [
    "请补拍虫体背面与侧面清晰微距照，展示翅脉、触角或足部节段特征。",
    "请补充估算体长（约多少毫米/厘米）以及发现时的寄主植物或环境。",
  ],
  animal: [
    "请补拍头部侧面轮廓、眼周斑纹或尾羽/四肢比例的清晰照片。",
    "请补充观察到的体型大小、叫声或活动习性描述。",
  ],
  other: [
    "请换一个角度在自然光下重新对焦主体，避免逆光或运动模糊。",
    "请补充生物的大致尺寸与所处环境（水生、潮湿阴处、树皮等）。",
  ],
};

/**
 * Strip surrounding Markdown code fences (` ```json ... ``` `) if present.
 */
function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/m.exec(
    trimmed,
  );
  if (fencedMatch?.[1]) {
    return fencedMatch[1].trim();
  }
  return trimmed
    .replace(/^```(?:json|JSON)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

/**
 * Scan string for the first balanced outermost `{ ... }` object, properly
 * ignoring braces inside JSON string literals.
 */
export function extractOutermostJsonObject(raw: string): string | null {
  const text = stripCodeFences(raw);
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return null;
}

function tryJsonParseObject(raw: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return null;
}

const ForgivingIdentificationSchema = z
  .object({
    category: z.enum(ORGANISM_CATEGORIES).catch("other"),
    common_name: z.string().trim().min(1).catch("未定种生物"),
    scientific_name: z.string().trim().catch(""),
    taxonomy: z
      .object({
        kingdom: z.unknown().optional(),
        phylum: z.unknown().optional(),
        class: z.unknown().optional(),
        order: z.unknown().optional(),
        family: z.string().trim().min(1).catch("未知科"),
        genus: z.string().trim().min(1).catch("未知属"),
        species: z.unknown().optional(),
        hybrid: z.unknown().optional(),
      })
      .transform((raw) => {
        const kingdom = cleanOptionalTaxonomyRank(raw.kingdom);
        const phylum = cleanOptionalTaxonomyRank(raw.phylum);
        const cls = cleanOptionalTaxonomyRank(raw.class);
        const order = cleanOptionalTaxonomyRank(raw.order);
        const species = cleanOptionalTaxonomyRank(raw.species);
        const hybrid = cleanOptionalTaxonomyRank(raw.hybrid);
        return {
          ...(kingdom ? { kingdom } : {}),
          ...(phylum ? { phylum } : {}),
          ...(cls ? { class: cls } : {}),
          ...(order ? { order } : {}),
          family: raw.family,
          genus: raw.genus,
          ...(hybrid ? { hybrid } : {}),
          ...(species ? { species } : {}),
        };
      })
      .catch({ family: "未知科", genus: "未知属" }),
    confidence: z
      .union([z.number(), z.string()])
      .transform((v) => {
        const num = typeof v === "number" ? v : Number(v);
        if (!Number.isFinite(num)) return 0.5;
        return Math.min(1, Math.max(0, num));
      })
      .catch(0.5),
    key_visual_features: z
      .array(z.string().trim().min(1))
      .catch([])
      .transform((arr) => arr.slice(0, 10)),
    risk_notes: z.string().trim().catch(""),
    habitat_and_care: z
      .string()
      .trim()
      .min(1)
      .catch("暂未提供详细的生境或养护信息。"),
    plant_profile: z.unknown().optional(),
    origin_widespread: z.boolean().optional().catch(undefined),
    geography_tags: z.unknown().optional(),
    animal_tags: z.unknown().optional(),
    animal_appearance: z.unknown().optional(),
    animal_profile: z.unknown().optional(),
    insect_tags: z.unknown().optional(),
    insect_appearance: z.unknown().optional(),
    insect_profile: z.unknown().optional(),
    fungi_tags: z.unknown().optional(),
    fungi_appearance: z.unknown().optional(),
    fungi_profile: z.unknown().optional(),
  })
  .transform(({ plant_profile, animal_tags, animal_appearance, animal_profile, insect_tags, insect_appearance, insect_profile, fungi_tags, fungi_appearance, fungi_profile, geography_tags, ...val }) => {
    const id = {
      ...val,
      ...(["plant", "animal", "insect", "fungi"].includes(val.category) ? { geography_tags: normalizeGeographyTags(geography_tags) } : {}),
      taxonomy: { ...val.taxonomy, source: "model" as const },
      verification: { source: "unverified" as const },
    };
    return {
      ...id,
      ...(val.category === "plant" && plant_profile
        ? { plant_profile: normalizePlantProfile(plant_profile, id) } : {}),
      ...(val.category === "animal" && animal_tags
        ? { animal_tags: normalizeAnimalTags(animal_tags, id) } : {}),
      ...(val.category === "animal" && animal_appearance
        ? { animal_appearance: normalizeAnimalAppearance(animal_appearance, id) } : {}),
      ...(val.category === "animal" && animal_profile
        ? { animal_profile: normalizeAnimalProfile(animal_profile, id) } : {}),
      ...(val.category === "insect" && insect_tags ? { insect_tags: normalizeInsectTags(insect_tags, id) } : {}),
      ...(val.category === "insect" && insect_appearance ? { insect_appearance: normalizeInsectAppearance(insect_appearance, id) } : {}),
      ...(val.category === "insect" && insect_profile ? { insect_profile: normalizeInsectProfile(insect_profile, id) } : {}),
      ...(val.category === "fungi" && fungi_tags ? { fungi_tags: normalizeFungiTags(fungi_tags, id) } : {}),
      ...(val.category === "fungi" && fungi_appearance ? { fungi_appearance: normalizeFungiAppearance(fungi_appearance, id) } : {}),
      ...(val.category === "fungi" && fungi_profile ? { fungi_profile: normalizeFungiProfile(fungi_profile, id) } : {}),
    };
  });

const ForgivingRawEnvelopeSchema = z.object({
  status: z.enum(IDENTIFY_STATUSES).catch("identified"),
  reply_markdown: z.string().trim().catch(""),
  clarification_questions: z
    .array(z.string().trim().min(1))
    .catch([])
    .transform((arr) => arr.slice(0, 3)),
  identification: z.unknown().optional(),
});

/**
 * Three-layer safe JSON parser acting strictly on `answerText` (never on thinking blocks).
 */
export function safeParseIdentifyAnswer(answerText: string): SafeJsonParseOutcome {
  const trimmed = answerText.trim();
  if (!trimmed) {
    return {
      parsed: {
        status: "needs_more_info",
        reply_markdown: "模型未返回有效文本内容，请补充更清晰的照片或文字说明后重试。",
        clarification_questions: DEFAULT_CLARIFICATIONS_BY_CATEGORY.other,
        degraded: true,
      },
      layer: "degraded",
      detail: "正文为空，已触发安全降级。",
    };
  }

  let rawObj: Record<string, unknown> | null = null;
  let layer: "direct" | "extracted" = "direct";

  // Layer 1: direct JSON.parse
  try {
    rawObj = tryJsonParseObject(trimmed);
  } catch {
    rawObj = null;
  }

  // Layer 2: strip fences + extract outermost { ... }
  if (!rawObj) {
    layer = "extracted";
    const extracted = extractOutermostJsonObject(trimmed);
    if (extracted) {
      try {
        rawObj = tryJsonParseObject(extracted);
      } catch {
        // Retry once after stripping trailing commas before } or ]
        const cleanedTrailingCommas = extracted.replace(/,\s*([}\]])/g, "$1");
        try {
          rawObj = tryJsonParseObject(cleanedTrailingCommas);
        } catch {
          rawObj = null;
        }
      }
    }
  }

  // Total fallback if neither Layer 1 nor Layer 2 yielded a JSON object
  if (!rawObj) {
    return {
      parsed: {
        status: "identified",
        reply_markdown: trimmed,
        clarification_questions: [],
        degraded: true,
      },
      layer: "degraded",
      detail: "JSON 解析失败，已降级为纯文本展示。",
    };
  }

  // Layer 3: forgiving Zod validation with .catch() defaults
  const envelope = ForgivingRawEnvelopeSchema.parse(rawObj);
  let identification: ParsedIdentifyPayload["identification"] | undefined;

  if (envelope.status !== "not_organism" && rawObj.identification && typeof rawObj.identification === "object") {
    const idRes = ForgivingIdentificationSchema.safeParse(rawObj.identification);
    if (idRes.success) {
      // Ensure it conforms strictly to IdentificationSchema
      const strictCheck = IdentificationSchema.safeParse(idRes.data);
      identification = strictCheck.success ? strictCheck.data : idRes.data;
    }
  }

  const fallbackMarkdown =
    envelope.reply_markdown ||
    (identification
      ? `初步判断为 **${identification.common_name}**${identification.scientific_name ? ` (*${identification.scientific_name}*)` : ""}。`
      : "已完成图像分析，请查看下方结构化结果。");

  return {
    parsed: {
      status: envelope.status,
      reply_markdown: fallbackMarkdown,
      clarification_questions: envelope.clarification_questions,
      identification,
    },
    layer,
    detail:
      layer === "direct"
        ? "第 1 层直接解析合法 JSON 成功。"
        : "第 2 层清洗围栏并提取最外层 JSON 成功。",
  };
}

/** Keep specific precautions in plain report text without adding a safety rating. */
export function appendRiskNotes(markdown: string, notes?: string): string {
  const additions = (notes ?? "").split(/\n\s*\n/)
    .map((note) => note.trim()).filter((note) => note && !markdown.includes(note));
  return [markdown, ...additions].filter(Boolean).join("\n\n");
}

/**
 * Keep concrete fungi precautions and require clarification below 0.75 confidence.
 */
export function enforceSafetyAndConfidenceRules(
  payload: ParsedIdentifyPayload,
): ParsedIdentifyPayload {
  let result: ParsedIdentifyPayload = {
    ...payload,
    reply_markdown: cleanLatexNotation(payload.reply_markdown),
    clarification_questions: payload.clarification_questions.map((q) =>
      cleanLatexNotation(q),
    ),
  };

  if (result.identification) {
    const rawTax = result.identification.taxonomy;
    const cleanedTaxonomy = {
      ...rawTax,
      ...(rawTax.kingdom ? { kingdom: cleanLatexNotation(rawTax.kingdom).trim() } : {}),
      ...(rawTax.phylum ? { phylum: cleanLatexNotation(rawTax.phylum).trim() } : {}),
      ...(rawTax.class ? { class: cleanLatexNotation(rawTax.class).trim() } : {}),
      ...(rawTax.order ? { order: cleanLatexNotation(rawTax.order).trim() } : {}),
      family: cleanLatexNotation(rawTax.family).trim() || "未知科",
      genus: cleanLatexNotation(rawTax.genus).trim() || "未知属",
      ...(rawTax.species ? { species: cleanLatexNotation(rawTax.species).trim() } : {}),
      ...(rawTax.hybrid ? { hybrid: cleanLatexNotation(rawTax.hybrid).trim() } : {}),
    };
    const id = {
      ...result.identification,
      common_name: cleanLatexNotation(result.identification.common_name).trim() || "未定种生物",
      scientific_name: cleanLatexNotation(result.identification.scientific_name).trim(),
      taxonomy: cleanedTaxonomy,
      key_visual_features: result.identification.key_visual_features
        .map((feat) => cleanLatexNotation(feat).trim())
        .filter(Boolean),
      habitat_and_care: cleanLatexNotation(result.identification.habitat_and_care),
      risk_notes: cleanLatexNotation(result.identification.risk_notes ?? ""),
    };

    if (id.category === "fungi" &&
      !id.risk_notes.includes("无法作为可食用依据") && !id.risk_notes.includes("严禁")) {
      id.risk_notes = appendRiskNotes(id.risk_notes, FUNGI_DISCLAIMER);
    }

    // Confidence-driven active clarification guarantee
    if (id.confidence < 0.75) {
      if (result.status !== "not_organism") {
        result.status = "needs_more_info";
      }
      if (result.clarification_questions.length === 0) {
        result.clarification_questions = [
          ...DEFAULT_CLARIFICATIONS_BY_CATEGORY[id.category],
        ];
      }
    }

    if (id.category === "plant" && result.status === "identified" && !result.degraded) {
      id.plant_profile = normalizePlantProfile(id.plant_profile, id);
      result.reply_markdown = plantProfileToMarkdown(id.plant_profile);
    } else {
      delete id.plant_profile;
    }
    if (id.category === "animal" && result.status === "identified" && !result.degraded) {
      id.animal_tags = normalizeAnimalTags(id.animal_tags, id);
      id.animal_appearance = normalizeAnimalAppearance(id.animal_appearance, id);
      id.animal_profile = normalizeAnimalProfile(id.animal_profile, id);
      result.reply_markdown = animalTagsToMarkdown(result.reply_markdown, id.animal_tags, id.animal_appearance, id.animal_profile);
    } else {
      delete id.animal_tags;
      delete id.animal_appearance;
      delete id.animal_profile;
    }
    if (id.category === "insect" && result.status === "identified" && !result.degraded) {
      id.insect_tags = normalizeInsectTags(id.insect_tags, id);
      id.insect_appearance = normalizeInsectAppearance(id.insect_appearance, id);
      id.insect_profile = normalizeInsectProfile(id.insect_profile, id);
      result.reply_markdown = insectReportToMarkdown(result.reply_markdown, id.insect_tags, id.insect_appearance, id.insect_profile);
    } else {
      delete id.insect_tags;
      delete id.insect_appearance;
      delete id.insect_profile;
    }
    if (id.category === "fungi" && result.status === "identified" && !result.degraded) {
      id.fungi_tags = normalizeFungiTags(id.fungi_tags, id);
      id.fungi_appearance = normalizeFungiAppearance(id.fungi_appearance, id);
      id.fungi_profile = normalizeFungiProfile(id.fungi_profile, id);
      result.reply_markdown = fungiReportToMarkdown(result.reply_markdown, id.fungi_tags, id.fungi_appearance, id.fungi_profile);
    } else {
      delete id.fungi_tags;
      delete id.fungi_appearance;
      delete id.fungi_profile;
    }

    if (result.status !== "identified" || result.degraded ||
      (!id.plant_profile && !id.animal_profile && !id.insect_profile && !id.fungi_profile)) {
      result.reply_markdown = appendRiskNotes(result.reply_markdown, id.risk_notes);
    }
    result = { ...result, identification: id };
  } else if (
    result.status === "needs_more_info" &&
    result.clarification_questions.length === 0
  ) {
    result.clarification_questions = [
      ...DEFAULT_CLARIFICATIONS_BY_CATEGORY.other,
    ];
  }

  return result;
}
